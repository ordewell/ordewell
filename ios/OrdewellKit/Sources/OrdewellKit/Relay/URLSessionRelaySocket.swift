// Relay sockets on URLSessionWebSocketTask. The task alone says little: it
// takes a send before the upgrade is answered and reports a refusal as "bad
// server response". Its delegate and its HTTP response say the rest.
import Foundation

public struct URLSessionRelaySockets: RelaySocketFactory {
    private let session: URLSession

    public init(session: URLSession = URLSession(configuration: .ephemeral)) {
        self.session = session
    }

    public func open(_ request: URLRequest) -> RelaySocket {
        let task = session.webSocketTask(with: request)
        // Of what arrives, so of a compressed frame's compressed length, and
        // deflate makes ciphertext longer. Past this the task fails, and the
        // connection with it. The frame itself is held to its own limit as it is read.
        task.maximumMessageSize = RelayLimits.maxCompressedFrameBytes
        let socket = URLSessionRelaySocket(task: task)
        task.delegate = socket
        task.resume()
        return socket
    }
}

/// A result set once and awaited by one caller. Unlike a bare continuation it
/// cannot be resumed twice, nor left waiting when the socket has already ended.
private final class OneShot: @unchecked Sendable {
    private let lock = NSLock()
    private var result: Result<Void, Error>?
    private var waiter: CheckedContinuation<Void, Error>?

    func resolve(_ value: Result<Void, Error>) {
        let waiting = lock.withLock { () -> CheckedContinuation<Void, Error>? in
            guard result == nil else { return nil }
            result = value
            defer { waiter = nil }
            return waiter
        }
        waiting?.resume(with: value)
    }

    func value() async throws {
        try await withCheckedThrowingContinuation { continuation in
            let ready = lock.withLock { () -> Result<Void, Error>? in
                if result == nil { waiter = continuation }
                return result
            }
            if let ready { continuation.resume(with: ready) }
        }
    }
}

private final class URLSessionRelaySocket: NSObject, RelaySocket, URLSessionWebSocketDelegate, @unchecked Sendable {
    private let task: URLSessionWebSocketTask
    private let upgrade = OneShot()
    private let lock = NSLock()
    private var pings: [OneShot] = []
    private var ended: Error?

    init(task: URLSessionWebSocketTask) {
        self.task = task
    }

    func opened() async throws {
        try await upgrade.value()
    }

    func send(_ frame: Data) async throws {
        do {
            try await task.send(.data(frame))
        } catch {
            throw reason(for: error)
        }
    }

    func receive() async throws -> Data {
        let message: URLSessionWebSocketTask.Message
        do {
            message = try await task.receive()
        } catch {
            throw reason(for: error)
        }
        guard case .data(let data) = message else {
            // Every relay message is binary (ADR-0088, "Frames").
            close(code: RelayClose.badFrame)
            throw RelayConnectionError.closed(code: RelayClose.badFrame)
        }
        return data
    }

    func ping() async throws {
        let pong = OneShot()
        let already = lock.withLock { () -> Error? in
            if ended == nil { pings.append(pong) }
            return ended
        }
        if let already { throw already }
        // The task may drop the handler when it is cancelled: finish() answers then.
        task.sendPing { error in
            pong.resolve(error.map { .failure($0) } ?? .success(()))
        }
        defer { lock.withLock { pings.removeAll { $0 === pong } } }
        try await pong.value()
    }

    func close(code: Int) {
        task.cancel(with: URLSessionWebSocketTask.CloseCode(rawValue: code) ?? .goingAway, reason: nil)
        finish(RelayConnectionError.closed(code: code))
    }

    func urlSession(_ session: URLSession, webSocketTask: URLSessionWebSocketTask, didOpenWithProtocol protocol: String?) {
        upgrade.resolve(.success(()))
    }

    func urlSession(
        _ session: URLSession, webSocketTask: URLSessionWebSocketTask, didCloseWith closeCode: URLSessionWebSocketTask.CloseCode,
        reason: Data?
    ) {
        finish(RelayConnectionError.closed(code: closeCode.rawValue))
    }

    func urlSession(_ session: URLSession, task: URLSessionTask, didCompleteWithError error: Error?) {
        finish(reason(for: error ?? RelayConnectionError.closed(code: RelayClose.goingAway)))
    }

    private func finish(_ error: Error) {
        let waiting = lock.withLock { () -> [OneShot] in
            if ended == nil { ended = error }
            defer { pings = [] }
            return pings
        }
        upgrade.resolve(.failure(error))
        for ping in waiting { ping.resolve(.failure(error)) }
    }

    /// The relay's own word for a failure: the HTTP status it refused the
    /// upgrade with, or the code it closed the socket with.
    private func reason(for error: Error) -> Error {
        if let response = task.response as? HTTPURLResponse, response.statusCode != 101 {
            // Whole seconds, as the relay gives them. A date is none.
            let asked = response.value(forHTTPHeaderField: "Retry-After").flatMap { UInt64($0) }
            return RelayConnectionError.refused(status: response.statusCode, retryAfter: asked.map { Double($0) })
        }
        if task.closeCode != .invalid { return RelayConnectionError.closed(code: task.closeCode.rawValue) }
        return error
    }
}
