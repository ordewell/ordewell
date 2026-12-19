import Foundation
import Testing
@testable import OrdewellKit

private struct PushVectors: Decodable {
    struct Valid: Decodable {
        let name: String
        let json: String
        let decoded: Plain
    }
    struct Invalid: Decodable {
        let name: String
        let json: String
        let error: String
    }
    struct Group: Decodable {
        let valid: [Valid]
        let invalid: [Invalid]
    }
    let push: Group
    let pushNotice: Group
}

@Suite("push bodies and notices (wire.json push, pushNotice)")
struct WirePushTests {
    private let vectors: PushVectors

    init() throws {
        vectors = try Fixtures.load(PushVectors.self, "protocol/vectors/wire.json")
    }

    @Test func pushBodiesDecodeAndRoundTrip() throws {
        for v in vectors.push.valid {
            let message = try PushMessage.decode(v.json).get()
            #expect(Plain(message.jsonValue) == v.decoded, "\(v.name)")
            #expect(Plain(try PushMessage.decode(message.encoded()).get().jsonValue) == v.decoded, "\(v.name)")
        }
    }

    @Test func invalidPushBodiesAreRefusedWithTheirCode() {
        for v in vectors.push.invalid {
            #expect(refusal(PushMessage.decode(v.json)) == v.error, "\(v.name)")
        }
    }

    @Test func noticesDecodeAndRoundTrip() throws {
        for v in vectors.pushNotice.valid {
            let notice = try PushNotice.decode(v.json).get()
            #expect(Plain(notice.jsonValue) == v.decoded, "\(v.name)")
            let padded = try notice.encoded()
            #expect(padded.utf8.count % 256 == 0, "\(v.name)")
            #expect(Plain(try PushNotice.decode(padded).get().jsonValue) == v.decoded, "\(v.name)")
        }
    }

    @Test func invalidNoticesAreRefusedWithTheirCode() {
        for v in vectors.pushNotice.invalid {
            #expect(refusal(PushNotice.decode(v.json)) == v.error, "\(v.name)")
        }
    }

    @Test func aNoticeAtEveryFieldsLimitSealsWithinThePushLimit() throws {
        let largest = PushNotice(
            id: "0NHS09TV1tfY2drb3N3e3w", ts: 1_797_500_000, kind: .needsYou,
            title: String(repeating: "x", count: 120), body: String(repeating: "\"", count: 400),
            session: String(repeating: "s", count: 128)
        )
        let text = try largest.encoded()
        #expect(text.utf8.count <= RelayLimits.maxPushNoticeBytes)
        #expect(text.utf8.count + 48 <= RelayLimits.maxPushCiphertextBytes)
        let escaped = PushNotice(
            id: "0NHS09TV1tfY2drb3N3e3w", ts: 1_797_500_000, kind: .needsYou,
            title: String(repeating: "\u{0}", count: 120), body: String(repeating: "\u{0}", count: 400), session: nil
        )
        #expect(throws: WireFailure.self) { try escaped.encoded() }
    }

    @Test func aKeyTwiceIsFoundAtAnyDepthItsSpellingUnescaped() {
        #expect(refusal(parseObject(#"{"a":{"b":1,"b":2}}"#)) == "malformed")
        #expect(refusal(parseObject(#"{"a":[1,{"x":1}],"\u0061":2}"#)) == "malformed")
        #expect(refusal(parseObject(#"{"a":"x\",\"a\":1","b":[{"a":1},{"a":2}],"c":{},"d":["a","a"]}"#)) == "accepted")
        #expect(refusal(parseObject(#"{ "a" : 1 , "b" : { } , "e" : [ ] }"#)) == "accepted")
    }
}
