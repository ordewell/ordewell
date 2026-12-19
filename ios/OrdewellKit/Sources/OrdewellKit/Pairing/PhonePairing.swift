// The phone's side of pairing (ADR-0088, "Pairing", steps 2 and 4): the
// IKpsk1 first message to the room under the pending pairing, the computer's
// reply, then the confirmation as the first transport message. It runs over
// any FrameTransport: the relay socket in the app, a fake computer in tests.
import Foundation

/// The phone's two key pairs (ADR-0088, "Keys"): the X25519 Noise static key,
/// its end-to-end identity, and the Ed25519 relay key, its routing identity.
/// The phone has one of each for all the computers it pairs with.
public struct PhoneIdentity: Sendable {
    /// The X25519 private scalar. A push is sealed to its public key, so the
    /// Notification Service Extension needs it too (PhoneKeyStore).
    public let noisePrivateKey: Data
    public let relayKey: RelayKey

    public init(noisePrivateKey: Data, relayKey: RelayKey) throws {
        try NoiseCrypto.checkKey(noisePrivateKey, "the Noise private key")
        self.noisePrivateKey = noisePrivateKey
        self.relayKey = relayKey
    }

    public static func generate() -> PhoneIdentity {
        // swiftlint:disable:next force_try
        try! PhoneIdentity(noisePrivateKey: NoiseCrypto.generatePrivateKey(), relayKey: .generate())
    }

    public var noisePublicKey: Data {
        // swiftlint:disable:next force_try
        try! NoiseCrypto.publicKey(of: noisePrivateKey)
    }
}

/// A computer the phone has paired with: what it needs to connect again.
public struct PairedComputer: Codable, Equatable, Identifiable, Sendable {
    /// The computer's relay key, which names its room.
    public var room: String
    /// The computer's Noise static public key.
    public var noise: String
    /// The relay's canonical base URL.
    public var relay: String
    /// A name the person can change; the protocol carries none for a computer.
    public var name: String
    public var pairedAt: Date

    public var id: String { room }

    public init(room: String, noise: String, relay: String, name: String, pairedAt: Date) {
        self.room = room
        self.noise = noise
        self.relay = relay
        self.name = name
        self.pairedAt = pairedAt
    }
}

/// Binary frames in and out of one relay socket.
public protocol FrameTransport: Sendable {
    func send(_ frame: Data) async throws
    /// The next binary frame; throws once the socket is closed.
    func receive() async throws -> Data
}

public enum PairingError: Error, Equatable, Sendable {
    /// The invite expired, or another of its checks failed, before it was used.
    case invite(WireFailure)
    /// The relay closed the socket, or sent something no relay sends a phone.
    case relay(String)
}

public enum PhonePairing {
    /// Pairs with the computer that showed `invite`. Returns once the
    /// confirmation is sent; the computer lists the phone when it decrypts.
    public static func pair(
        invite: PairingInvite, identity: PhoneIdentity, phoneName: String, transport: FrameTransport, now: Date = Date()
    ) async throws -> PairedComputer {
        let seconds = Int(now.timeIntervalSince1970)
        if case .failure(let failure) = PairingInvite.decode(try invite.encoded(), now: seconds) {
            throw PairingError.invite(failure)
        }
        guard let room = Base64URL.decode(invite.room), let computerNoise = Base64URL.decode(invite.noise),
              let pairing = Base64URL.decode(invite.pairing), let secret = Base64URL.decode(invite.secret) else {
            throw PairingError.invite(WireFailure(.badKey, "the invite's keys do not decode"))
        }
        let confirmation = try PhoneHandshake.pairingConfirmation(name: phoneName)
        let side = PhoneSide(
            phoneNoise: identity.noisePrivateKey, phoneRelay: identity.relayKey.publicKeyBytes, room: room, computerNoise: computerNoise
        )
        let started = try PhoneHandshake.pair(side, pairing: pairing, secret: secret)
        try await transport.send(try RelayFrame.data(peer: invite.room, payload: started.message).encoded())

        let reply = try await nextData(from: transport, room: invite.room)
        let session = try started.finish(reply: reply)
        for frame in try session.send(confirmation) {
            try await transport.send(try RelayFrame.data(peer: invite.room, payload: frame).encoded())
        }
        return PairedComputer(
            room: invite.room, noise: invite.noise, relay: invite.relay, name: "Computer", pairedAt: now
        )
    }

    /// The next DATA payload from the room. Presence and errors from the
    /// relay are skipped; a frame no relay sends a phone ends the pairing.
    static func nextData(from transport: FrameTransport, room: String) async throws -> Data {
        while true {
            let bytes = try await transport.receive()
            switch RelayFrame.decode(bytes, from: .relay) {
            case .success(.data(let peer, let payload)) where peer == room:
                return payload
            case .success(.control(.presence)), .success(.control(.error)):
                continue
            case .success:
                throw PairingError.relay("a frame for another peer")
            case .failure(let failure):
                throw PairingError.relay(failure.description)
            }
        }
    }
}
