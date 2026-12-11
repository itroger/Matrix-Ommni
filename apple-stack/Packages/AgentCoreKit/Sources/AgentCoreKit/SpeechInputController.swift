import AVFoundation
import Foundation
import Observation
import Speech

/// Cross-platform on-device speech-to-text controller shared by the iOS and
/// macOS apps.
///
/// Behavior matches the Web workbench's `useSpeechRecognition` hook
/// (ts-stack/apps/web/src/hooks):
/// - zh-CN locale, click-to-toggle session
/// - live partial transcripts while listening
/// - auto-restart when the engine cuts the stream (Speech.framework caps a
///   recognition task at ~60s; the Web restarts Chrome's engine after 250ms)
/// - zh-CN user-facing error copy (mic denied, no mic, service unavailable)
/// - `cleanMandarinText` collapses whitespace between CJK characters
///
/// On iOS the controller manages `AVAudioSession`; macOS has no audio-session
/// categories, so those calls are compiled out.
@Observable
@MainActor
public final class SpeechInputController {
    public private(set) var isRecording = false
    /// Web `speech.supported` parity: false hides the mic button entirely.
    public private(set) var supported: Bool
    /// Latest transcript, kept for the simple iOS `toggleRecording` API.
    public private(set) var transcript = ""
    /// Last fatal error message (user-facing, zh-CN), or nil.
    public private(set) var errorMessage: String?

    private let audioEngine = AVAudioEngine()
    private var recognitionRequest: SFSpeechAudioBufferRecognitionRequest?
    private var recognitionTask: SFSpeechRecognitionTask?
    private let recognizer = SFSpeechRecognizer(locale: Locale(identifier: "zh-CN"))

    /// Web `intentRef` parity: true between user toggle-on and toggle-off.
    /// Drives the auto-restart loop when the engine ends a round early.
    private var intentActive = false
    /// Web `committedRef` parity: finalized text from earlier auto-restart
    /// rounds of the same session.
    private var committedBase = ""
    /// Latest (final + interim) transcript of the current round.
    private var latestTranscript = ""
    /// Web `restartTimerRef` parity: 250ms delay before engine restart.
    private var restartTask: Task<Void, Never>?
    /// Whether the current round forces on-device recognition (decided in
    /// `beginSession`).
    private var forcingOnDevice = false
    /// Whether the session already fell back from a failing on-device engine
    /// to the server-backed engine (sticky for the whole session).
    private var serverFallbackUsed = false
    /// Consecutive engine rounds that failed without delivering any
    /// transcript. Two in a row means the engine itself is unusable.
    private var emptyFailedRounds = 0

    private var onUpdate: (@MainActor (String) -> Void)?
    private var onFinish: (@MainActor (String) -> Void)?

    /// `SFSpeechAudioBufferRecognitionRequest` is not `Sendable`, but the
    /// AVAudioEngine tap closure is `@Sendable` and runs on the realtime
    /// audio thread. Boxing the request keeps Swift 6 concurrency checking
    /// sound while appending buffers from the audio thread is exactly the
    /// API's intended (thread-safe) usage.
    private final class SendableRecognitionRequestBox: @unchecked Sendable {
        private let request: SFSpeechAudioBufferRecognitionRequest

        init(_ request: SFSpeechAudioBufferRecognitionRequest) {
            self.request = request
        }

        func append(_ buffer: AVAudioPCMBuffer) {
            request.append(buffer)
        }

        func endAudio() {
            request.endAudio()
        }
    }

    private var recognitionRequestBox: SendableRecognitionRequestBox?

    public init() {
        supported = recognizer != nil
    }

    // MARK: - Text cleanup (Web `cleanMandarinText` parity)

    /// The recognition engine sometimes emits whitespace between CJK
    /// characters, where spaces are never meaningful in zh. Collapse them.
    private static let cjkJunction: NSRegularExpression = {
        let range = "\\u3400-\\u4dbf\\u4e00-\\u9fff\\uf900-\\ufaff"
        do {
            return try NSRegularExpression(pattern: "([\(range)])\\s+(?=[\(range)])")
        } catch {
            preconditionFailure("invalid CJK junction regex: \(error)")
        }
    }()

    public static func cleanMandarinText(_ text: String) -> String {
        let mutable = NSMutableString(string: text)
        cjkJunction.replaceMatches(
            in: mutable, range: NSRange(location: 0, length: mutable.length), withTemplate: "$1"
        )
        return mutable as String
    }

    // MARK: - Session control

    public func stopRecording() {
        guard intentActive || isRecording else { return }
        finishSession()
    }

    public func startRecording(
        onUpdate: @escaping @MainActor (String) -> Void,
        onFinish: @escaping @MainActor (String) -> Void
    ) {
        guard supported else { return }
        guard let recognizer else {
            errorMessage = "当前设备不支持中文语音识别"
            return
        }
        guard recognizer.isAvailable else {
            errorMessage = "语音识别服务暂不可用，请稍后重试"
            return
        }
        errorMessage = nil
        // The authorization callback is nonisolated: Speech/TCC invokes it on
        // a background XPC reply queue. Without `@Sendable` the closure is
        // inferred `@MainActor`-isolated, so the Swift 6 isolation check
        // traps (dispatch_assert_queue_fail → SIGTRAP, instant crash) when
        // TCC calls it off the main queue. Keep the closure Sendable and hop
        // to the main actor inside.
        SFSpeechRecognizer.requestAuthorization { @Sendable [weak self] status in
            Task { @MainActor in
                guard let self else { return }
                switch status {
                case .authorized:
                    self.onUpdate = onUpdate
                    self.onFinish = onFinish
                    self.intentActive = true
                    self.committedBase = ""
                    self.latestTranscript = ""
                    self.serverFallbackUsed = false
                    self.emptyFailedRounds = 0
                    self.beginSession()
                case .denied:
                    // Web `not-allowed` parity.
                    self.errorMessage = "麦克风权限被拒绝，请在系统设置中允许麦克风后重试"
                case .restricted:
                    self.errorMessage = "此设备已禁止使用语音识别"
                default:
                    self.errorMessage = "语音识别服务暂不可用，请稍后重试"
                }
            }
        }
    }

    public func toggleRecording(
        onUpdate: @escaping @MainActor (String) -> Void,
        onFinish: @escaping @MainActor (String) -> Void
    ) {
        if isRecording {
            stopRecording()
        } else {
            startRecording(onUpdate: onUpdate, onFinish: onFinish)
        }
    }

    // MARK: - Simple API (iOS composer parity)

    /// Simple toggle that reports the live transcript as it is recognized.
    public func toggleRecording(onTextUpdate: @escaping @MainActor (String) -> Void) {
        if isRecording {
            stopRecording()
        } else {
            startRecording(onTextUpdate: onTextUpdate)
        }
    }

    /// Simple start that reports the live transcript as it is recognized.
    public func startRecording(onTextUpdate: @escaping @MainActor (String) -> Void) {
        startRecording(
            onUpdate: { [weak self] text in
                self?.transcript = text
                onTextUpdate(text)
            },
            onFinish: { [weak self] text in
                self?.transcript = text
                if !text.isEmpty { onTextUpdate(text) }
            }
        )
    }

    // MARK: - Engine lifecycle

    private func beginSession() {
        stopEngineAndTask()
        do {
            #if os(iOS)
            try activateAudioSession()
            #endif

            let inputNode = audioEngine.inputNode
            let format = inputNode.outputFormat(forBus: 0)
            // No mic plugged in (or zero-channel input): Web `audio-capture`
            // parity instead of crashing the tap with a 0 Hz format.
            guard format.sampleRate > 0 else {
                errorMessage = "未找到可用的麦克风设备"
                finishSession()
                return
            }

            let request = SFSpeechAudioBufferRecognitionRequest()
            request.shouldReportPartialResults = true
            // Prefer on-device recognition (offline, no audio leaves the
            // device) when the recognizer reports support — Apple Silicon
            // Macs / iOS devices with the zh-CN speech assets downloaded.
            // `supportsOnDeviceRecognition` can be true while the assets
            // are not actually present, in which case every round dies
            // instantly (error 203 Retry); `handleRecognition` then falls
            // back to the server-backed engine via `serverFallbackUsed`.
            if !serverFallbackUsed, recognizer?.supportsOnDeviceRecognition == true {
                request.requiresOnDeviceRecognition = true
                forcingOnDevice = true
            } else {
                forcingOnDevice = false
            }
            recognitionRequest = request
            let requestBox = SendableRecognitionRequestBox(request)
            recognitionRequestBox = requestBox

            // The tap closure is nonisolated: AVFAudio invokes it on the
            // realtime audio queue. Without `@Sendable` the closure is
            // inferred `@MainActor`-isolated (same trap as the authorization
            // callback), so the Swift 6 isolation check crashes on the first
            // delivered buffer. The request box is Sendable-safe by design.
            inputNode.installTap(onBus: 0, bufferSize: 1024, format: format) { @Sendable buffer, _ in
                requestBox.append(buffer)
            }

            audioEngine.prepare()
            try audioEngine.start()
            isRecording = true

            // Speech.framework invokes the recognition handler on an internal
            // queue. The closure must be `@Sendable` (same trap risk as the
            // tap), so extract Sendable values on the callback queue first
            // and hop to the main actor with plain data only.
            recognitionTask = recognizer?.recognitionTask(with: request) { @Sendable [weak self] result, error in
                let rawText: String? = result?.bestTranscription.formattedString
                let isFinal = result?.isFinal ?? false
                let failed = error != nil
                Task { @MainActor in
                    self?.handleRecognition(rawText: rawText, isFinal: isFinal, failed: failed)
                }
            }
        } catch {
            errorMessage = "未找到可用的麦克风设备"
            finishSession()
        }
    }

    private func handleRecognition(rawText: String?, isFinal: Bool, failed: Bool) {
        guard intentActive else { return }
        if let rawText, !rawText.isEmpty {
            emptyFailedRounds = 0
        }
        if let rawText {
            latestTranscript = Self.cleanMandarinText(rawText)
            transcript = sessionText
            onUpdate?(sessionText)
        }

        guard failed || isFinal else { return }
        // A round died without recognizing anything. One blip is tolerated
        // (restart, Web parity — transient network hiccup etc.); two in a
        // row means the engine is unusable — typically the on-device zh-CN
        // assets not actually present on this device (error 203 retry loops).
        // Fall back to the server engine once per session; if that fails
        // too, surface the error and end instead of restarting forever.
        if failed, (rawText ?? "").isEmpty {
            emptyFailedRounds += 1
            if emptyFailedRounds >= 2 {
                if forcingOnDevice, !serverFallbackUsed {
                    serverFallbackUsed = true
                    emptyFailedRounds = 0
                    scheduleRestart()
                    return
                }
                errorMessage = "语音识别服务暂不可用，请稍后重试"
                finishSession()
                return
            }
        }
        // The engine ended this round (Speech.framework's ~60s task cap, a
        // silence timeout, or a transient error mid-round). Web
        // `recognition.onend` parity: restart after 250ms until the user
        // toggles off. Runtime recognition errors are all transient here —
        // permission failures are already caught by
        // `requestAuthorization` — so mirror the Web's benign-error
        // restart loop instead of hard-failing.
        scheduleRestart()
    }

    private var sessionText: String {
        committedBase.isEmpty ? latestTranscript : Self.cjkAwareJoin(committedBase, latestTranscript)
    }

    /// Web `recognition.onend` → 250ms → `recognition.start()` parity.
    private func scheduleRestart() {
        restartTask?.cancel()
        let committed = sessionText
        restartTask = Task { [weak self] in
            try? await Task.sleep(nanoseconds: 250_000_000)
            guard !Task.isCancelled else { return }
            guard let self else { return }
            guard self.intentActive else { return }
            self.committedBase = committed
            self.latestTranscript = ""
            self.beginSession()
        }
    }

    private func finishSession() {
        intentActive = false
        restartTask?.cancel()
        restartTask = nil
        stopEngineAndTask()
        isRecording = false

        var full = sessionText
        if !full.isEmpty {
            full = Self.cleanMandarinText(full.trimmingCharacters(in: .whitespacesAndNewlines))
        }
        committedBase = ""
        latestTranscript = ""
        transcript = full
        let text = full
        let handler = onFinish
        onUpdate = nil
        onFinish = nil
        // The Web drops the still-interim tail on stop (the browser engine
        // discards it); Speech.framework already delivered it as the last
        // transcript, so committing it keeps real speech instead of losing it.
        handler?(text)
    }

    private func stopEngineAndTask() {
        audioEngine.stop()
        audioEngine.inputNode.removeTap(onBus: 0)
        recognitionRequestBox?.endAudio()
        recognitionTask?.cancel()
        recognitionRequest = nil
        recognitionRequestBox = nil
        recognitionTask = nil
        #if os(iOS)
        deactivateAudioSession()
        #endif
    }

    // MARK: - Audio session (iOS only)

    #if os(iOS)
    private func activateAudioSession() throws {
        let audioSession = AVAudioSession.sharedInstance()
        try audioSession.setCategory(.record, mode: .measurement, options: .duckOthers)
        try audioSession.setActive(true, options: .notifyOthersOnDeactivation)
    }

    private func deactivateAudioSession() {
        try? AVAudioSession.sharedInstance().setActive(false, options: .notifyOthersOnDeactivation)
    }
    #endif

    // MARK: - CJK-aware joining

    /// Join finalized rounds without double spacing — same junction rule as
    /// the Web composer's `joinVoiceText` (no filler space when either side
    /// of the junction is CJK).
    public static func cjkAwareJoin(_ base: String, _ spoken: String) -> String {
        guard !spoken.isEmpty else { return base }
        guard !base.isEmpty else { return spoken }
        if isCJK(base.unicodeScalars.last) || isCJK(spoken.unicodeScalars.first) {
            return base + spoken
        }
        if let last = base.unicodeScalars.last, CharacterSet.whitespaces.contains(last) {
            return base + spoken
        }
        return "\(base) \(spoken)"
    }

    private static func isCJK(_ scalar: UnicodeScalar?) -> Bool {
        guard let scalar else { return false }
        return (0x3400...0x4DBF).contains(scalar.value)
            || (0x4E00...0x9FFF).contains(scalar.value)
            || (0xF900...0xFAFF).contains(scalar.value)
    }
}
