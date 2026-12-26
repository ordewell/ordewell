// One plain HTTPS request to a relay: a typed code's, or the push endpoint's.
import Foundation

public enum RelayRequest {
    /// One request, so a test can stand in for the relay.
    public typealias Send = @Sendable (URLRequest) async throws -> (Data, HTTPURLResponse)

    /// The most an answer of either can be.
    private static let mostRead = 4096

    /// Keeps nothing, follows no redirect and reads no more than an answer can be.
    public static func overNetwork(seconds: Double) -> Send {
        { request in
            let configuration = URLSessionConfiguration.ephemeral
            configuration.timeoutIntervalForRequest = seconds
            configuration.timeoutIntervalForResource = seconds
            let session = URLSession(configuration: configuration, delegate: NoRedirect(), delegateQueue: nil)
            defer { session.invalidateAndCancel() }
            let (bytes, response) = try await session.bytes(for: request)
            var body = Data()
            for try await byte in bytes.prefix(mostRead) { body.append(byte) }
            guard let response = response as? HTTPURLResponse else { throw URLError(.badServerResponse) }
            return (body, response)
        }
    }

    /// The seconds a refusal asks to be left alone for: at most an hour, and a minute where it names none.
    static func askedWait(_ response: HTTPURLResponse) -> Double {
        // Whole seconds, as the relay gives them. A date is none.
        let asked = response.value(forHTTPHeaderField: "Retry-After").flatMap { UInt64($0) }
        return asked.map { min(Double($0), 3600) } ?? 60
    }

    private final class NoRedirect: NSObject, URLSessionTaskDelegate {
        func urlSession(
            _ session: URLSession, task: URLSessionTask, willPerformHTTPRedirection response: HTTPURLResponse, newRequest request: URLRequest
        ) async -> URLRequest? { nil }
    }
}
