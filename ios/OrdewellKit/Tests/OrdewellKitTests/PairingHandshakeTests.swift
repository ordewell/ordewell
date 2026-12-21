import Foundation
import Testing
@testable import OrdewellKit

/// An in-process computer that answers a pairing as ADR-0088 has the daemon do:
/// it reads the IKpsk1 first message under its pending pairing, checks the
/// payload is the relay key the relay named, replies, and lists the phone only
/// once the confirmation, the phone's first transport message, decrypts.
private actor FakeComputer: FrameTransport {
    let roomKey: Data
    let noisePrivate: Data
    let pairing: Data
    let secret: Data
    private var handshake: HandshakeState?
    private var session: NoiseSession?
    private var outbox: [Data] = []
    private(set) var listedName: String?
    private(set) var listedNoise: Data?
    private(set) var refusal: String?

    init(roomKey: Data, noisePrivate: Data, pairing: Data, secret: Data) {
        self.roomKey = roomKey
        self.noisePrivate = noisePrivate
        self.pairing = pairing
        self.secret = secret
    }

    func send(_ bytes: Data) async throws {
        guard case .data(let peer, let payload) = try RelayFrame.decode(bytes, from: .phone).get() else {
            throw NoiseError(.state, "a phone sends DATA only")
        }
        // The relay rewrites the peer to the sender's relay key; a fake relay key stands in here.
        #expect(peer == Base64URL.encode(roomKey))
        do {
            if let session {
                guard let message = try session.receive(payload),
                      case .object(let members) = try JSONReader.parse(String(decoding: message, as: UTF8.self)).get(),
                      members["v"] == .number(1), let name = members["name"]?.string else {
                    throw NoiseError(.badFrame, "not a confirmation")
                }
                listedName = name
                listedNoise = session.remoteStatic
                return
            }
            let state = try HandshakeState(
                protocolName: NoiseUse.pair.protocolName, initiator: false,
                prologue: try noisePrologue(.pair, room: roomKey, bound: pairing), staticKey: noisePrivate, psks: [secret]
            )
            let phoneRelay = try state.readMessage(payload)
            let reply = try state.writeMessage(Data())
            session = NoiseSession(try state.finish())
            handshake = state
            outbox.append(try RelayFrame.data(peer: Base64URL.encode(roomKey), payload: reply).encoded())
            #expect(phoneRelay.count == 32)
        } catch let error as NoiseError {
            refusal = error.code.rawValue
            throw RelayConnectionError.closed(code: RelayClose.normal)
        }
    }

    func receive() async throws -> Data {
        guard !outbox.isEmpty else { throw RelayConnectionError.closed(code: RelayClose.normal) }
        return outbox.removeFirst()
    }
}

@Suite("pairing, phone side, against an in-process computer")
struct PairingHandshakeTests {
    private let keys: WireKeys

    init() throws {
        struct File: Decodable { let keys: WireKeys }
        keys = try Fixtures.load(File.self, "protocol/vectors/wire.json").keys
    }

    private func invite(secret: Data) -> PairingInvite {
        PairingInvite(
            relay: PairingInvite.officialRelay, room: keys.computerRelay.public, noise: keys.computerNoise.public,
            pairing: Base64URL.encode(Data(0x10..<0x20)), secret: Base64URL.encode(secret), expires: 1_797_500_300
        )
    }

    private func computer(secret: Data) -> FakeComputer {
        FakeComputer(
            roomKey: Base64URL.decode(keys.computerRelay.public)!, noisePrivate: Base64URL.decode(keys.computerNoise.private)!,
            pairing: Data(0x10..<0x20), secret: secret
        )
    }

    @Test func thePhonePairsAndTheComputerListsItAfterTheConfirmation() async throws {
        let secret = Data(0x30..<0x50)
        let identity = PhoneIdentity.generate()
        let fake = computer(secret: secret)
        let paired = try await PhonePairing.pair(
            invite: invite(secret: secret), identity: identity, phoneName: "Alex’s iPhone", transport: fake,
            now: Date(timeIntervalSince1970: 1_797_500_000)
        )
        #expect(await fake.listedName == "Alex’s iPhone")
        #expect(await fake.listedNoise == identity.noisePublicKey)
        #expect(paired.room == keys.computerRelay.public)
        #expect(paired.noise == keys.computerNoise.public)
        #expect(paired.relay == PairingInvite.officialRelay)
    }

    @Test func aWrongSecretFailsTheComputersAEADCheckAndThePhoneDoesNotPair() async throws {
        let fake = computer(secret: Data(0x30..<0x50))
        await #expect(throws: (any Error).self) {
            _ = try await PhonePairing.pair(
                invite: invite(secret: Data(repeating: 7, count: 32)), identity: PhoneIdentity.generate(),
                phoneName: "Alex’s iPhone", transport: fake, now: Date(timeIntervalSince1970: 1_797_500_000)
            )
        }
        #expect(await fake.refusal == "decrypt")
        #expect(await fake.listedName == nil)
    }
}
