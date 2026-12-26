import CryptoKit
import Foundation
import Testing
@testable import OrdewellKit

/// protocol/vectors/push.json, for the entries the phone answers to (protocol/README.md).
struct PushVectors: Decodable {
    struct Request: Decodable {
        let name: String
        let method: String
        let path: String
        let host: String
        let now: Int
        let header: String
        let signingString: String
        let body: String
        let answer: Answer
    }
    struct Answer: Decodable {
        let status: Int
        let body: String?
    }
    struct Handover: Decodable {
        struct Answer: Decodable {
            let status: Int
            let body: Plain
        }
        let name: String
        let method: String
        let path: String
        let body: Plain?
        let answer: Answer
    }
    struct Notices: Decodable {
        struct Shown: Decodable {
            let name: String
            let ciphertext: String
            let notice: Plain
        }
        struct Fixed: Decodable {
            let name: String
            let ciphertext: String
            let why: String
        }
        let seen: [String]
        let now: Int
        let shown: [Shown]
        let fixed: [Fixed]
    }
    let requests: [Request]
    let handover: [Handover]
    let notices: Notices

    static func load() throws -> PushVectors { try Fixtures.load(PushVectors.self, "protocol/vectors/push.json") }

    static func keys() throws -> WireKeys {
        struct File: Decodable { let keys: WireKeys }
        return try Fixtures.load(File.self, "protocol/vectors/wire.json").keys
    }
}

@Suite("push, from the shared vectors (push.json)")
struct PushVectorTests {
    private let vectors: PushVectors
    private let keys: WireKeys
    /// Paired with the vectors' computer, and with another first: a notice does not say which sent it.
    private let shared: PushKeys
    private let noise: Data

    init() throws {
        vectors = try PushVectors.load()
        keys = try PushVectors.keys()
        noise = try #require(Base64URL.decode(keys.phoneNoise.private))
        shared = PushKeys(
            relay: keys.phoneRelay.public,
            computers: [.init(room: RelayKey.generate().publicKey, noise: keys.phoneNoise.public), .init(room: keys.computerRelay.public, noise: keys.computerNoise.public)]
        )
    }

    private func read(_ ciphertext: String, seen: Set<String> = []) throws -> PushReading {
        shared.read(try #require(Base64URL.decode(ciphertext)), noise: noise, now: vectors.notices.now, seen: seen)
    }

    @Test func aNoticeOfAPairedComputerIsRead() throws {
        #expect(!vectors.notices.shown.isEmpty)
        for v in vectors.notices.shown {
            guard case .notice(let notice, let room) = try read(v.ciphertext, seen: Set(vectors.notices.seen)) else {
                Issue.record("\(v.name): not read")
                continue
            }
            #expect(Plain(notice.jsonValue) == v.notice, "\(v.name)")
            #expect(room == keys.computerRelay.public, "\(v.name)")
        }
    }

    @Test func everythingElseIsTheFixedText() throws {
        #expect(!vectors.notices.fixed.isEmpty)
        for v in vectors.notices.fixed {
            #expect(try read(v.ciphertext, seen: Set(vectors.notices.seen)) == .fixed(try #require(PushReading.Why(rawValue: v.why))), "\(v.name)")
        }
    }

    /// CryptoKit's signatures are randomised, so the header is compared field for field and its signature checked.
    @Test func thePhoneSignsWhatTheVectorsSign() async throws {
        let signer = try RelayKey(seed: #require(Base64URL.decode(keys.phoneRelay.private)))
        for v in vectors.requests where v.path != "/v1/push/send" {
            let expected = try RelayAuth.decode(v.header).get()
            let sent = Sent()
            let endpoint = PushEndpoint(
                url: URL(string: "https://\(v.host)")!, now: { Date(timeIntervalSince1970: Double(v.now)) },
                nonce: { Base64URL.decode(expected.nonce)! }
            ) { request in
                sent.note(request)
                return (Data((v.answer.body ?? "").utf8), HTTPURLResponse(url: request.url!, statusCode: v.answer.status, httpVersion: nil, headerFields: nil)!)
            }
            switch try PushMessage.decode(v.body).get() {
            case .register(let token, let environment):
                let credential = try await endpoint.register(token: token, environment: environment, signer: signer)
                #expect(try PushMessage.decode(v.answer.body!).get() == .credential(credential))
            case .unregister(let credential): try await endpoint.unregister(credential, signer: signer)
            default: Issue.record("\(v.name): not a phone's")
            }
            let request = try #require(sent.request)
            #expect(request.httpMethod == v.method && request.url?.absoluteString == "https://\(v.host)\(v.path)", "\(v.name)")
            let body = try #require(request.httpBody)
            #expect(try PushMessage.decode(String(decoding: body, as: UTF8.self)).get() == PushMessage.decode(v.body).get(), "\(v.name)")
            let auth = try RelayAuth.decode(#require(request.value(forHTTPHeaderField: RelayAuth.header))).get()
            #expect(auth.action == expected.action && auth.role == .phone && auth.key == expected.key, "\(v.name)")
            #expect(auth.ts == expected.ts && auth.nonce == expected.nonce, "\(v.name)")
            // Of the body as sent, whatever order its members are in.
            #expect(auth.body == Base64URL.encode(Data(SHA256.hash(data: body))), "\(v.name)")
            let key = try Curve25519.Signing.PublicKey(rawRepresentation: Base64URL.decode(auth.key)!)
            #expect(key.isValidSignature(Base64URL.decode(auth.sig)!, for: Data(auth.signingString(host: v.host).utf8)), "\(v.name)")
        }
    }

    @Test func theCallsToTheComputerAreTheTables() throws {
        for v in vectors.handover {
            let id = ["GET": "phones.push", "PUT": "phones.setPush", "DELETE": "phones.dropPush"][v.method]!
            let request = try #require(SessionRoutes.bundled.listRequest(id))
            #expect(request.method.rawValue == v.method && request.path == v.path, "\(v.name)")
        }
    }
}

private final class Sent: @unchecked Sendable {
    private let lock = NSLock()
    private var last: URLRequest?
    var request: URLRequest? { lock.withLock { last } }
    func note(_ request: URLRequest) { lock.withLock { last = request } }
}
