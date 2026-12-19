import Foundation
import Testing
@testable import OrdewellKit

private struct Message: Decodable {
    let sender: String?
    let payload: String
    let ciphertext: String
}

private struct PublishedVector: Decodable {
    let source: String?
    let protocol_name: String
    let init_prologue: String
    let init_psks: [String]?
    let init_static: String?
    let init_ephemeral: String
    let init_remote_static: String?
    let resp_prologue: String
    let resp_psks: [String]?
    let resp_static: String?
    let resp_ephemeral: String?
    let resp_remote_static: String?
    let handshake_hash: String?
    let messages: [Message]
}

private struct Transcript: Decodable {
    let name: String
    let use: String
    let protocol_name: String
    let room: String
    let bound: String
    let prologue: String
    let psks: [String]
    let init_static: String
    let init_ephemeral: String
    let init_remote_static: String
    let resp_static: String
    let resp_ephemeral: String?
    let resp_remote_static: String?
    let handshake_hash: String
    let messages: [Message]
}

private struct Refusal: Decodable {
    let name: String
    let transcript: String
    let party: String
    let received: [String]
    let error: String
}

private struct Published: Decodable { let vectors: [PublishedVector] }
private struct Ordewell: Decodable {
    let transcripts: [Transcript]
    let refusals: [Refusal]
}

private func optionalBytes(_ text: String?) -> Data? { text.map { bytes(hex: $0) } }

@Suite("Noise vectors (protocol/vectors/noise)")
struct NoiseVectorTests {
    private let published: Published
    private let ordewell: Ordewell

    init() throws {
        published = try Fixtures.load(Published.self, "protocol/vectors/noise/published.json")
        ordewell = try Fixtures.load(Ordewell.self, "protocol/vectors/noise/ordewell.json")
    }

    /// The initiator writes the first message and the parties alternate, transport
    /// messages included, except in a one-way pattern, where the initiator writes all.
    @Test func publishedVectorsMatch() throws {
        #expect(published.vectors.count == 9)
        for v in published.vectors {
            let label = "\(v.source ?? "") \(v.protocol_name)"
            let initiator = try HandshakeState(
                protocolName: v.protocol_name, initiator: true, prologue: bytes(hex: v.init_prologue),
                staticKey: optionalBytes(v.init_static), remoteStatic: optionalBytes(v.init_remote_static),
                psks: (v.init_psks ?? []).map { bytes(hex: $0) }, ephemeral: bytes(hex: v.init_ephemeral)
            )
            let responder = try HandshakeState(
                protocolName: v.protocol_name, initiator: false, prologue: bytes(hex: v.resp_prologue),
                staticKey: optionalBytes(v.resp_static), remoteStatic: optionalBytes(v.resp_remote_static),
                psks: (v.resp_psks ?? []).map { bytes(hex: $0) }, ephemeral: optionalBytes(v.resp_ephemeral)
            )
            var initiatorKeys: HandshakeResult?
            var responderKeys: HandshakeResult?
            for (index, message) in v.messages.enumerated() {
                let payload = bytes(hex: message.payload)
                let written: Data
                let read: Data
                if let i = initiatorKeys, let r = responderKeys {
                    let fromInitiator = i.receive == nil || index % 2 == 0
                    let writer = try #require(fromInitiator ? i.send : r.send)
                    let reader = try #require(fromInitiator ? r.receive : i.receive)
                    written = try writer.encrypt(ad: Data(), plaintext: payload)
                    read = try reader.decrypt(ad: Data(), ciphertext: bytes(hex: message.ciphertext))
                } else {
                    let (writer, reader) = initiator.writing ? (initiator, responder) : (responder, initiator)
                    written = try writer.writeMessage(payload)
                    read = try reader.readMessage(bytes(hex: message.ciphertext))
                    if initiator.isComplete && responder.isComplete {
                        initiatorKeys = try initiator.finish()
                        responderKeys = try responder.finish()
                        if let expected = v.handshake_hash {
                            #expect(hex(initiatorKeys!.handshakeHash) == expected, "\(label)")
                            #expect(hex(responderKeys!.handshakeHash) == expected, "\(label)")
                        }
                    }
                }
                #expect(hex(written) == message.ciphertext, "\(label) message \(index + 1)")
                #expect(read == payload, "\(label) message \(index + 1)")
            }
            #expect(initiatorKeys != nil, "\(label) did not complete")
        }
    }

    private func handshake(_ t: Transcript, initiator: Bool) throws -> HandshakeState {
        try HandshakeState(
            protocolName: t.protocol_name, initiator: initiator, prologue: bytes(hex: t.prologue),
            staticKey: bytes(hex: initiator ? t.init_static : t.resp_static),
            remoteStatic: optionalBytes(initiator ? t.init_remote_static : t.resp_remote_static),
            psks: t.psks.map { bytes(hex: $0) },
            ephemeral: optionalBytes(initiator ? t.init_ephemeral : t.resp_ephemeral)
        )
    }

    @Test func ordewellTranscriptsMatch() throws {
        #expect(ordewell.transcripts.map(\.name) == ["pair", "connect", "push"])
        for t in ordewell.transcripts {
            let use = try #require(NoiseUse(rawValue: t.use))
            #expect(hex(try noisePrologue(use, room: bytes(hex: t.room), bound: bytes(hex: t.bound))) == t.prologue, "\(t.name)")
            let parties = ["initiator": try handshake(t, initiator: true), "responder": try handshake(t, initiator: false)]
            var keys: [String: HandshakeResult] = [:]
            for (index, message) in t.messages.enumerated() {
                let sender = try #require(message.sender)
                let receiver = sender == "initiator" ? "responder" : "initiator"
                let payload = bytes(hex: message.payload)
                let ciphertext = bytes(hex: message.ciphertext)
                let written: Data
                let read: Data
                if let sending = keys[sender], let receiving = keys[receiver] {
                    written = try TransportFrames.seal(payload, with: try #require(sending.send))
                    read = try TransportFrames.open(ciphertext, with: try #require(receiving.receive))
                } else {
                    written = try parties[sender]!.writeMessage(payload)
                    read = try parties[receiver]!.readMessage(ciphertext)
                    if parties.values.allSatisfy(\.isComplete) {
                        keys["initiator"] = try parties["initiator"]!.finish()
                        keys["responder"] = try parties["responder"]!.finish()
                        #expect(hex(keys["initiator"]!.handshakeHash) == t.handshake_hash, "\(t.name)")
                        #expect(hex(keys["responder"]!.handshakeHash) == t.handshake_hash, "\(t.name)")
                    }
                }
                #expect(hex(written) == message.ciphertext, "\(t.name) message \(index + 1)")
                #expect(read == payload, "\(t.name) message \(index + 1)")
            }
            #expect(!keys.isEmpty, "\(t.name) did not complete")
        }
    }

    /// `party` plays its part of the transcript, reading `received` in place of
    /// what it would have read: every entry but the last reads, the last is refused.
    @Test func ordewellRefusalsAreRefusedWithTheirCode() throws {
        for r in ordewell.refusals {
            let t = try #require(ordewell.transcripts.first { $0.name == r.transcript })
            let state = try handshake(t, initiator: r.party == "initiator")
            var own = t.messages.filter { $0.sender == r.party }[...]
            var result: HandshakeResult?
            var outcome = "the last entry was not refused"
            for (index, received) in r.received.enumerated() {
                do {
                    while result == nil, state.writing {
                        _ = try state.writeMessage(bytes(hex: own.popFirst()!.payload))
                        if state.isComplete { result = try state.finish() }
                    }
                    if let keys = result {
                        _ = try TransportFrames.open(bytes(hex: received), with: try #require(keys.receive))
                    } else {
                        _ = try state.readMessage(bytes(hex: received))
                        if state.isComplete { result = try state.finish() }
                    }
                } catch let error as NoiseError {
                    outcome = index == r.received.count - 1 ? error.code.rawValue : "refused before the last: \(error.code)"
                    break
                }
            }
            #expect(outcome == r.error, "\(r.name)")
        }
    }
}
