// One paired computer's live link: the relay connection, and over it the
// Noise session with the computer itself. The relay accepting the phone says
// nothing of the computer, so the link is `connected` only once the computer
// has answered a handshake, which only that computer can.
import Foundation

@MainActor
public final class ComputerLink {
    public enum State: Equatable, Sendable {
        /// Not trying: the app is in the background or locked.
        case idle
        case connecting
        /// The computer answered, end to end.
        case connected
        /// The relay is there and the computer is not. Connects by itself when it comes back.
        case computerOffline
        /// The relay says the computer is there, but it does not answer. Tries again by itself.
        case notAnswering
        /// The relay is out of reach. Tries again by itself.
        case retrying(RelayFailure)
        /// The computer removed this phone. Tries no more.
        case removed
    }

    public private(set) var state: State = .idle {
        didSet { if state != oldValue { onState?(state) } }
    }
    public var onState: ((State) -> Void)?
    /// Each whole message the computer sends inside the session.
    public var onMessage: ((Data) -> Void)?

    private let room: String
    private let side: PhoneSide
    private let connection: RelayConnection
    private let answerDeadline: Double
    private let sleep: RelayConnection.Sleep
    private var pending: StartedHandshake?
    private var session: NoiseSession?
    private var answerTimer: Task<Void, Never>?
    private var sending: Task<Void, Error>?
    /// Counts sessions, so a frame sealed in one is never sent in the next.
    private var sessions = 0
    /// Whether this link gave up the socket itself, so the relay is not at fault.
    private var droppedByUs = false
    /// Whether an attempt failed since the relay was last reached.
    private var missed = false

    /// `pairing` is the invite's id right after pairing, so the relay lets the
    /// phone in even if the computer has not allowed it yet.
    public init(
        computer: PairedComputer, identity: PhoneIdentity, pairing: String? = nil,
        sockets: RelaySocketFactory = URLSessionRelaySockets(), answerDeadline: Double = 10,
        backoff: ReconnectBackoff = ReconnectBackoff(), rest: RelayRest? = nil,
        sleep: @escaping RelayConnection.Sleep = RelayConnection.realSleep
    ) throws {
        guard let roomKey = Base64URL.decode(computer.room), let noise = Base64URL.decode(computer.noise) else {
            throw WireFailure(.badKey, "the computer's keys do not decode")
        }
        room = computer.room
        side = PhoneSide(
            phoneNoise: identity.noisePrivateKey, phoneRelay: identity.relayKey.publicKeyBytes, room: roomKey, computerNoise: noise
        )
        connection = RelayConnection(
            endpoint: RelayEndpoint(relay: computer.relay, room: computer.room, pairing: pairing), signer: identity.relayKey,
            sockets: sockets, backoff: backoff, rest: rest, sleep: sleep
        )
        self.answerDeadline = answerDeadline
        self.sleep = sleep
        connection.onState = { [weak self] in self?.relayChanged($0) }
        connection.onFrame = { [weak self] in self?.received($0) }
    }

    public func setForeground(_ active: Bool) {
        connection.setForeground(active)
    }

    public func networkChanged() {
        connection.networkChanged()
    }

    /// Tries again now, a phone the computer removed included.
    public func retry() {
        connection.retry()
    }

    /// Sends one whole message inside the session, after any already on its way:
    /// the nonce is implicit, so frames must leave in the order they were sealed.
    public func send(_ message: Data) async throws {
        guard let session else { throw RelayConnectionError.notConnected }
        try await enqueue(try session.send(message)).value
    }

    /// Gives up this session, for a fresh one on a new socket after the usual backoff.
    public func restart() {
        drop()
    }

    /// Takes its place behind what is on its way as it is called, not when a task gets to run.
    @discardableResult
    private func enqueue(_ payloads: [Data]) -> Task<Void, Error> {
        let before = sending
        let current = sessions
        let next = Task {
            _ = await before?.result
            for payload in payloads {
                guard current == sessions else { throw RelayConnectionError.notConnected }
                try await connection.send(.data(peer: room, payload: payload))
            }
        }
        sending = next
        return next
    }

    private func relayChanged(_ relay: RelayConnection.State) {
        if relay != .connected { forgetSession() }
        switch relay {
        case .idle: state = .idle
        case .connected:
            droppedByUs = false
            missed = false
        case .connecting:
            // An attempt after a failure is not news until it ends otherwise.
            if case .retrying = state { return }
            if state != .notAnswering { state = .connecting }
        case .waiting(_, let failure):
            // A network that changed ends its sockets: whether there is no way to the relay, the next attempt says.
            if !droppedByUs, !missed, failure == .unreachable, state == .connected || state == .connecting {
                state = .connecting
                missed = true
            } else if !droppedByUs {
                state = .retrying(failure)
            } else if state != .notAnswering {
                state = .connecting
            }
            droppedByUs = false
        case .stopped: state = .removed
        }
    }

    private func received(_ frame: RelayFrame) {
        switch frame {
        case .control(.presence(room, true)):
            // The computer's own connection is new while a session is open: what
            // it knows of that session is unsure, and a new socket starts clean.
            if session != nil || pending != nil {
                drop()
            } else {
                shakeHands()
            }
        case .control(.presence(room, false)), .control(.error("computer-offline", _)):
            forgetSession()
            state = .computerOffline
        case .data(room, let payload):
            read(payload)
        default:
            break
        }
    }

    private func shakeHands() {
        guard let started = try? PhoneHandshake.connect(side) else { return }
        pending = started
        if state != .notAnswering { state = .connecting }
        answerTimer = Task { [weak self, sleep, answerDeadline] in
            guard (try? await sleep(answerDeadline, .deadline)) != nil, !Task.isCancelled else { return }
            self?.gaveNoAnswer()
        }
        enqueue([started.message])
    }

    private func gaveNoAnswer() {
        guard pending != nil else { return }
        state = .notAnswering
        drop()
    }

    private func read(_ payload: Data) {
        do {
            if let session {
                if let message = try session.receive(payload) { onMessage?(message) }
            } else if let started = pending {
                let session = try started.finish(reply: payload)
                forgetSession()
                self.session = session
                // The computer acts on nothing, and counts this phone as away,
                // until a transport frame decrypts (ADR-0088). A REKEY is one,
                // with nothing in it for whatever the session carries next.
                let hello = try session.rekey()
                connection.endpoint.pairing = nil
                // Ahead of the state: whoever hears "connected" may send at once.
                enqueue([hello])
                state = .connected
            }
        } catch {
            // The first frame that fails ends the session: shake hands again on a new socket.
            drop()
        }
    }

    private func drop() {
        droppedByUs = true
        connection.drop()
    }

    private func forgetSession() {
        sessions += 1
        answerTimer?.cancel()
        answerTimer = nil
        pending = nil
        session?.close()
        session = nil
    }
}
