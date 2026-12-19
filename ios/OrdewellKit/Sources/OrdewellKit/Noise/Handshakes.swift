// ADR-0088's three uses of Noise, phone side: pairing (`Noise_IKpsk1`, the
// QR secret as psk), connecting (`Noise_IK`) and opening a push (`Noise_K`).
// The phone is the initiator of the first two. A port of the phone half of
// packages/core/src/remote/noise/handshakes.ts.
import Foundation

public enum NoiseUse: String, Sendable {
    case pair
    case connect
    case push

    public var protocolName: String {
        switch self {
        case .pair: return "Noise_IKpsk1_25519_AESGCM_SHA256"
        case .connect: return "Noise_IK_25519_AESGCM_SHA256"
        case .push: return "Noise_K_25519_AESGCM_SHA256"
        }
    }

    var prologueLabel: String {
        switch self {
        case .pair: return "ordewell-pair/1"
        case .connect: return "ordewell-conn/1"
        case .push: return "ordewell-push/1"
        }
    }
}

/// The label, the room key's 32 bytes, then the pairing id's 16 bytes (pair)
/// or the phone's relay key's 32 bytes (connect, push).
public func noisePrologue(_ use: NoiseUse, room: Data, bound: Data) throws -> Data {
    guard room.count == 32 else { throw NoiseError(.badKey, "the room key is \(room.count) bytes, not 32") }
    let length = use == .pair ? 16 : 32
    guard bound.count == length else { throw NoiseError(.badKey, "the bound value is \(bound.count) bytes, not \(length)") }
    return Data(use.prologueLabel.utf8) + room + bound
}

/// What the phone knows of the computer and itself when it starts a handshake.
public struct PhoneSide {
    /// The phone's X25519 static private key.
    public var phoneNoise: Data
    /// The phone's Ed25519 relay public key, raw.
    public var phoneRelay: Data
    /// The computer's relay public key, which names its room, raw.
    public var room: Data
    /// The computer's X25519 static public key, from the QR code.
    public var computerNoise: Data
    /// A fixed ephemeral private key, for vectors only.
    var ephemeral: Data?

    public init(phoneNoise: Data, phoneRelay: Data, room: Data, computerNoise: Data) {
        self.phoneNoise = phoneNoise
        self.phoneRelay = phoneRelay
        self.room = room
        self.computerNoise = computerNoise
    }
}

/// A handshake the phone has started: its first message, one DATA payload,
/// and the step that reads the computer's reply.
public final class StartedHandshake {
    public let message: Data
    private let handshake: HandshakeState

    fileprivate init(message: Data, handshake: HandshakeState) {
        self.message = message
        self.handshake = handshake
    }

    /// Reads the computer's reply, whose payload is empty, and returns the session.
    public func finish(reply: Data) throws -> NoiseSession {
        _ = try handshake.readMessage(reply)
        return NoiseSession(try handshake.finish())
    }
}

public enum PhoneHandshake {
    public static func connect(_ side: PhoneSide) throws -> StartedHandshake {
        try start(.connect, side, bound: side.phoneRelay, psks: [])
    }

    public static func pair(_ side: PhoneSide, pairing: Data, secret: Data) throws -> StartedHandshake {
        try start(.pair, side, bound: pairing, psks: [secret])
    }

    private static func start(_ use: NoiseUse, _ side: PhoneSide, bound: Data, psks: [Data]) throws -> StartedHandshake {
        guard side.phoneRelay.count == 32 else { throw NoiseError(.badKey, "the phone's relay key is not 32 bytes") }
        let handshake = try HandshakeState(
            protocolName: use.protocolName, initiator: true, prologue: try noisePrologue(use, room: side.room, bound: bound),
            staticKey: side.phoneNoise, remoteStatic: side.computerNoise, psks: psks, ephemeral: side.ephemeral
        )
        // The first message's payload is only the phone's relay key.
        return StartedHandshake(message: try handshake.writeMessage(side.phoneRelay), handshake: handshake)
    }

    /// A push notice sealed for this phone by this computer, as its padded plaintext.
    public static func openPush(_ message: Data, phoneNoise: Data, phoneRelay: Data, room: Data, computerNoise: Data) throws -> Data {
        let handshake = try HandshakeState(
            protocolName: NoiseUse.push.protocolName, initiator: false,
            prologue: try noisePrologue(.push, room: room, bound: phoneRelay), staticKey: phoneNoise, remoteStatic: computerNoise
        )
        return try handshake.readMessage(message)
    }

    /// The pairing confirmation, the phone's first transport message:
    /// `{ "v": 1, "name": <the phone's name> }` as UTF-8 JSON.
    public static func pairingConfirmation(name: String) throws -> Data {
        guard isDisplayName(name) else { throw WireFailure(.badField, "the name is not a display name") }
        return Data(JSONValue.object(["v": .number(1), "name": .string(name)]).jsonText.utf8)
    }
}
