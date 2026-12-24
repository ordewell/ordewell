// From a typed code to the invite the QR code holds, by way of the relay
// (ADR-0088, "A typed code"). What it finds is a pairing URI like any other:
// the app asks which computer this is before it pairs.
import Foundation

/// Why a typed code gave no invite.
public enum TypedCodeError: Error, Equatable, Sendable {
    /// No computer shows this code: it is mistyped, or it expired. The relay cannot tell which.
    case unknown
    case tooManyTries
    /// The relay is stopped, or something in front of it answers in its place.
    case relayAway
    /// A relay from before typed codes, or no relay.
    case notOffered
    case offline
}

extension TypedCode {
    /// One HTTP request, so a test can stand in for the relay.
    public typealias Send = @Sendable (URLRequest) async throws -> (Data, HTTPURLResponse)

    /// The pairing URI the computer sealed under this code and left at `relay`, a canonical base URL.
    public func invite(from relay: String, now: Date = Date(), send: Send = TypedCode.overNetwork) async throws -> String {
        for day in Self.days(now: Int(now.timeIntervalSince1970)) {
            let keys = keys(day: day)
            try Task.checkCancellation()
            guard let sealed = try await Self.take(Base64URL.encode(keys.address), from: relay, send: send) else { continue }
            // Only this code finds the address, so what does not open there is no computer's.
            guard let uri = try? keys.open(sealed) else { throw TypedCodeError.notOffered }
            return uri
        }
        throw TypedCodeError.unknown
    }

    /// Nil when the relay holds nothing under `address`.
    private static func take(_ address: String, from relay: String, send: Send) async throws -> Data? {
        // ws becomes http, and wss https.
        var request = URLRequest(url: URL(string: "http" + relay.dropFirst(2) + "/v1/code")!)
        request.httpMethod = "POST"
        request.httpBody = Self.request(address: address)
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        let body: Data
        let response: HTTPURLResponse
        do {
            (body, response) = try await send(request)
        } catch {
            if Task.isCancelled { throw CancellationError() }
            throw TypedCodeError.offline
        }
        switch response.statusCode {
        case 200:
            guard case .success(let sealed) = answer(String(decoding: body, as: UTF8.self)) else { throw TypedCodeError.notOffered }
            return sealed
        // Another 404 is of a relay that knows no such path.
        case 404 where response.value(forHTTPHeaderField: "Ordewell-Relay-Refusal") == "no-code": return nil
        case 429: throw TypedCodeError.tooManyTries
        case 500...: throw TypedCodeError.relayAway
        default: throw TypedCodeError.notOffered
        }
    }

    /// Keeps nothing, follows no redirect and reads no more than an answer can be.
    public static let overNetwork: Send = { request in
        let configuration = URLSessionConfiguration.ephemeral
        configuration.timeoutIntervalForRequest = 15
        let session = URLSession(configuration: configuration, delegate: NoRedirect(), delegateQueue: nil)
        defer { session.invalidateAndCancel() }
        let (bytes, response) = try await session.bytes(for: request)
        var body = Data()
        for try await byte in bytes.prefix(4096) { body.append(byte) }
        guard let response = response as? HTTPURLResponse else { throw URLError(.badServerResponse) }
        return (body, response)
    }

    private final class NoRedirect: NSObject, URLSessionTaskDelegate {
        func urlSession(
            _ session: URLSession, task: URLSessionTask, willPerformHTTPRedirection response: HTTPURLResponse, newRequest request: URLRequest
        ) async -> URLRequest? { nil }
    }
}

extension PairingInvite {
    /// A relay's canonical base URL from its address as a person types it, with
    /// or without `wss://`; Ordewell's own for nothing, nil for no address.
    public static func relay(typed: String) -> String? {
        var text = typed.trimmingCharacters(in: .whitespacesAndNewlines)
        if text.isEmpty { return officialRelay }
        var scheme = "wss://"
        for (written, meant) in [("wss://", "wss://"), ("https://", "wss://"), ("ws://", "ws://")] where text.lowercased().hasPrefix(written) {
            scheme = meant
            text = String(text.dropFirst(written.count))
            break
        }
        while text.hasSuffix("/") { text.removeLast() }
        // A host has no case; a path does.
        let host = text.prefix { $0 != "/" }
        let relay = scheme + host.lowercased() + text.dropFirst(host.count)
        return relayURLProblem(relay) == nil ? relay : nil
    }
}
