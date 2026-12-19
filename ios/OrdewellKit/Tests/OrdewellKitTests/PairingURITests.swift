import Foundation
import Testing
@testable import OrdewellKit

private struct URIVectors: Decodable {
    struct Valid: Decodable {
        let name: String
        let uri: String
        let now: Int
        let decoded: Plain
    }
    struct Invalid: Decodable {
        let name: String
        let uri: String
        let now: Int
        let error: String
    }
    struct Group: Decodable {
        let valid: [Valid]
        let invalid: [Invalid]
    }
    let pairingUri: Group
}

@Suite("the pairing QR payload (wire.json pairingUri)")
struct PairingURITests {
    private let vectors: URIVectors

    init() throws {
        vectors = try Fixtures.load(URIVectors.self, "protocol/vectors/wire.json")
    }

    @Test func validURIsDecodeAndReencodeExactly() throws {
        for v in vectors.pairingUri.valid {
            let invite = try PairingInvite.decode(v.uri, now: v.now).get()
            #expect(Plain(invite.jsonValue) == v.decoded, "\(v.name)")
            #expect(try invite.encoded() == v.uri, "\(v.name)")
        }
    }

    @Test func expiredAndMalformedURIsAreRefusedWithTheirCode() {
        for v in vectors.pairingUri.invalid {
            #expect(refusal(PairingInvite.decode(v.uri, now: v.now)) == v.error, "\(v.name)")
        }
    }

    @Test func anInviteLivesFiveMinutes() throws {
        let first = try #require(vectors.pairingUri.valid.first)
        let invite = try PairingInvite.decode(first.uri, now: first.now).get()
        let made = invite.expires - 300
        #expect(refusal(PairingInvite.decode(first.uri, now: made)) == "accepted")
        #expect(refusal(PairingInvite.decode(first.uri, now: invite.expires - 1)) == "accepted")
        #expect(refusal(PairingInvite.decode(first.uri, now: invite.expires)) == "expired")
        #expect(refusal(PairingInvite.decode(first.uri, now: made - 61)) == "expiry-too-far")
    }

    @Test func theConnectURLAndSignedHostComeFromTheRelay() throws {
        let port = try #require(vectors.pairingUri.valid.first { $0.name == "a relay on a port" })
        let invite = try PairingInvite.decode(port.uri, now: port.now).get()
        #expect(invite.relayHost == "relay.example.com:8443")
        #expect(invite.connectURL.absoluteString == "wss://relay.example.com:8443/v1/connect")
        let path = try #require(vectors.pairingUri.valid.first { $0.name.hasPrefix("a self-hosted relay under a path") })
        let underPath = try PairingInvite.decode(path.uri, now: path.now).get()
        #expect(underPath.relayHost == "relay.example.com")
        #expect(underPath.connectURL.absoluteString == "wss://relay.example.com/ordewell/v1/connect")
    }

    @Test func otherRelaySpellingsAreRefused() {
        for url in [
            "wss://relay.ordewell.ai/a/", "wss://127.1", "wss://relay..ordewell.ai", "wss://relay.ordewell.ai:0443",
            "wss://relay.ordewell.ai:70000", "wss://relay.ordewell.ai/./x", "wss://", "ws://localhost.example.com",
            "wss://relay.ordewell.ai#x", "wss://relay.ordewell.ai/a%2f",
        ] {
            #expect(PairingInvite.relayURLProblem(url) != nil, "\(url)")
        }
        for url in ["wss://relay.ordewell.ai", "ws://localhost:8787", "ws://[::1]:8787", "wss://10.0.0.2:8443/relay/v2"] {
            #expect(PairingInvite.relayURLProblem(url) == nil, "\(url)")
        }
    }
}
