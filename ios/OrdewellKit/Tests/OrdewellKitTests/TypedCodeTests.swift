import Foundation
import Testing
@testable import OrdewellKit

private struct CodeVectors: Decodable {
    struct Typed: Decodable { let name, typed, code: String }
    struct Days: Decodable { let name: String; let now: Int; let days: [Int] }
    struct Sealed: Decodable { let name, code, uri, slow, address, key, sealed: String; let expires, day: Int }
    struct Refused: Decodable { let name, code, sealed, error: String; let day: Int }
    struct Valid: Decodable { let name, json: String; let decoded: Plain }
    struct Invalid: Decodable { let name, json, error: String }
    struct Group: Decodable { let valid: [Valid]; let invalid: [Invalid] }
    let typed: [Typed]
    let days: [Days]
    let sealed: [Sealed]
    let refused: [Refused]
    let requests: Group
    let answers: Group
}

private let vectors = try! Fixtures.load(CodeVectors.self, "protocol/vectors/code.json")

/// A relay that answers each request as the test says, and keeps what it was asked.
private final class FakeCodeRelay: @unchecked Sendable {
    struct Answer { var status: Int; var reason: String?; var body = ""; var retryAfter: String? }
    private(set) var asked: [URLRequest] = []
    private let answer: @Sendable (String) throws -> Answer

    init(_ answer: @escaping @Sendable (_ address: String) throws -> Answer) { self.answer = answer }

    func send(_ request: URLRequest) async throws -> (Data, HTTPURLResponse) {
        asked.append(request)
        let body = try JSONDecoder().decode([String: String].self, from: request.httpBody ?? Data())
        let answer = try answer(body["address"] ?? "")
        let headers = ["Ordewell-Relay-Refusal": answer.reason, "Retry-After": answer.retryAfter].compactMapValues { $0 }
        return (Data(answer.body.utf8), HTTPURLResponse(url: request.url!, statusCode: answer.status, httpVersion: nil, headerFields: headers)!)
    }
}

@Suite("a typed pairing code (code.json)")
struct TypedCodeTests {
    @Test func whatIsTypedIsReadWhateverItsCaseSpacesAndDashes() {
        for v in vectors.typed { #expect(TypedCode.read(v.typed) == v.code, "\(v.name)") }
        #expect(TypedCode("k7qf 9mxt-3rdw")?.text == "K7QF9MXT3RDW")
        #expect(TypedCode("K7QF 9MXT 3RD") == nil)
        #expect(TypedCode("K7QF 9MXT 3RDW 5") == nil)
    }

    @Test func thePhoneTriesBothDaysAroundMidnightAlone() {
        for v in vectors.days { #expect(TypedCode.days(now: v.now) == v.days, "\(v.name)") }
    }

    @Test func aCodeGivesTheAddressAndOpensWhatTheComputerSealed() throws {
        for v in vectors.sealed {
            let keys = TypedCode(v.code)!.keys(day: v.day)
            #expect(Base64URL.encode(keys.address) == v.address, "\(v.name)")
            #expect(try keys.open(Base64URL.decode(v.sealed)!) == v.uri, "\(v.name)")
        }
    }

    @Test func whatTheCodeDidNotSealIsRefused() throws {
        let keys = TypedCode(vectors.refused[0].code)!.keys(day: vectors.refused[0].day)
        for v in vectors.refused {
            #expect(v.error == "decrypt")
            #expect(throws: NoiseError.self, "\(v.name)") { try keys.open(Base64URL.decode(v.sealed)!) }
        }
    }

    @Test func theRequestAndTheAnswerAreTheProtocols() throws {
        let take = try #require(vectors.requests.valid.first { $0.name == "take one" })
        #expect(try JSONDecoder().decode(Plain.self, from: TypedCode.request(address: vectors.sealed[0].address)) == take.decoded)
        for v in vectors.answers.valid {
            #expect(try TypedCode.answer(v.json).get() == Base64URL.decode(vectors.sealed[0].sealed), "\(v.name)")
        }
        for v in vectors.answers.invalid { #expect(refusal(TypedCode.answer(v.json)) == v.error, "\(v.name)") }
    }
}

@Suite("looking a typed code up at the relay")
struct TypedCodeLookupTests {
    private let code = TypedCode(vectors.sealed[0].code)!
    private let noon = Date(timeIntervalSince1970: 1_797_500_000)

    private func found(_ v: CodeVectors.Sealed) -> FakeCodeRelay {
        FakeCodeRelay { address in
            address == v.address
                ? .init(status: 200, body: #"{"type":"code.sealed","sealed":"\#(v.sealed)"}"#) : .init(status: 404, reason: "no-code")
        }
    }

    @Test func itFindsTheInviteTheQRCodeHolds() async throws {
        let relay = found(vectors.sealed[0])
        let uri = try await code.invite(from: "wss://relay.example.com/mine", now: noon, send: relay.send)
        #expect(uri == vectors.sealed[0].uri)
        let request = try #require(relay.asked.first)
        #expect(relay.asked.count == 1)
        #expect(request.url?.absoluteString == "https://relay.example.com/mine/v1/code")
        #expect(request.httpMethod == "POST")
        // The code itself never leaves the phone.
        #expect(!String(decoding: request.httpBody!, as: UTF8.self).contains(code.text))
    }

    @Test func itFindsOneMadeForTheDayAfterMidnight() async throws {
        let relay = found(vectors.sealed[2])
        let uri = try await code.invite(from: "ws://localhost:8787", now: Date(timeIntervalSince1970: 1_797_551_900), send: relay.send)
        #expect(uri == vectors.sealed[2].uri)
        #expect(relay.asked.map(\.url?.absoluteString) == ["http://localhost:8787/v1/code", "http://localhost:8787/v1/code"])
    }

    @Test(arguments: [
        (404, "no-code", TypedCodeError.unknown),
        (503, "stopped", .relayAway), (502, nil, .relayAway),
        // A relay from before typed codes, one whose zone lets only connects by, and no relay at all.
        (404, "not-found", .notOffered), (403, nil, .notOffered), (404, nil, .notOffered), (200, nil, .notOffered), (307, nil, .notOffered),
    ] as [(Int, String?, TypedCodeError)])
    func itSaysWhyThereIsNoInvite(status: Int, reason: String?, expected: TypedCodeError) async {
        let relay = FakeCodeRelay { _ in .init(status: status, reason: reason, body: "<html>") }
        await #expect(throws: expected) { try await code.invite(from: PairingInvite.officialRelay, now: noon, send: relay.send) }
    }

    /// The relay's day may be used up as well as a minute's tries, so its own word on the wait counts: at most an hour of it.
    @Test(arguments: [("60", 60.0), ("1800", 1800), ("86400", 3600), (nil, 60), ("soon", 60)] as [(String?, Double)])
    func itSaysWhenToTryAgain(asked: String?, wait: Double) async {
        let relay = FakeCodeRelay { _ in .init(status: 429, reason: "day-limit", body: "", retryAfter: asked) }
        await #expect(throws: TypedCodeError.tooManyTries(until: noon.addingTimeInterval(wait))) {
            try await code.invite(from: PairingInvite.officialRelay, now: noon, send: relay.send)
        }
    }

    @Test func itSaysThatThePhoneIsOffline() async {
        let relay = FakeCodeRelay { _ in throw URLError(.notConnectedToInternet) }
        await #expect(throws: TypedCodeError.offline) { try await code.invite(from: PairingInvite.officialRelay, now: noon, send: relay.send) }
    }

    @Test func aRelaysAddressIsTakenAsAPersonTypesIt() {
        for typed in ["relay.example.com/mine", " Relay.Example.com/mine/ ", "wss://relay.example.com/mine", "https://relay.example.com/mine"] {
            #expect(PairingInvite.relay(typed: typed) == "wss://relay.example.com/mine", "\(typed)")
        }
        #expect(PairingInvite.relay(typed: "ws://127.0.0.1:8787") == "ws://127.0.0.1:8787")
        #expect(PairingInvite.relay(typed: "") == PairingInvite.officialRelay)
        for typed in ["ws://relay.example.com", "relay example", "me@relay.example.com", "relay.example.com?x=1"] {
            #expect(PairingInvite.relay(typed: typed) == nil, "\(typed)")
        }
    }
}

@Suite("the field a code is typed into")
struct TypedCodeFieldTests {
    /// Types, pastes or deletes in `shown` at `at`, `length` characters replaced by `text`; `|` marks the caret after it.
    private func edit(_ shown: String, _ at: Int, _ length: Int, _ text: String) -> String {
        let (after, caret) = TypedCode.edited(shown, at: at, length: length, with: text)
        var marked = after
        marked.insert("|", at: marked.index(marked.startIndex, offsetBy: caret))
        return marked
    }

    @Test func itGroupsWhatIsTypedAndKeepsTheCaretWhereThePersonIs() {
        #expect(edit("", 0, 0, "k") == "K|")
        #expect(edit("K7Q", 3, 0, "f") == "K7QF|")
        #expect(edit("K7QF", 4, 0, "9") == "K7QF 9|")
        #expect(edit("K7QF 9MXT 3RD", 13, 0, "w") == "K7QF 9MXT 3RDW|")
        // In the middle: a character is put right without the caret jumping to the end.
        #expect(edit("K7QF 9MXT 3RD", 2, 1, "") == "K7|F9 MXT3 RD")
        #expect(edit("K7F9 MXT3 RD", 2, 0, "q") == "K7Q|F 9MXT 3RD")
    }

    @Test func deletingTheSpaceDeletesTheCharacterBeforeIt() {
        #expect(edit("K7QF 9", 4, 1, "") == "K7Q|9")
        #expect(edit("K7QF 9", 5, 1, "") == "K7QF|")
    }

    @Test func itTakesAPasteAndNoMoreThanACode() {
        #expect(edit("", 0, 0, " k7qf-9mxt-3rdw\n") == "K7QF 9MXT 3RDW|")
        #expect(edit("K7QF 9MXT 3RDW", 14, 0, "5") == "K7QF 9MXT 3RDW|")
        #expect(edit("K7QF 9MXT 3RDW", 0, 14, "0123") == "0123|")
    }
}
