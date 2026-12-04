import Foundation

#if canImport(SwiftUI)
import SwiftUI
#endif

/// One parsed line from a unified diff.
public struct DiffLine: Identifiable, Equatable, Sendable {
    public enum Kind: Sendable, Equatable {
        case context
        case addition
        case deletion
    }

    public let id: Int
    public let oldLine: Int?
    public let newLine: Int?
    public let text: String
    public let kind: Kind
}

/// A side-by-side pair. Context lines fill both sides; replacements align
/// deletion/additions row by row.
public struct DiffPair: Identifiable, Equatable, Sendable {
    public let id: Int
    public let left: DiffLine?
    public let right: DiffLine?
}

public struct DiffHunk: Identifiable, Equatable, Sendable {
    public let id: Int
    public let header: String
    public let lines: [DiffLine]
    public let pairs: [DiffPair]
}

/// Minimal unified-diff parser used by the macOS/iOS diff inspector.
public struct ParsedDiff: Equatable, Sendable {
    public let hunks: [DiffHunk]
    public let additions: Int
    public let deletions: Int

    public init(unifiedDiff: String) {
        let rawLines = unifiedDiff.split(separator: "\n", omittingEmptySubsequences: false)
            .map(String.init)
        var hunks: [DiffHunk] = []
        var currentHeader = ""
        var currentLines: [DiffLine] = []
        var oldLine = 0
        var newLine = 0
        var lineId = 0
        var hunkId = 0
        var additions = 0
        var deletions = 0

        func flush() {
            guard !currentHeader.isEmpty || !currentLines.isEmpty else { return }
            let pairs = Self.pair(currentLines)
            hunks.append(
                DiffHunk(
                    id: hunkId,
                    header: currentHeader,
                    lines: currentLines,
                    pairs: pairs
                )
            )
            hunkId += 1
            currentHeader = ""
            currentLines = []
        }

        func parseHunkHeader(_ line: String) {
            // "@@ -12,3 +12,4 @@ optional context"
            oldLine = 0
            newLine = 0
            let parts = line.split(separator: " ")
            for part in parts where part.hasPrefix("-") || part.hasPrefix("+") {
                let value = part.dropFirst()
                let first = value.split(separator: ",").first.map(String.init) ?? ""
                if let parsed = Int(first) {
                    if part.hasPrefix("-") {
                        oldLine = max(0, parsed - 1)
                    } else {
                        newLine = max(0, parsed - 1)
                    }
                }
            }
            currentHeader = line
        }

        for line in rawLines {
            if line.hasPrefix("@@") {
                flush()
                parseHunkHeader(line)
                continue
            }
            if line.hasPrefix("diff --git")
                || line.hasPrefix("index ")
                || line.hasPrefix("--- ")
                || line.hasPrefix("+++ ") {
                continue
            }
            guard !currentHeader.isEmpty else { continue }
            if line.hasPrefix("\\") { continue }

            if line.hasPrefix("+") {
                newLine += 1
                currentLines.append(
                    DiffLine(
                        id: lineId,
                        oldLine: nil,
                        newLine: newLine,
                        text: String(line.dropFirst()),
                        kind: .addition
                    )
                )
                additions += 1
            } else if line.hasPrefix("-") {
                oldLine += 1
                currentLines.append(
                    DiffLine(
                        id: lineId,
                        oldLine: oldLine,
                        newLine: nil,
                        text: String(line.dropFirst()),
                        kind: .deletion
                    )
                )
                deletions += 1
            } else {
                oldLine += 1
                newLine += 1
                currentLines.append(
                    DiffLine(
                        id: lineId,
                        oldLine: oldLine,
                        newLine: newLine,
                        text: line.hasPrefix(" ") ? String(line.dropFirst()) : line,
                        kind: .context
                    )
                )
            }
            lineId += 1
        }
        flush()

        self.hunks = hunks
        self.additions = additions
        self.deletions = deletions
    }

    private static func pair(_ lines: [DiffLine]) -> [DiffPair] {
        var pairs: [DiffPair] = []
        var index = 0
        var pairId = 0

        while index < lines.count {
            let line = lines[index]
            if line.kind == .context {
                pairs.append(DiffPair(id: pairId, left: line, right: line))
                pairId += 1
                index += 1
                continue
            }

            var deletions: [DiffLine] = []
            var additions: [DiffLine] = []
            while index < lines.count, lines[index].kind != .context {
                if lines[index].kind == .deletion {
                    deletions.append(lines[index])
                } else {
                    additions.append(lines[index])
                }
                index += 1
            }
            let count = max(deletions.count, additions.count)
            for offset in 0 ..< count {
                pairs.append(
                    DiffPair(
                        id: pairId,
                        left: offset < deletions.count ? deletions[offset] : nil,
                        right: offset < additions.count ? additions[offset] : nil
                    )
                )
                pairId += 1
            }
        }

        return pairs
    }
}

#if canImport(SwiftUI)
public struct DiffDetailView: View {
    public enum Mode: String, CaseIterable, Identifiable {
        case split
        case inline

        public var id: String { rawValue }
        public var title: String { self == .split ? "并排" : "内联" }
    }

    private let diff: CodeDiffPayload
    @State private var mode: Mode = .split

    public init(diff: CodeDiffPayload) {
        self.diff = diff
    }

    public var body: some View {
        let parsed = ParsedDiff(unifiedDiff: diff.unifiedDiff)
        VStack(alignment: .leading, spacing: 6) {
            HStack(spacing: 8) {
                Text("+\(diff.additions ?? parsed.additions)")
                    .foregroundStyle(.green)
                Text("-\(diff.deletions ?? parsed.deletions)")
                    .foregroundStyle(.red)
                if let status = diff.status {
                    Text(status)
                        .foregroundStyle(.secondary)
                }
                Spacer()
                Picker("Diff Mode", selection: $mode) {
                    ForEach(Mode.allCases) { item in
                        Text(item.title).tag(item)
                    }
                }
                .pickerStyle(.segmented)
                .labelsHidden()
                .frame(width: 120)
            }
            .font(.system(size: 11, design: .monospaced))

            if parsed.hunks.isEmpty {
                Text(diff.unifiedDiff)
                    .font(.system(size: 11, design: .monospaced))
                    .textSelection(.enabled)
                    .frame(maxWidth: .infinity, alignment: .leading)
            } else {
                ForEach(parsed.hunks) { hunk in
                    hunkView(hunk)
                }
            }
        }
    }

    @ViewBuilder
    private func hunkView(_ hunk: DiffHunk) -> some View {
        VStack(alignment: .leading, spacing: 0) {
            if !hunk.header.isEmpty {
                Text(hunk.header)
                    .font(.system(size: 10, design: .monospaced))
                    .foregroundStyle(.secondary)
                    .padding(.horizontal, 6)
                    .padding(.vertical, 3)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .background(Color.secondary.opacity(0.08))
            }

            if mode == .inline {
                ForEach(hunk.lines) { line in
                    inlineRow(line)
                }
            } else {
                ForEach(hunk.pairs) { pair in
                    HStack(alignment: .top, spacing: 0) {
                        splitCell(pair.left, oldSide: true)
                        Divider()
                        splitCell(pair.right, oldSide: false)
                    }
                }
            }
        }
        .overlay(
            RoundedRectangle(cornerRadius: 8)
                .strokeBorder(Color.secondary.opacity(0.16), lineWidth: 1)
        )
        .clipShape(RoundedRectangle(cornerRadius: 8))
    }

    @ViewBuilder
    private func inlineRow(_ line: DiffLine) -> some View {
        HStack(alignment: .top, spacing: 6) {
            lineNumber(line.oldLine)
            lineNumber(line.newLine)
            Text(sign(for: line) + line.text)
                .font(.system(size: 11, design: .monospaced))
                .textSelection(.enabled)
                .frame(maxWidth: .infinity, alignment: .leading)
                .padding(.vertical, 1)
        }
        .padding(.horizontal, 6)
        .background(background(for: line.kind))
    }

    @ViewBuilder
    private func splitCell(_ line: DiffLine?, oldSide: Bool) -> some View {
        HStack(alignment: .top, spacing: 6) {
            lineNumber(oldSide ? line?.oldLine : line?.newLine)
            Text(line?.text ?? "")
                .font(.system(size: 11, design: .monospaced))
                .textSelection(.enabled)
                .frame(maxWidth: .infinity, alignment: .leading)
                .padding(.vertical, 1)
        }
        .padding(.horizontal, 6)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(background(for: line?.kind))
    }

    @ViewBuilder
    private func lineNumber(_ value: Int?) -> some View {
        Text(value.map(String.init) ?? "")
            .font(.system(size: 10, design: .monospaced))
            .foregroundStyle(.secondary)
            .frame(width: 28, alignment: .trailing)
    }

    private func sign(for line: DiffLine) -> String {
        switch line.kind {
        case .addition: return "+"
        case .deletion: return "-"
        case .context: return " "
        }
    }

    private func background(for kind: DiffLine.Kind?) -> Color {
        switch kind {
        case .addition: return Color.green.opacity(0.12)
        case .deletion: return Color.red.opacity(0.12)
        case .context, .none: return Color.clear
        }
    }
}
#endif
