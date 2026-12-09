#if os(iOS)
import AVFoundation
import Foundation
import Observation
import Speech

/// On-device Speech-to-Text controller for hands-free iPhone prompting.
@Observable
@MainActor
public final class SpeechInputController {
    public private(set) var isRecording = false
    public private(set) var transcript = ""
    public private(set) var errorMessage: String?

    private let audioEngine = AVAudioEngine()
    private var recognitionRequest: SFSpeechAudioBufferRecognitionRequest?
    private var recognitionTask: SFSpeechRecognitionTask?
    private let recognizer = SFSpeechRecognizer(locale: Locale(identifier: "zh-CN"))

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

    public init() {}

    public func toggleRecording(onTextUpdate: @escaping @MainActor (String) -> Void) {
        if isRecording {
            stopRecording()
        } else {
            startRecording(onTextUpdate: onTextUpdate)
        }
    }

    public func startRecording(onTextUpdate: @escaping @MainActor (String) -> Void) {
        errorMessage = nil
        // The authorization callback is nonisolated: Speech/TCC invokes it on
        // a background queue. Without `@Sendable` the closure is inferred
        // `@MainActor`-isolated, so the Swift 6 isolation check traps when the
        // system calls it off the main queue. Keep the closure Sendable and
        // hop to the main actor inside.
        SFSpeechRecognizer.requestAuthorization { @Sendable [weak self] status in
            Task { @MainActor in
                guard let self else { return }
                guard status == .authorized else {
                    self.errorMessage = "请在系统设置中授权语音识别权限"
                    return
                }
                self.beginSession(onTextUpdate: onTextUpdate)
            }
        }
    }

    public func stopRecording() {
        if audioEngine.isRunning {
            audioEngine.stop()
        }
        audioEngine.inputNode.removeTap(onBus: 0)
        recognitionRequestBox?.endAudio()
        recognitionTask?.cancel()
        recognitionRequest = nil
        recognitionRequestBox = nil
        recognitionTask = nil
        isRecording = false
        try? AVAudioSession.sharedInstance().setActive(false, options: .notifyOthersOnDeactivation)
    }

    private func beginSession(onTextUpdate: @escaping @MainActor (String) -> Void) {
        stopRecording()
        guard let recognizer, recognizer.isAvailable else {
            errorMessage = "语音识别服务当前不可用"
            return
        }
        do {
            let audioSession = AVAudioSession.sharedInstance()
            try audioSession.setCategory(.record, mode: .measurement, options: .duckOthers)
            try audioSession.setActive(true, options: .notifyOthersOnDeactivation)

            let request = SFSpeechAudioBufferRecognitionRequest()
            request.shouldReportPartialResults = true
            request.requiresOnDeviceRecognition = true
            recognitionRequest = request
            let requestBox = SendableRecognitionRequestBox(request)
            recognitionRequestBox = requestBox

            let inputNode = audioEngine.inputNode
            let format = inputNode.outputFormat(forBus: 0)
            // The tap closure is nonisolated: AVFAudio invokes it on the
            // realtime audio queue. Without `@Sendable` the closure is
            // inferred `@MainActor`-isolated, so the Swift 6 isolation check
            // crashes on the first delivered buffer. The request box is
            // Sendable-safe by design.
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
            recognitionTask = recognizer.recognitionTask(with: request) { @Sendable [weak self] result, error in
                let rawText: String? = result?.bestTranscription.formattedString
                let isFinal = result?.isFinal ?? false
                let failed = error != nil
                Task { @MainActor in
                    guard let self else { return }
                    if let rawText {
                        self.transcript = rawText
                        onTextUpdate(rawText)
                    }
                    if failed || isFinal {
                        self.stopRecording()
                    }
                }
            }
        } catch {
            errorMessage = error.localizedDescription
            stopRecording()
        }
    }
}
#endif
