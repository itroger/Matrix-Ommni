import Foundation
import Network

public struct HTTPRequest: Sendable {
    public let method: String
    public let path: String
    public let query: [String: String]
    public let headers: [String: String]
    public let body: Data

    public init(
        method: String, path: String, query: [String: String] = [:],
        headers: [String: String] = [:], body: Data = Data()
    ) {
        self.method = method
        self.path = path
        self.query = query
        self.headers = headers
        self.body = body
    }
}

public enum HTTPBody: Sendable {
    case bytes(Data)
    case stream(@Sendable (HTTPStreamWriter) async -> Void)
}

public struct HTTPResponse: Sendable {
    public var status: Int
    public var headers: [String: String]
    public var body: HTTPBody

    public init(status: Int = 200, headers: [String: String] = [:], body: HTTPBody) {
        self.status = status
        self.headers = headers
        self.body = body
    }

    public static func json(
        _ payload: JSONPayload, status: Int = 200, headers: [String: String] = [:]
    ) -> HTTPResponse {
        var allHeaders = headers
        allHeaders["Content-Type"] = "application/json; charset=utf-8"
        return HTTPResponse(
            status: status, headers: allHeaders, body: .bytes(encodeJSONData(payload)))
    }

    public static func data(
        _ data: Data, contentType: String, status: Int = 200,
        headers: [String: String] = [:]
    ) -> HTTPResponse {
        var allHeaders = headers
        allHeaders["Content-Type"] = contentType
        return HTTPResponse(status: status, headers: allHeaders, body: .bytes(data))
    }

    public static func text(
        _ text: String, status: Int = 200, headers: [String: String] = [:]
    ) -> HTTPResponse {
        HTTPResponse.data(Data(text.utf8), contentType: "text/plain; charset=utf-8", status: status, headers: headers)
    }

    public static func error(
        _ message: String, status: Int = 400, type: String = "invalid_request_error"
    ) -> HTTPResponse {
        .json(
            .object([
                "error": .object([
                    "message": .string(message),
                    "type": .string(type),
                    "param": .null,
                    "code": .null,
                ])
            ]),
            status: status)
    }

    public static func stream(
        contentType: String = "text/event-stream; charset=utf-8",
        headers: [String: String] = [:],
        _ write: @escaping @Sendable (HTTPStreamWriter) async -> Void
    ) -> HTTPResponse {
        var allHeaders = headers
        allHeaders["Content-Type"] = contentType
        allHeaders["Cache-Control"] = "no-cache"
        allHeaders["X-Accel-Buffering"] = "no"
        return HTTPResponse(status: 200, headers: allHeaders, body: .stream(write))
    }
}

public final class HTTPStreamWriter: @unchecked Sendable {
    private let connection: NWConnection

    init(connection: NWConnection) {
        self.connection = connection
    }

    public func write(_ data: Data) async {
        guard !Task.isCancelled, !data.isEmpty else { return }
        var chunk = Data()
        chunk.append(Data("\(String(data.count, radix: 16))\r\n".utf8))
        chunk.append(data)
        chunk.append(Data("\r\n".utf8))
        await send(chunk)
    }

    public func writeString(_ string: String) async {
        await write(Data(string.utf8))
    }

    public func writeSSE(_ payload: String) async {
        await writeString("data: \(payload)\n\n")
    }

    public func writeSSE(event: String, payload: String) async {
        await writeString("event: \(event)\ndata: \(payload)\n\n")
    }

    public func finish() async {
        await send(Data("0\r\n\r\n".utf8))
    }

    private func send(_ data: Data) async {
        await withCheckedContinuation { (continuation: CheckedContinuation<Void, Never>) in
            connection.send(
                content: data,
                completion: .contentProcessed { [connection] error in
                    if error != nil { connection.cancel() }
                    continuation.resume()
                })
        }
    }
}

public struct HTTPRequestHead: Sendable {
    public let method: String
    public let target: String
    public let version: String
    public let headers: [String: String]
    public let endOffset: Int
}

public enum HTTPParseError: Error, CustomStringConvertible {
    case malformedHead(String)
    case bodyTooLarge(Int)
    case malformedChunkedBody

    public var description: String {
        switch self {
        case .malformedHead(let detail): return "Malformed HTTP request: \(detail)"
        case .bodyTooLarge(let limit): return "Request body exceeds limit of \(limit) bytes"
        case .malformedChunkedBody: return "Malformed chunked request body"
        }
    }
}

public enum HTTPParser {
    private static let crlf = Data([0x0D, 0x0A])
    private static let headerTerminator = Data([0x0D, 0x0A, 0x0D, 0x0A])

    public static func findHeaderEnd(in data: Data) -> Int? {
        guard let range = data.range(of: headerTerminator) else { return nil }
        return range.upperBound
    }

    public static func parseHead(_ data: Data, headerEnd: Int? = nil) throws -> HTTPRequestHead? {
        guard let end = headerEnd ?? findHeaderEnd(in: data) else { return nil }
        guard let text = String(data: data.prefix(end - 4), encoding: .utf8) else {
            throw HTTPParseError.malformedHead("headers are not valid UTF-8")
        }
        let lines = text.components(separatedBy: "\r\n")
        guard let requestLine = lines.first, !requestLine.isEmpty else {
            throw HTTPParseError.malformedHead("missing request line")
        }
        let parts = requestLine.split(separator: " ", maxSplits: 2, omittingEmptySubsequences: true)
        guard parts.count == 3 else {
            throw HTTPParseError.malformedHead("invalid request line")
        }
        var headers: [String: String] = [:]
        for line in lines.dropFirst() where !line.isEmpty {
            guard let colon = line.firstIndex(of: ":") else { continue }
            let name = line[..<colon].trimmingCharacters(in: .whitespaces).lowercased()
            let value = line[line.index(after: colon)...].trimmingCharacters(in: .whitespaces)
            if let existing = headers[name] {
                headers[name] = existing + ", " + value
            } else {
                headers[name] = value
            }
        }
        return HTTPRequestHead(
            method: String(parts[0]).uppercased(),
            target: String(parts[1]),
            version: String(parts[2]),
            headers: headers,
            endOffset: end)
    }

    /// Returns the decoded body, or nil when the buffer does not yet contain a
    /// complete body. Only `Content-Length` and chunked transfer encoding are
    /// supported, which covers every OpenAI-compatible client.
    public static func extractBody(
        from buffer: Data, head: HTTPRequestHead, maxBodyBytes: Int
    ) throws -> Data? {
        if let transfer = head.headers["transfer-encoding"]?.lowercased(),
            transfer.contains("chunked")
        {
            guard let result = decodeChunked(buffer: buffer, start: head.endOffset, maxBytes: maxBodyBytes)
            else { return nil }
            return result.body
        }
        let length: Int
        if let raw = head.headers["content-length"] {
            guard let parsed = Int(raw.trimmingCharacters(in: .whitespaces)), parsed >= 0 else {
                throw HTTPParseError.malformedHead("invalid Content-Length")
            }
            length = parsed
        } else {
            length = 0
        }
        if length > maxBodyBytes {
            throw HTTPParseError.bodyTooLarge(maxBodyBytes)
        }
        guard buffer.count >= head.endOffset + length else { return nil }
        return buffer.subdata(in: head.endOffset ..< (head.endOffset + length))
    }

    private static func decodeChunked(
        buffer: Data, start: Int, maxBytes: Int
    ) -> (body: Data, consumed: Int)? {
        var cursor = start
        var body = Data()
        while true {
            guard let lineEndRelative = buffer[cursor...].range(of: crlf) else { return nil }
            let lineEnd = lineEndRelative.lowerBound
            guard let sizeLine = String(data: buffer[cursor..<lineEnd], encoding: .utf8) else {
                return nil
            }
            let hex = sizeLine.split(separator: ";", maxSplits: 1).first.map(String.init)?
                .trimmingCharacters(in: .whitespaces) ?? ""
            guard let size = Int(hex, radix: 16), size >= 0 else { return nil }
            cursor = lineEnd + 2
            if size == 0 {
                // Consume optional trailers until an empty line.
                while true {
                    guard let trailerEndRelative = buffer[cursor...].range(of: crlf) else { return nil }
                    let trailerEnd = trailerEndRelative.lowerBound
                    if trailerEnd == cursor {
                        return (body, cursor + 2)
                    }
                    cursor = trailerEnd + 2
                }
            }
            if body.count + size > maxBytes {
                return (Data(), cursor)
            }
            guard buffer.count >= cursor + size + 2 else { return nil }
            body.append(buffer.subdata(in: cursor ..< (cursor + size)))
            cursor += size
            guard buffer.count >= cursor + 2,
                buffer[cursor..<(cursor + 2)] == crlf
            else { return nil }
            cursor += 2
        }
    }
}

public final class HTTPServer: @unchecked Sendable {
    public typealias Handler = @Sendable (HTTPRequest) async -> HTTPResponse

    private let listener: NWListener
    private let queue = DispatchQueue(label: "mlx-swift-server.listener")
    private let handler: Handler
    private let allowedHosts: Set<String>
    private let maxBodyBytes: Int
    private let maxHeaderBytes = 64 * 1024
    private let startLock = NSLock()
    private var startContinuation: CheckedContinuation<Void, Error>?
    private var started = false
    private var startError: Error?

    public init(
        host: String, port: UInt16, allowedHosts: [String] = [], maxBodyBytes: Int = 64 * 1024 * 1024,
        handler: @escaping Handler
    ) throws {
        let parameters = NWParameters.tcp
        parameters.allowLocalEndpointReuse = true
        guard let endpointPort = NWEndpoint.Port(rawValue: port) else {
            throw NSError(domain: "HTTPServer", code: 1, userInfo: [NSLocalizedDescriptionKey: "Invalid port \(port)"])
        }
        if !host.isEmpty {
            parameters.requiredLocalEndpoint = .hostPort(
                host: NWEndpoint.Host(host), port: endpointPort)
        }
        self.listener = try NWListener(using: parameters)
        self.handler = handler
        self.allowedHosts = Set(allowedHosts.map { $0.lowercased() })
        self.maxBodyBytes = maxBodyBytes
    }

    func startListening() async throws {
        try await withCheckedThrowingContinuation { (continuation: CheckedContinuation<Void, Error>) in
            startLock.lock()
            startContinuation = continuation
            startLock.unlock()

            listener.stateUpdateHandler = { [weak self] state in
                guard let self else { return }
                switch state {
                case .ready:
                    logInfo("mlx-swift-server listening on \(self.listener.port?.rawValue ?? 0)")
                    self.finishStart(.success(()))
                case .failed(let error):
                    self.finishStart(.failure(error))
                default:
                    break
                }
            }
            listener.newConnectionHandler = { [weak self] connection in
                self?.accept(connection)
            }
            listener.start(queue: queue)
        }
    }

    var listeningPort: UInt16? { listener.port?.rawValue }

    public func run() async throws {
        try await startListening()
        // Keep the process (and listener) alive while the server is running.
        while true {
            _ = self.listener
            try await Task.sleep(for: .seconds(3600))
        }
    }

    private func finishStart(_ result: Result<Void, Error>) {
        startLock.lock()
        let continuation = startContinuation
        switch result {
        case .success:
            started = true
        case .failure(let error):
            startError = error
        }
        startContinuation = nil
        startLock.unlock()
        if let continuation {
            continuation.resume(with: result)
        }
    }

    private func accept(_ connection: NWConnection) {
        connection.start(queue: queue)
        let reader = ConnectionReader(
            connection: connection, server: self, maxBodyBytes: maxBodyBytes,
            maxHeaderBytes: maxHeaderBytes)
        reader.receiveMore()
    }

    fileprivate func dispatch(_ request: HTTPRequest, on connection: NWConnection) async {
        if !isHostAllowed(request.headers["host"]) {
            await sendResponse(HTTPResponse.error("Host not allowed", status: 403, type: "invalid_request_error"), on: connection)
            return
        }
        guard !Task.isCancelled else { return }
        let response = await handler(request)
        guard !Task.isCancelled else { return }
        await sendResponse(response, on: connection)
    }

    private func isHostAllowed(_ rawHost: String?) -> Bool {
        let loopback: Set<String> = ["127.0.0.1", "localhost", "::1", "[::1]"]
        guard let rawHost = rawHost?.trimmingCharacters(in: .whitespaces), !rawHost.isEmpty else {
            return true
        }
        var host = rawHost.lowercased()
        if host.hasPrefix("[") {
            if let closing = host.firstIndex(of: "]") {
                host = String(host[...closing])
            }
        } else if let colon = host.lastIndex(of: ":"), host.firstIndex(of: ":") == colon {
            host = String(host[..<colon])
        }
        return loopback.contains(host) || allowedHosts.contains(host)
    }

    private func sendResponse(_ response: HTTPResponse, on connection: NWConnection) async {
        var headers = response.headers
        headers["Connection"] = "close"
        switch response.body {
        case .bytes(let body):
            headers["Content-Length"] = String(body.count)
            var head = "HTTP/1.1 \(response.status) \(reasonPhrase(response.status))\r\n"
            for (name, value) in headers {
                head += "\(name): \(value)\r\n"
            }
            head += "\r\n"
            var data = Data(head.utf8)
            data.append(body)
            await withCheckedContinuation { (continuation: CheckedContinuation<Void, Never>) in
                connection.send(
                    content: data,
                    completion: .contentProcessed { _ in
                        continuation.resume()
                    })
            }
            connection.cancel()
        case .stream(let write):
            headers["Transfer-Encoding"] = "chunked"
            var head = "HTTP/1.1 \(response.status) \(reasonPhrase(response.status))\r\n"
            for (name, value) in headers {
                head += "\(name): \(value)\r\n"
            }
            head += "\r\n"
            let writer = HTTPStreamWriter(connection: connection)
            let sent = await withCheckedContinuation { continuation in
                connection.send(
                    content: Data(head.utf8),
                    completion: .contentProcessed { error in
                        continuation.resume(returning: error == nil)
                    })
            }
            guard sent, !Task.isCancelled else {
                connection.cancel()
                return
            }
            await write(writer)
            guard !Task.isCancelled else { return }
            await writer.finish()
            // Give the final chunk a moment to flush before closing.
            await withCheckedContinuation { (continuation: CheckedContinuation<Void, Never>) in
                connection.send(
                    content: nil, contentContext: .defaultMessage, isComplete: true,
                    completion: .contentProcessed { _ in
                        continuation.resume()
                    })
            }
            connection.cancel()
        }
    }

    private func reasonPhrase(_ status: Int) -> String {
        switch status {
        case 200: return "OK"
        case 400: return "Bad Request"
        case 403: return "Forbidden"
        case 404: return "Not Found"
        case 405: return "Method Not Allowed"
        case 413: return "Payload Too Large"
        case 422: return "Unprocessable Entity"
        case 500: return "Internal Server Error"
        case 503: return "Service Unavailable"
        default: return "OK"
        }
    }
}

private final class ConnectionReader: @unchecked Sendable {
    private let connection: NWConnection
    private let server: HTTPServer?
    private let maxBodyBytes: Int
    private let maxHeaderBytes: Int
    private let lock = NSLock()
    private var buffer = Data()
    private var head: HTTPRequestHead?
    private var continueSent = false
    private var handled = false

    init(
        connection: NWConnection, server: HTTPServer, maxBodyBytes: Int, maxHeaderBytes: Int
    ) {
        self.connection = connection
        self.server = server
        self.maxBodyBytes = maxBodyBytes
        self.maxHeaderBytes = maxHeaderBytes
    }

    func receiveMore() {
        connection.receive(minimumIncompleteLength: 1, maximumLength: 256 * 1024) {
            [self] data, _, isComplete, error in
            self.handle(data: data, isComplete: isComplete, error: error)
        }
    }

    private func handle(data: Data?, isComplete: Bool, error: NWError?) {
        lock.lock()
        if let data { buffer.append(data) }
        if handled {
            lock.unlock()
            return
        }
        do {
            if head == nil {
                if let end = HTTPParser.findHeaderEnd(in: buffer) {
                    if end > maxHeaderBytes {
                        handled = true
                        lock.unlock()
                        sendError(HTTPResponse.error("Request headers too large", status: 413))
                        return
                    }
                    let parsed = try HTTPParser.parseHead(buffer, headerEnd: end)
                    head = parsed
                    if let parsed,
                        parsed.headers["expect"]?.lowercased().contains("100-continue") == true,
                        !continueSent
                    {
                        continueSent = true
                        connection.send(
                            content: Data("HTTP/1.1 100 Continue\r\n\r\n".utf8), completion: .idempotent)
                    }
                }
            }
            if let head {
                if let body = try HTTPParser.extractBody(
                    from: buffer, head: head, maxBodyBytes: maxBodyBytes)
                {
                    handled = true
                    buffer.removeAll(keepingCapacity: false)
                    let request = Self.makeRequest(head: head, body: body)
                    let connection = self.connection
                    let server = self.server
                    lock.unlock()
                    if let server {
                        let task = Task {
                            await server.dispatch(request, on: connection)
                        }
                        // One request per connection. Watch for EOF even during silent prefill.
                        if isComplete || error != nil {
                            task.cancel()
                            connection.cancel()
                        } else {
                            watchDisconnect(task)
                        }
                    }
                    return
                }
            }
        } catch let parseError as HTTPParseError {
            if case .bodyTooLarge = parseError {
                handled = true
                lock.unlock()
                sendError(HTTPResponse.error(parseError.description, status: 413, type: "invalid_request_error"))
                return
            }
            handled = true
            lock.unlock()
            sendError(HTTPResponse.error(parseError.description, status: 400, type: "invalid_request_error"))
            return
        } catch {
            handled = true
            lock.unlock()
            sendError(HTTPResponse.error("Bad request: \(error.localizedDescription)", status: 400))
            return
        }
        let shouldContinue = !handled && head == nil
        lock.unlock()

        if handled { return }
        if isComplete || error != nil {
            if head == nil {
                connection.cancel()
            } else if !shouldContinue {
                connection.cancel()
            }
            return
        }
        receiveMore()
    }

    private func watchDisconnect(_ task: Task<Void, Never>) {
        connection.receive(minimumIncompleteLength: 1, maximumLength: 4096) {
            [self] _, _, complete, error in
            if complete || error != nil {
                task.cancel()
                connection.cancel()
            } else {
                watchDisconnect(task)
            }
        }
    }

    private static func makeRequest(head: HTTPRequestHead, body: Data) -> HTTPRequest {
        var path = head.target
        var query: [String: String] = [:]
        if let question = path.firstIndex(of: "?") {
            let queryString = String(path[path.index(after: question)...])
            path = String(path[..<question])
            for pair in queryString.split(separator: "&") {
                let parts = pair.split(separator: "=", maxSplits: 1, omittingEmptySubsequences: false)
                let key = String(parts[0]).removingPercentEncoding ?? String(parts[0])
                let value = parts.count > 1
                    ? (String(parts[1]).removingPercentEncoding ?? String(parts[1])) : ""
                query[key] = value
            }
        }
        return HTTPRequest(
            method: head.method, path: path, query: query, headers: head.headers, body: body)
    }

    private func sendError(_ response: HTTPResponse) {
        let connection = self.connection
        let server = self.server
        Task {
            guard let server else { return }
            // Reuse dispatch-free response writer through a small helper on the server.
            await server.sendDirect(response, on: connection)
        }
    }
}

extension HTTPServer {
    fileprivate func sendDirect(_ response: HTTPResponse, on connection: NWConnection) async {
        // `sendResponse` is private to the file; this wrapper is only used for
        // errors detected inside ConnectionReader above.
        let body: Data
        let contentType = response.headers["Content-Type"] ?? "application/json; charset=utf-8"
        switch response.body {
        case .bytes(let bytes): body = bytes
        case .stream: body = Data()
        }
        let head = "HTTP/1.1 \(response.status) OK\r\nContent-Type: \(contentType)\r\nContent-Length: \(body.count)\r\nConnection: close\r\n\r\n"
        var data = Data(head.utf8)
        data.append(body)
        await withCheckedContinuation { (continuation: CheckedContinuation<Void, Never>) in
            connection.send(
                content: data,
                completion: .contentProcessed { _ in
                    continuation.resume()
                })
        }
        connection.cancel()
    }
}

public func logInfo(_ message: String) {
    let line = "[mlx-swift-server] \(message)\n"
    if let data = line.data(using: .utf8) {
        FileHandle.standardError.write(data)
    }
}
