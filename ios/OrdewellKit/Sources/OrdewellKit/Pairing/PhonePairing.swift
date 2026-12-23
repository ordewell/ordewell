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
    /// What the pairing code called it, or what the person did.
    public var name: String
    public var pairedAt: Date
    /// When the relay said the computer had removed this phone. Kept, so the
    /// app does not ask again at every launch.
    public var removedAt: Date?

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
    /// The relay sent something no relay sends a phone.
    case relay(String)
    /// The relay takes no phone under this code: it was used, or replaced by a newer one.
    case codeUsed
    /// The code names a computer this phone knows, with another key than that computer's.
    case imposter
    /// The computer is not connected to the relay.
    case computerOffline
    /// The computer did not answer: it refused the code, or lost its connection.
    case noAnswer
    /// The relay could not be reached, or refused for a reason of its own.
    case connection(RelayFailure)
}

public enum PhonePairing {
    /// Pairs with the computer that showed `invite`. Returns once the
    /// confirmation is sent; the computer lists the phone when it decrypts.
    public static func pair(
        invite: PairingInvite, name: String, identity: PhoneIdentity, phoneName: String, transport: FrameTransport,
        now: Date = Date()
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
            room: invite.room, noise: invite.noise, relay: invite.relay, name: name, pairedAt: now
        )
    }

    /// The next DATA payload from the room. The relay saying the computer is
    /// away ends the pairing, since it buffers nothing; so does a frame no
    /// relay sends a phone.
    static func nextData(from transport: FrameTransport, room: String) async throws -> Data {
        while true {
            let bytes = try await transport.receive()
            switch RelayFrame.decode(bytes, from: .relay) {
            case .success(.data(let peer, let payload)) where peer == room:
                return payload
            case .success(.control(.presence(_, false))), .success(.control(.error("computer-offline", _))):
                throw PairingError.computerOffline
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

extension PhonePairing {
    /// Pairs over one relay socket, opened under the invite's pairing id. When
    /// it returns, the relay has the confirmation, so the phone may close this
    /// socket and connect as a paired one.
    static func pair(
        invite: PairingInvite, name: String, identity: PhoneIdentity, phoneName: String, sockets: RelaySocketFactory,
        deadline: Double = 20, sleep: @escaping RelayConnection.Sleep = RelayConnection.realSleep
    ) async throws -> PairedComputer {
        let endpoint = RelayEndpoint(relay: invite.relay, room: invite.room, pairing: invite.pairing)
        let request = try endpoint.connectRequest(signer: identity.relayKey, now: Date(), nonce: RelayEndpoint.freshNonce())
        let socket = sockets.open(request)
        defer { socket.close(code: RelayClose.normal) }
        // The deadline closes the socket, which ends whatever waits on it.
        let timer = Task {
            try await sleep(deadline, .deadline)
            socket.close(code: RelayClose.goingAway)
            return true
        }
        defer { timer.cancel() }
        let progress = Progress()
        do {
            return try await withTaskCancellationHandler {
                try await socket.opened()
                await progress.reachedRelay()
                let paired = try await pair(
                    invite: invite, name: name, identity: identity, phoneName: phoneName, transport: SocketTransport(socket: socket)
                )
                // The computer may list the phone from here on, so nothing may
                // fail it now. The pong only says the relay read what came before.
                try? await socket.ping()
                return paired
            } onCancel: {
                socket.close(code: RelayClose.goingAway)
            }
        } catch let error as RelayConnectionError {
            if Task.isCancelled { throw CancellationError() }
            throw await explain(error, reachedRelay: progress.relay)
        } catch is NoiseError {
            throw PairingError.noAnswer
        } catch let error as PairingError {
            throw error
        } catch let error as WireFailure {
            throw PairingError.invite(error)
        } catch {
            if Task.isCancelled { throw CancellationError() }
            throw PairingError.connection(.unreachable)
        }
    }

    private static func explain(_ error: RelayConnectionError, reachedRelay: Bool) -> PairingError {
        if error == .closed(code: RelayClose.pairingEnded) { return .codeUsed }
        let failure = RelayFailure(error)
        if failure == .removed { return .codeUsed }
        return failure == .unreachable && reachedRelay ? .noAnswer : .connection(failure)
    }

    private actor Progress {
        private(set) var relay = false

        func reachedRelay() { relay = true }
    }

    private struct SocketTransport: FrameTransport {
        let socket: RelaySocket

        func send(_ frame: Data) async throws { try await socket.send(frame) }
        func receive() async throws -> Data { try await socket.receive() }
    }

    /// `text` as a name the protocol takes: one line, at most 64 UTF-8 bytes,
    /// with no control or direction characters; nil when nothing is left.
    public static func displayName(_ text: String) -> String? {
        var name = ""
        for character in text.trimmingCharacters(in: .whitespacesAndNewlines) where isDisplayName(String(character)) {
            if name.utf8.count + String(character).utf8.count > RelayLimits.maxNameBytes { break }
            name.append(character)
        }
        return name.isEmpty ? nil : name
    }
}
