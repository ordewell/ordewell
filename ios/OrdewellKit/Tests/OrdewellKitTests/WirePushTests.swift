import Foundation
import Testing
@testable import OrdewellKit

private struct PushWireVectors: Decodable {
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
    private let vectors: PushWireVectors

    init() throws {
        vectors = try Fixtures.load(PushWireVectors.self, "protocol/vectors/wire.json")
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
            #expect(padded.utf8.count == 1792, "\(v.name)")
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
            session: String(repeating: "s", count: 128), workspace: "/" + String(repeating: "w", count: 511)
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

    /// The folder is one line, as `isLine` in core's codec has it: 1 to 512 bytes, with no control or direction character.
    @Test func aFolderIsOneLine() {
        func json(_ folder: String) -> String {
            #"{"v":1,"id":"0NHS09TV1tfY2drb3N3e3w","ts":1797500000,"kind":"failed","title":"t","body":"b","session":"s","workspace":"\#(folder)"}"#
        }
        #expect(refusal(PushNotice.decode(json("/Users/ada/projects/Prüfung 🧪"))) == "accepted")
        #expect(refusal(PushNotice.decode(json(String(repeating: "w", count: 512)))) == "accepted")
        for bad in ["", String(repeating: "w", count: 513), #"/a\nb"#, "/a\u{202e}b"] {
            #expect(refusal(PushNotice.decode(json(bad))) == "bad-field", "\(bad)")
        }
    }

    @Test func aKeyTwiceIsFoundAtAnyDepthItsSpellingUnescaped() {
        #expect(refusal(parseObject(#"{"a":{"b":1,"b":2}}"#)) == "malformed")
        #expect(refusal(parseObject(#"{"a":[1,{"x":1}],"\u0061":2}"#)) == "malformed")
        #expect(refusal(parseObject(#"{"a":"x\",\"a\":1","b":[{"a":1},{"a":2}],"c":{},"d":["a","a"]}"#)) == "accepted")
        #expect(refusal(parseObject(#"{ "a" : 1 , "b" : { } , "e" : [ ] }"#)) == "accepted")
    }
}
