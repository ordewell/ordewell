import CryptoKit
import Foundation
import Testing
@testable import OrdewellKit

private struct AuthVectors: Decodable {
    struct Valid: Decodable {
        let name: String
        let header: String
        let host: String
        let now: Int
        let signingString: String
        let decoded: Plain
        let signer: String
        let requestBody: String?
    }
    struct Invalid: Decodable {
        let name: String
        let header: String
        let error: String
        let now: Int?
    }
    struct Auth: Decodable {
        let valid: [Valid]
        let invalid: [Invalid]
        let stale: [Invalid]
    }
    let version: Int
    let keys: WireKeys
    let auth: Auth
}

private extension AuthVectors {
    static let file = "protocol/vectors/wire.json"
    var phoneRelay: WireKeys.Pair { keys.phoneRelay }
}

@Suite("relay connect authentication (wire.json auth)")
struct WireAuthTests {
    private let vectors: AuthVectors

    init() throws {
        vectors = try Fixtures.load(AuthVectors.self, AuthVectors.file)
    }

    @Test func theVectorsAreVersionOne() {
        #expect(vectors.version == 1)
    }

    @Test func validHeadersDecodeReencodeExactlyAndSignTheDocumentedString() throws {
        for v in vectors.auth.valid {
            let auth = try RelayAuth.decode(v.header).get()
            #expect(Plain(auth.jsonValue) == v.decoded, "\(v.name)")
            #expect(try auth.encoded() == v.header, "\(v.name)")
            #expect(auth.signingString(host: v.host) == v.signingString, "\(v.name)")
            #expect((try? auth.checkTime(now: v.now).get()) == auth, "\(v.name)")
        }
    }

    @Test func validHeadersCarryASignatureTheSignerMade() throws {
        for v in vectors.auth.valid {
            let auth = try RelayAuth.decode(v.header).get()
            let key = try Curve25519.Signing.PublicKey(rawRepresentation: Base64URL.decode(v.signer)!)
            #expect(key.isValidSignature(Base64URL.decode(auth.sig)!, for: Data(v.signingString.utf8)), "\(v.name)")
            if let body = v.requestBody {
                #expect(Base64URL.encode(Data(SHA256.hash(data: Data(body.utf8)))) == auth.body, "\(v.name)")
            }
        }
    }

    @Test func invalidHeadersAreRefusedWithTheirCode() {
        for v in vectors.auth.invalid {
            #expect(refusal(RelayAuth.decode(v.header)) == v.error, "\(v.name)")
        }
    }

    @Test func staleHeadersAreRefused() throws {
        for v in vectors.auth.stale {
            let auth = try RelayAuth.decode(v.header).get()
            #expect(refusal(auth.checkTime(now: v.now!)) == v.error, "\(v.name)")
        }
    }

    /// CryptoKit's Ed25519 signatures are randomised, so a fresh one cannot
    /// equal the vector's bytes: the phone's header must instead match the
    /// vector field for field, and its signature verify over the same string.
    @Test func thePhoneSignsAConnectTheRelayAccepts() throws {
        let v = try #require(vectors.auth.valid.first { $0.name == "a phone connects to pair" })
        let expected = try RelayAuth.decode(v.header).get()
        let seed = try #require(Base64URL.decode(vectors.phoneRelay.private))
        let signer = try RelayKey(seed: seed)
        #expect(signer.publicKey == vectors.phoneRelay.public)

        let header = try RelayAuth.signedConnect(
            signer: signer,
            room: expected.room!,
            pairing: expected.pairing,
            host: v.host,
            now: expected.ts,
            nonce: Base64URL.decode(expected.nonce)!
        )
        let auth = try RelayAuth.decode(header).get()
        #expect(auth.action == .connect && auth.role == .phone)
        #expect(auth.room == expected.room && auth.key == expected.key && auth.pairing == expected.pairing)
        #expect(auth.ts == expected.ts && auth.nonce == expected.nonce)
        #expect(auth.signingString(host: v.host) == v.signingString)
        let key = try Curve25519.Signing.PublicKey(rawRepresentation: Base64URL.decode(vectors.phoneRelay.public)!)
        #expect(key.isValidSignature(Base64URL.decode(auth.sig)!, for: Data(v.signingString.utf8)))
    }
}
