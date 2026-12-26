// The phone's two requests to the push endpoint (ADR-0088, "Push"): a
// credential for one computer, and taking one back. Each is signed with the
// phone's relay key over the body as sent.
import Foundation

public struct PushEndpoint: Sendable {
    public enum Failure: Error, Equatable, Sendable {
        /// It asks to be left alone for this many seconds.
        case asksToWait(Double)
        /// The phone's clock is not the relay's.
        case clock
        /// No answer, or none that says what to do.
        case failed
    }

    private let url: URL
    private let now: @Sendable () -> Date
    private let nonce: @Sendable () -> Data
    private let send: RelayRequest.Send

    public init(
        url: URL = PushMessage.officialURL, now: @escaping @Sendable () -> Date = { Date() },
        nonce: @escaping @Sendable () -> Data = { RelayEndpoint.freshNonce() }, send: @escaping RelayRequest.Send = RelayRequest.overNetwork(seconds: 20)
    ) {
        self.url = url
        self.now = now
        self.nonce = nonce
        self.send = send
    }

    /// A new credential, for one computer to push to this phone with.
    func register(token: String, environment: PushEnvironment, signer: RelayKey) async throws -> String {
        let answer = try await post(.register(token: token, environment: environment), as: .pushRegister, to: "register", signer: signer, expecting: 200)
        guard case .success(.credential(let credential)) = PushMessage.decode(String(decoding: answer, as: UTF8.self)) else { throw Failure.failed }
        return credential
    }

    /// Returns once nobody can push with it any more.
    func unregister(_ credential: String, signer: RelayKey) async throws {
        _ = try await post(.unregister(credential: credential), as: .pushUnregister, to: "unregister", signer: signer, expecting: 204)
    }

    private func post(_ message: PushMessage, as action: RelayAction, to route: String, signer: RelayKey, expecting status: Int) async throws -> Data {
        let body = Data(try message.encoded().utf8)
        var request = URLRequest(url: url.appendingPathComponent("v1/push/\(route)"))
        request.httpMethod = "POST"
        request.httpBody = body
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.setValue(
            try RelayAuth.signedPush(action, signer: signer, body: body, host: Self.authority(url), now: Int(now().timeIntervalSince1970), nonce: nonce()),
            forHTTPHeaderField: RelayAuth.header
        )
        let answer: Data
        let response: HTTPURLResponse
        do {
            (answer, response) = try await send(request)
        } catch {
            throw Failure.failed
        }
        switch response.statusCode {
        case status: return answer
        case 401 where response.value(forHTTPHeaderField: "Ordewell-Relay-Refusal") == "stale": throw Failure.clock
        case 429, 503: throw Failure.asksToWait(RelayRequest.askedWait(response))
        default: throw Failure.failed
        }
    }

    private static func authority(_ url: URL) -> String {
        let host = url.host() ?? ""
        return url.port.map { "\(host):\($0)" } ?? host
    }
}
