// The phone's WebSocket to its computer's room on the relay (ADR-0088). It
// signs each connect afresh (a new time and nonce, since the room refuses a
// nonce it has seen), connects only while the app is in the foreground, keeps
// the socket alive with WebSocket pings, and reconnects after a jittered
// backoff, unless the relay says this phone was removed. Nothing is buffered
// across a reconnect: the app reloads state.
import Foundation

/// One relay WebSocket, binary frames only.
public protocol RelaySocket: AnyObject, Sendable {
    /// Returns once the relay has accepted the upgrade; throws its refusal.
    func opened() async throws
    func send(_ frame: Data) async throws
    /// The next binary message; throws once the socket is closed or fails.
    func receive() async throws -> Data
    /// A WebSocket ping; returns when the pong arrives.
    func ping() async throws
    func close(code: Int)
}

public protocol RelaySocketFactory: Sendable {
    /// Starts the upgrade for `request`; the socket reports failure through its calls.
    func open(_ request: URLRequest) -> RelaySocket
}

public enum RelayConnectionError: Error, Equatable, Sendable {
    case closed(code: Int)
    /// The relay answered the upgrade with an HTTP status instead, and may ask to be left alone for so many seconds.
    case refused(status: Int, retryAfter: Double? = nil)
    /// No answer in time.
    case timedOut
    case notConnected
}

/// Where the phone connects: a room on a relay, with the pairing id while it pairs.
public struct RelayEndpoint: Equatable, Sendable {
    public var relay: String
    public var room: String
    public var pairing: String?

    public init(relay: String, room: String, pairing: String?) {
        self.relay = relay
        self.room = room
        self.pairing = pairing
    }

    /// The upgrade request, its `Ordewell-Relay-Auth` signed for the host it dials.
    public func connectRequest(signer: RelayKey, now: Date, nonce: Data) throws -> URLRequest {
        if let problem = PairingInvite.relayURLProblem(relay) { throw WireFailure(.badRelayURL, problem) }
        var request = URLRequest(url: PairingInvite.connectURL(ofRelay: relay))
        let header = try RelayAuth.signedConnect(
            signer: signer, room: room, pairing: pairing, host: PairingInvite.host(ofRelay: relay),
            now: Int(now.timeIntervalSince1970), nonce: nonce
        )
        request.setValue(header, forHTTPHeaderField: RelayAuth.header)
        return request
    }

    public static func freshNonce() -> Data {
        Data((0..<16).map { _ in UInt8.random(in: .min ... .max) })
    }
}

/// Exponential backoff with equal jitter: half the ceiling, plus up to the other half at random.
public struct ReconnectBackoff: Sendable {
    public var base: Double
    public var cap: Double

    public init(base: Double = 1, cap: Double = 30) {
        self.base = base
        self.cap = cap
    }

    public func delay(attempt: Int, random: Double) -> Double {
        let ceiling = min(cap, base * pow(2, Double(min(attempt, 30))))
        return ceiling / 2 + ceiling / 2 * min(max(random, 0), 1)
    }

    public func delay(attempt: Int) -> Double {
        delay(attempt: attempt, random: Double.random(in: 0...1))
    }
}

/// The wait the relay asked this phone for. It outlasts a connection: the app
/// makes a new one each time it is opened, which is no reason to ask sooner.
@MainActor
public final class RelayRest {
    private var asked: (until: Date, failure: RelayFailure)?

    public init() {}

    func begin(_ seconds: Double, _ failure: RelayFailure, now: Date = Date()) {
        asked = (now.addingTimeInterval(seconds), failure)
    }

    func end() {
        asked = nil
    }

    /// What is left of it.
    func left(now: Date = Date()) -> (seconds: Double, failure: RelayFailure)? {
        guard let asked, asked.until > now else { return nil }
        // Capped, and counted from here on, for a clock that was set back.
        let seconds = min(asked.until.timeIntervalSince(now), RelayFailure.longestRest)
        var failure = asked.failure
        if case .resting = failure { failure = .resting(until: now.addingTimeInterval(seconds)) }
        begin(seconds, failure, now: now)
        return (seconds, failure)
    }
}

@MainActor
public final class RelayConnection {
    public enum State: Equatable, Sendable {
        case idle
        case connecting
        /// The relay accepted the upgrade. Says nothing of the computer.
        case connected
        /// Waiting this many seconds before the next attempt.
        case waiting(Double, RelayFailure)
        /// The computer removed this phone: no more attempts until `retry()`.
        case stopped
    }

    public enum SleepReason: Sendable {
        case reconnect
        case ping
        /// A deadline: for the upgrade, a pong or the computer's handshake.
        case deadline
    }

    public typealias Sleep = @Sendable (Double, SleepReason) async throws -> Void

    public nonisolated static let realSleep: Sleep = { seconds, _ in try await Task.sleep(for: .seconds(seconds)) }

    public private(set) var state: State = .idle {
        didSet { if state != oldValue { onState?(state) } }
    }
    public var onState: ((State) -> Void)?
    /// Every frame the relay may send a phone: DATA from the room, and presence and errors.
    public var onFrame: ((RelayFrame) -> Void)?

    /// Its `pairing` matters only until the computer has allowed this phone.
    public var endpoint: RelayEndpoint
    private let signer: RelayKey
    private let sockets: RelaySocketFactory
    private let pingInterval: Double
    private let deadline: Double
    private let backoff: ReconnectBackoff
    private let sleep: Sleep
    private let rest: RelayRest
    private var foreground = false
    private var loop: Task<Void, Never>?
    private var socket: RelaySocket?

    public init(
        endpoint: RelayEndpoint, signer: RelayKey, sockets: RelaySocketFactory = URLSessionRelaySockets(),
        pingInterval: Double = 20, deadline: Double = 15, backoff: ReconnectBackoff = ReconnectBackoff(),
        rest: RelayRest? = nil, sleep: @escaping Sleep = RelayConnection.realSleep
    ) {
        self.rest = rest ?? RelayRest()
        self.endpoint = endpoint
        self.signer = signer
        self.sockets = sockets
        self.pingInterval = pingInterval
        self.deadline = deadline
        self.backoff = backoff
        self.sleep = sleep
    }

    /// The app calls this from its scene phase: the socket exists only while active.
    public func setForeground(_ active: Bool) {
        guard active != foreground else { return }
        foreground = active
        if active {
            if state != .stopped { start() }
        } else {
            stop()
            if state != .stopped { state = .idle }
        }
    }

    /// The network under the socket changed: a socket on the old one may hang
    /// for minutes before it fails, and a wait is no longer worth finishing,
    /// but for one the relay asked for.
    public func networkChanged() {
        guard foreground, state != .stopped else { return }
        stop()
        start()
    }

    /// Tries again now, a phone the computer removed or the relay asked to wait included: a person asked.
    public func retry() {
        rest.end()
        stop()
        state = .idle
        if foreground { start() }
    }

    /// Gives up this socket, for a fresh one after the usual backoff.
    public func drop() {
        socket?.close(code: RelayClose.goingAway)
    }

    public func send(_ frame: RelayFrame) async throws {
        guard let socket, state == .connected else { throw RelayConnectionError.notConnected }
        try await socket.send(try frame.encoded())
    }

    private func start() {
        loop = Task { await run() }
    }

    private func stop() {
        loop?.cancel()
        loop = nil
        socket?.close(code: RelayClose.goingAway)
        socket = nil
    }

    private func run() async {
        var attempt = 0
        if let left = rest.left() {
            state = .waiting(left.seconds, left.failure)
            do {
                try await sleep(left.seconds, .reconnect)
            } catch {
                return
            }
        }
        while !Task.isCancelled {
            rest.end()
            state = .connecting
            let healthy = Healthy()
            var opened: RelaySocket?
            var failure = RelayFailure.unreachable
            var asked: Double?
            do {
                let request = try endpoint.connectRequest(signer: signer, now: Date(), nonce: RelayEndpoint.freshNonce())
                let socket = sockets.open(request)
                opened = socket
                self.socket = socket
                try await within(deadline, on: socket) { try await socket.opened() }
                if Task.isCancelled { return }
                state = .connected
                try await withThrowingTaskGroup(of: Void.self) { group in
                    group.addTask { try await self.receiveLoop(socket) }
                    group.addTask { try await self.pingLoop(socket, healthy) }
                    do {
                        try await group.next()
                    } catch {
                        // The other loop may wait on the socket: closing it ends that wait.
                        socket.close(code: RelayClose.goingAway)
                        throw error
                    }
                }
            } catch {
                failure = RelayFailure(error)
                asked = RelayFailure.askedWait(error)
            }
            // Only this loop's own socket. A loop cancelled by going to the
            // background can resume after a quick return to the foreground has
            // started the next loop, whose socket `self.socket` now is.
            opened?.close(code: RelayClose.goingAway)
            if Task.isCancelled { return }
            socket = nil
            attempt = await healthy.value ? 0 : attempt
            // Cancelled while it awaited: the next loop's state is not this one's to set.
            if Task.isCancelled { return }
            if failure == .removed {
                loop = nil
                state = .stopped
                return
            }
            let delay = max(backoff.delay(attempt: attempt), failure.minimumDelay, asked.map { RelayFailure.spread($0) } ?? 0)
            attempt += 1
            if case .resting = failure { failure = .resting(until: Date(timeIntervalSinceNow: delay)) }
            if asked != nil { rest.begin(delay, failure) }
            state = .waiting(delay, failure)
            do {
                try await sleep(delay, .reconnect)
            } catch {
                return
            }
        }
    }

    /// Runs `work`, closing the socket if it takes longer: that ends the wait
    /// inside `work`, which cancelling its task alone would not.
    private nonisolated func within(
        _ seconds: Double, on socket: RelaySocket, _ work: @escaping @Sendable () async throws -> Void
    ) async throws {
        try await withThrowingTaskGroup(of: Void.self) { group in
            group.addTask { try await work() }
            group.addTask { [sleep] in
                try await sleep(seconds, .deadline)
                socket.close(code: RelayClose.goingAway)
                throw RelayConnectionError.timedOut
            }
            defer { group.cancelAll() }
            try await group.next()
        }
    }

    private nonisolated func receiveLoop(_ socket: RelaySocket) async throws {
        while true {
            let bytes = try await socket.receive()
            // A frame no relay sends a phone is dropped: it says nothing the app acts on.
            if case .success(let frame) = RelayFrame.decode(bytes, from: .relay) {
                await deliver(frame, from: socket)
            }
        }
    }

    /// Only a pong counts as healthy. The relay's first frame comes with the
    /// upgrade, so a relay that accepts and drops would otherwise be asked
    /// again every second.
    private nonisolated func pingLoop(_ socket: RelaySocket, _ healthy: Healthy) async throws {
        while true {
            try await sleep(pingInterval, .ping)
            try await within(deadline, on: socket) { try await socket.ping() }
            await healthy.mark()
        }
    }

    /// A frame read just before its socket was given up is not the next one's.
    private func deliver(_ frame: RelayFrame, from source: RelaySocket) {
        guard let socket, socket === source, state == .connected else { return }
        onFrame?(frame)
    }
}

/// Whether a socket ever answered a ping, so a reconnect after a long healthy
/// connection starts the backoff again from the first step.
private actor Healthy {
    private(set) var value = false

    func mark() {
        value = true
    }
}
