import Foundation
import Testing
@testable import OrdewellKit

private struct MessageVector: Decodable {
    let name: String
    let sender: String
    let hex: String?
    let text: String?
    let fill: Fill?
    let decoded: Plain?
    let error: String?

    var input: Data { bytes(hex: hex ?? "") + Data((text ?? "").utf8) + bytes(hex: "", fill: fill) }
}

private struct ChannelVectors: Decodable {
    struct Messages: Decodable {
        let valid: [MessageVector]
        let invalid: [MessageVector]
    }
    struct Conversation: Decodable {
        let name: String
        let party: String
        let contract: Int
        let since: Int
        let steps: [Plain]
    }
    let version: Int
    let messages: Messages
    let conversations: [Conversation]
}

// The vectors' values, read with no help from the codec.
private extension Plain {
    subscript(key: String) -> Plain? {
        if case .object(let members) = self { return members[key] }
        return nil
    }
    var string: String? { if case .string(let value) = self { return value } else { return nil } }
    var int: Int? { if case .number(let value) = self { return Int(value) } else { return nil } }
    var items: [Plain]? { if case .array(let items) = self { return items } else { return nil } }

    func id() throws -> UInt32 { UInt32(try #require(self["id"]?.int)) }
    func text(_ key: String) throws -> String { try #require(self[key]?.string) }
    func number(_ key: String) throws -> Int { try #require(self[key]?.int) }

    /// Bytes written as `hex`, then `text`, then `fill`; none at all when the field is absent.
    func data(_ key: String) throws -> Data { try self[key]?.bytes() ?? Data() }

    func bytes() throws -> Data {
        var out = OrdewellKitTests.bytes(hex: self["hex"]?.string ?? "") + Data((self["text"]?.string ?? "").utf8)
        if let fill = self["fill"] {
            out += Data(repeating: try #require(UInt8(fill.text("byte"), radix: 16)), count: try fill.number("count"))
        }
        return out
    }

    func close() throws -> ChannelClose {
        ChannelClose(code: try text("code"), detail: self["detail"]?.string, socket: self["socket"]?.int)
    }

    func message() throws -> ChannelMessage {
        switch try text("kind") {
        case "hello":
            return .hello(versions: try #require(self["versions"]?.items).compactMap(\.int), contract: try number("contract"), since: try number("since"))
        case "welcome": return .welcome(version: try number("version"), contract: try number("contract"), since: try number("since"))
        case "call":
            return .call(id: try id(), method: try #require(ChannelMethod(rawValue: text("method"))), path: try text("path"), body: self["body"]?.int)
        case "stream": return .stream(id: try id(), path: try text("path"))
        case "answer": return .answer(id: try id(), status: try number("status"))
        case "more": return .more(id: try id(), data: try data("data"))
        case "end": return .end(id: try id(), data: try data("data"))
        case "credit": return .credit(id: try id(), bytes: try number("bytes"))
        case "close": return .close(id: try id(), try close())
        case "ping": return .ping
        case "pong": return .pong
        default: throw UnknownVector(what: description)
        }
    }

    func event() throws -> ChannelEvent {
        switch try text("type") {
        case "open": return .open(contract: try number("contract"), since: try number("since"))
        case "call":
            return .call(id: try id(), method: try #require(ChannelMethod(rawValue: text("method"))), path: try text("path"), body: try data("body"))
        case "stream": return .stream(id: try id(), path: try text("path"))
        case "answer": return .answer(id: try id(), status: try number("status"), body: try data("body"))
        case "frame": return .frame(id: try id(), data: try data("data"))
        case "close": return .close(id: try id(), try close())
        case "pong": return .pong
        case "end":
            return .end(ChannelEnd(
                by: try #require(.init(rawValue: text("by"))), code: try text("code"), detail: self["detail"]?.string,
                outdated: self["outdated"]?.string.flatMap(ChannelEnd.Side.init(rawValue:))
            ))
        default: throw UnknownVector(what: description)
        }
    }
}

private struct UnknownVector: Error {
    let what: String
}

@Suite("the phone channel (channel.json)")
struct ChannelVectorTests {
    private let vectors: ChannelVectors

    init() throws {
        vectors = try Fixtures.load(ChannelVectors.self, "protocol/vectors/channel.json")
    }

    @Test func areVersion1() {
        #expect(vectors.version == 1)
        #expect(!vectors.messages.valid.isEmpty && !vectors.messages.invalid.isEmpty && !vectors.conversations.isEmpty)
    }

    @Test func validMessagesDecodeAndRoundTrip() throws {
        for v in vectors.messages.valid {
            let sender = try #require(ChannelSender(rawValue: v.sender))
            let expected = try #require(v.decoded).message()
            #expect(ChannelMessage.decode(v.input, from: sender) == .success(expected), "\(v.name)")
            let again = try expected.encoded()
            #expect(ChannelMessage.decode(again, from: sender) == .success(expected), "\(v.name)")
            // A message with no JSON has one encoding.
            if v.text == nil { #expect(again == v.input, "\(v.name)") }
        }
    }

    @Test func invalidMessagesAreRefusedWithTheirCode() throws {
        for v in vectors.messages.invalid {
            let sender = try #require(ChannelSender(rawValue: v.sender))
            #expect(refusal(ChannelMessage.decode(v.input, from: sender)) == v.error, "\(v.name)")
        }
    }

    @Test func aMessageFitsOneNoiseFrame() {
        #expect(ChannelLimits.maxMessageBytes == NoiseSession.maxFrameBody)
    }

    @Test func decodesASliceAsItDoesItsCopy() throws {
        let whole = Data([0xff, 0xff]) + (try ChannelMessage.credit(id: 9, bytes: 77).encoded())
        #expect(ChannelMessage.decode(whole.dropFirst(2), from: .phone) == .success(.credit(id: 9, bytes: 77)))
    }

    @Test func willNotEncodeAMessageItWouldRefuse() {
        #expect(throws: WireFailure.self) { try ChannelMessage.call(id: 1, method: .get, path: "/api/../x", body: nil).encoded() }
        #expect(throws: WireFailure.self) { try ChannelMessage.end(id: 1, data: Data(count: ChannelLimits.maxPieceBytes + 1)).encoded() }
        #expect(throws: WireFailure.self) { try ChannelMessage.credit(id: 1, bytes: 1 << 32).encoded() }
        #expect(throws: WireFailure.self) { try ChannelMessage.stream(id: 0, path: "/ws/session/s").encoded() }
    }

    @Test func takesAPathUpToItsLimit() {
        let path = { (length: Int) in "/api/" + String(repeating: "a", count: length - 5) }
        #expect(ChannelMessage.isPath(path(16384), under: "/api/"))
        #expect(!ChannelMessage.isPath(path(16385), under: "/api/"))
    }

    @Test func conversationsGoAsWritten() throws {
        for v in vectors.conversations {
            let party = try #require(ChannelSender(rawValue: v.party))
            let channel = PhoneChannel(party: party, contract: v.contract, since: v.since)
            for (index, step) in v.steps.enumerated() {
                try play(step, on: channel, party, "\(v.name), step \(index + 1)")
            }
        }
    }

    private func play(_ step: Plain, on channel: PhoneChannel, _ party: ChannelSender, _ name: String) throws {
        if let count = step["opens"]?.int {
            for id in 1...UInt32(count) {
                if party == .phone {
                    #expect(try channel.stream("/ws/session/s") == id, "\(name)")
                } else {
                    #expect(channel.receive(try ChannelMessage.stream(id: id, path: "/ws/session/s").encoded()).count == 1, "\(name)")
                }
            }
        } else if let received = step["receive"] {
            let input = received["kind"] == nil ? try received.bytes() : try received.message().encoded()
            let expected = try #require(step["events"]?.items).map { try $0.event() }
            #expect(channel.receive(input) == expected, "\(name)")
        } else if let sends = step["sends"]?.items {
            var sent: [ChannelMessage] = []
            while let next = channel.take() { sent.append(try ChannelMessage.decode(next, from: party).get()) }
            let expected = try sends.map { try $0.message() }
            #expect(sent == expected, "\(name)")
        } else {
            try act(step, on: channel, name)
        }
    }

    private func act(_ step: Plain, on channel: PhoneChannel, _ name: String) throws {
        let action = try step.text("do")
        switch action {
        case "call", "stream":
            let open = {
                action == "stream" ? try channel.stream(try step.text("path"))
                    : try channel.call(try #require(ChannelMethod(rawValue: step.text("method"))), try step.text("path"), body: try step.data("body"))
            }
            if let refused = step["refused"]?.string {
                #expect(throws: try #require(ChannelRefusal(rawValue: refused)), "\(name)") { try open() }
            } else {
                #expect(try open() == step.id(), "\(name)")
            }
        case "answer": channel.answer(try step.id(), status: try step.number("status"), body: try step.data("body"))
        case "frame":
            let queued = step["queued"] != .bool(false)
            #expect(channel.frame(try step.id(), try step.data("data")) == queued, "\(name)")
        case "close": channel.close(try step.id(), try step.close())
        case "ping": channel.ping()
        case "end": channel.end(try step.text("code"))
        default: throw UnknownVector(what: step.description)
        }
    }

    // MARK: - What the vectors are too small for

    @Test func leavesAnExchangeWhoseAnswerPassesTheLargestAndKeepsTheChannel() throws {
        let phone = PhoneChannel(contract: 11, since: 11)
        #expect(phone.receive(try ChannelMessage.welcome(version: 1, contract: 11, since: 11).encoded()) == [.open(contract: 11, since: 11)])
        let id = try phone.call(.get, "/api/files/content")
        #expect(phone.receive(try ChannelMessage.answer(id: id, status: 200).encoded()) == [])
        let piece = try ChannelMessage.more(id: id, data: Data(count: ChannelLimits.maxPieceBytes)).encoded()
        var events: [ChannelEvent] = []
        for _ in 0...ChannelLimits.maxAnswerBytes / ChannelLimits.maxPieceBytes {
            events = phone.receive(piece)
            while phone.take() != nil {}
        }
        #expect(events == [.close(id: id, ChannelClose(code: "too-large"))])
        #expect(!phone.ended)
        #expect(try phone.stream("/ws/session/s") == id + 1)
    }

    @Test func cutsADetailBetweenCharacters() throws {
        let phone = PhoneChannel(contract: 11, since: 11)
        _ = phone.receive(try ChannelMessage.welcome(version: 1, contract: 11, since: 11).encoded())
        let id = try phone.stream("/ws/session/s")
        while phone.take() != nil {}
        phone.close(id, ChannelClose(code: "cancelled", detail: "x" + String(repeating: "\u{e9}", count: 400)))
        let sent = try ChannelMessage.decode(try #require(phone.take()), from: .phone).get()
        #expect(sent == .close(id: id, ChannelClose(code: "cancelled", detail: "x" + String(repeating: "\u{e9}", count: 255))))
    }

    @Test func aCloseNoReaderWouldTakeIsStillACloseAndNeverACrash() throws {
        let phone = PhoneChannel(contract: 11, since: 11)
        _ = phone.receive(try ChannelMessage.welcome(version: 1, contract: 11, since: 11).encoded())
        let id = try phone.stream("/ws/session/s")
        while phone.take() != nil {}
        phone.close(id, ChannelClose(code: "Not A Code", socket: 7))
        #expect(try ChannelMessage.decode(try #require(phone.take()), from: .phone).get() == .close(id: id, ChannelClose(code: "failed")))
    }
}
