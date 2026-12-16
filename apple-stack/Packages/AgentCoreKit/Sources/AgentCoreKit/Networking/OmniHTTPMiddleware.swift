import Foundation
import HTTPTypes
import OpenAPIRuntime

/// Shared bearer-auth and HTTP error mapping for the generated OpenAPI client.
///
/// Swift OpenAPI Generator owns URL construction, request/response coding and
/// transport; this middleware keeps Matrix's existing authentication header and
/// `OmniAPIError` semantics (status code + truncated UTF-8 body snippet) intact
/// for every generated operation.
struct OmniHTTPMiddleware: ClientMiddleware {
    let authToken: String?

    func intercept(
        _ request: HTTPRequest,
        body: HTTPBody?,
        baseURL: URL,
        operationID: String,
        next: @Sendable (HTTPRequest, HTTPBody?, URL) async throws -> (HTTPResponse, HTTPBody?)
    ) async throws -> (HTTPResponse, HTTPBody?) {
        var request = request
        if let authToken, !authToken.isEmpty {
            request.headerFields[.authorization] = "Bearer \(authToken)"
        }

        let (response, responseBody) = try await next(request, body, baseURL)
        guard (200..<300).contains(response.status.code) else {
            let snippet = await Self.errorBodySnippet(from: responseBody)
            throw OmniAPIError(statusCode: Int(response.status.code), body: snippet)
        }
        return (response, responseBody)
    }

    private static func errorBodySnippet(from body: HTTPBody?) async -> String? {
        guard let body else { return nil }
        var bytes: [UInt8] = []
        bytes.reserveCapacity(512)
        do {
            for try await chunk in body {
                if bytes.count < 512 {
                    bytes.append(contentsOf: chunk.prefix(512 - bytes.count))
                }
                if bytes.count >= 512 { break }
            }
        } catch {
            return nil
        }
        guard !bytes.isEmpty, let text = String(bytes: bytes, encoding: .utf8) else {
            return nil
        }
        return String(text.prefix(512))
    }
}
