import Foundation
import Testing
@testable import OrdewellKit

private struct FrameVectors: Decodable {
    struct Decoded: Decodable {
        let kind: String
        let peer: String?
        let payload: String?
        let payloadFill: Fill?
        let message: Plain?
    }
    struct Valid: Decodable {
        let name: String
        let sender: String
        let hex: String
        let fill: Fill?
        let decoded: Decoded
    }
    struct Invalid: Decodable {
        let name: String
        let sender: String
        let hex: String
        let fill: Fill?
        let error: String
    }
    struct Frames: Decodable {
        let valid: [Valid]
        let invalid: [Invalid]
    }
    let frames: Frames
}

@Suite("relay frames (wire.json frames)")
struct WireFrameTests {
    private let vectors: FrameVectors

    init() throws {
        vectors = try Fixtures.load(FrameVectors.self, "protocol/vectors/wire.json")
    }

    private func check(_ frame: RelayFrame, against expected: FrameVectors.Decoded, _ name: String) {
        switch frame {
        case .data(let peer, let payload):
            #expect(expected.kind == "data", "\(name)")
            #expect(peer == expected.peer, "\(name)")
            #expect(payload == bytes(hex: expected.payload ?? "", fill: expected.payloadFill), "\(name)")
        case .control(let message):
            #expect(expected.kind == "control", "\(name)")
            #expect(Plain(message.jsonValue) == expected.message, "\(name)")
        }
    }

    @Test func validFramesDecodeAndRoundTrip() throws {
        for v in vectors.frames.valid {
            let input = bytes(hex: v.hex, fill: v.fill)
            let sender = try #require(RelaySender(rawValue: v.sender))
            let frame = try RelayFrame.decode(input, from: sender).get()
            check(frame, against: v.decoded, v.name)
            let again = try frame.encoded()
            check(try RelayFrame.decode(again, from: sender).get(), against: v.decoded, v.name)
            // DATA is binary with one encoding; CONTROL is JSON, whose key order is ours.
            if case .data = frame { #expect(again == input, "\(v.name)") }
        }
    }

    @Test func invalidFramesAreRefusedWithTheirCode() throws {
        for v in vectors.frames.invalid {
            let sender = try #require(RelaySender(rawValue: v.sender))
            #expect(refusal(RelayFrame.decode(bytes(hex: v.hex, fill: v.fill), from: sender)) == v.error, "\(v.name)")
        }
    }

    @Test func willNotEncodeAFrameItWouldRefuse() {
        let peer = Base64URL.encode(Data(repeating: 1, count: 32))
        #expect(throws: WireFailure.self) {
            try RelayFrame.data(peer: peer, payload: Data(count: RelayLimits.maxPayloadBytes + 1)).encoded()
        }
        #expect(throws: WireFailure.self) { try RelayFrame.data(peer: "short", payload: Data([1])).encoded() }
    }
}
