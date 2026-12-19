// The phone's WebSocket to its computer's room on the relay (ADR-0088). It
// signs each connect afresh (a new time and nonce, since the room refuses a
// nonce it has seen), connects only while the app is in the foreground, keeps
// the socket alive with WebSocket pings, and reconnects after a jittered
// backoff. Nothing is buffered across a reconnect: the app reloads state.
import Foundation

/// One relay WebSocket, binary frames only.
public protocol RelaySocket: Sendable {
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

@MainActor
public final class RelayConnection: ObservableObject {
    public enum State: Equatable, Sendable {
        case idle
        case connecting
        case connected
        /// Waiting this many seconds before the next attempt.
        case waiting(Double)
    }

    public enum SleepReason: Sendable {
        case reconnect
        case ping
    }

    public typealias Sleep = @Sendable (Double, SleepReason) async throws -> Void

    @Published public private(set) var state: State = .idle
    /// Every frame the relay may send a phone: DATA from the room, and presence and errors.
    public var onFrame: ((RelayFrame) -> Void)?

    public let endpoint: RelayEndpoint
    private let signer: RelayKey
    private let sockets: RelaySocketFactory
    private let pingInterval: Double
    private let backoff: ReconnectBackoff
    private let sleep: Sleep
    private var foreground = false
    private var loop: Task<Void, Never>?
    private var socket: RelaySocket?

    public init(
        endpoint: RelayEndpoint, signer: RelayKey, sockets: RelaySocketFactory = URLSessionRelaySockets(),
        pingInterval: Double = 20, backoff: ReconnectBackoff = ReconnectBackoff(),
        sleep: @escaping Sleep = { seconds, _ in try await Task.sleep(for: .seconds(seconds)) }
    ) {
        self.endpoint = endpoint
        self.signer = signer
        self.sockets = sockets
        self.pingInterval = pingInterval
        self.backoff = backoff
        self.sleep = sleep
    }

    /// The app calls this from its scene phase: the socket exists only while active.
    public func setForeground(_ active: Bool) {
        guard active != foreground else { return }
        foreground = active
        if active {
            loop = Task { await run() }
        } else {
            loop?.cancel()
            loop = nil
            socket?.close(code: RelayClose.goingAway)
            socket = nil
            state = .idle
        }
    }

    public func send(_ frame: RelayFrame) async throws {
        guard let socket, state == .connected else { throw RelayConnectionError.notConnected }
        try await socket.send(try frame.encoded())
    }

    private func run() async {
        var attempt = 0
        while !Task.isCancelled {
            state = .connecting
            let healthy = Healthy()
            var opened: RelaySocket?
            do {
                let nonce = Data((0..<16).map { _ in UInt8.random(in: .min ... .max) })
                let request = try endpoint.connectRequest(signer: signer, now: Date(), nonce: nonce)
                let socket = sockets.open(request)
                opened = socket
                self.socket = socket
                state = .connected
                try await withThrowingTaskGroup(of: Void.self) { group in
                    group.addTask { try await self.receiveLoop(socket, healthy) }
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
                // A dropped socket, a failed ping or a refused upgrade: retry after a backoff.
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
            let delay = backoff.delay(attempt: attempt)
            attempt += 1
            state = .waiting(delay)
            do {
                try await sleep(delay, .reconnect)
            } catch {
                return
            }
        }
    }

    private nonisolated func receiveLoop(_ socket: RelaySocket, _ healthy: Healthy) async throws {
        while true {
            let bytes = try await socket.receive()
            await healthy.mark()
            // A frame no relay sends a phone is dropped: it says nothing the app acts on.
            if case .success(let frame) = RelayFrame.decode(bytes, from: .relay) {
                await deliver(frame)
            }
        }
    }

    private nonisolated func pingLoop(_ socket: RelaySocket, _ healthy: Healthy) async throws {
        while true {
            try await sleep(pingInterval, .ping)
            try await socket.ping()
            await healthy.mark()
        }
    }

    private func deliver(_ frame: RelayFrame) {
        onFrame?(frame)
    }
}

/// Whether a socket ever answered, so a reconnect after a long healthy
/// connection starts the backoff again from the first step.
private actor Healthy {
    private(set) var value = false

    func mark() {
        value = true
    }
}

/// Relay sockets on URLSessionWebSocketTask.
public struct URLSessionRelaySockets: RelaySocketFactory {
    private let session: URLSession

    public init(session: URLSession = .shared) {
        self.session = session
    }

    public func open(_ request: URLRequest) -> RelaySocket {
        let task = session.webSocketTask(with: request)
        // A frame is at most 1 + 32 + 65535 bytes; the relay closes with 1009 past it.
        task.maximumMessageSize = RelayLimits.maxFrameBytes
        task.resume()
        return URLSessionRelaySocket(task: task)
    }
}

private struct URLSessionRelaySocket: RelaySocket, @unchecked Sendable {
    let task: URLSessionWebSocketTask

    func send(_ frame: Data) async throws {
        try await task.send(.data(frame))
    }

    func receive() async throws -> Data {
        switch try await task.receive() {
        case .data(let data):
            return data
        default:
            // Every relay message is binary (ADR-0088, "Frames").
            task.cancel(with: .unsupportedData, reason: nil)
            throw RelayConnectionError.closed(code: RelayClose.badFrame)
        }
    }

    func ping() async throws {
        try await withCheckedThrowingContinuation { (continuation: CheckedContinuation<Void, Error>) in
            task.sendPing { error in
                if let error { continuation.resume(throwing: error) } else { continuation.resume() }
            }
        }
    }

    func close(code: Int) {
        task.cancel(with: URLSessionWebSocketTask.CloseCode(rawValue: code) ?? .goingAway, reason: nil)
    }
}
