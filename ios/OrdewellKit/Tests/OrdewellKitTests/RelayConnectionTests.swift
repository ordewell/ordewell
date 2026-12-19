import CryptoKit
import Foundation
import Testing
@testable import OrdewellKit

/// A socket that records what the connection does with it. `receive` returns
/// what the test delivers, and otherwise waits until the socket fails or closes.
private final class FakeSocket: RelaySocket, @unchecked Sendable {
    let request: URLRequest
    private let failPings: Bool
    private let lock = NSLock()
    private var inbox: [Data] = []
    private var pending: CheckedContinuation<Data, Error>?
    private var failure: Error?
    private var closedCode: Int?
    private var pingCount = 0
    private var sentFrames: [Data] = []

    init(request: URLRequest, failPings: Bool) {
        self.request = request
        self.failPings = failPings
    }

    var closedWith: Int? { lock.withLock { closedCode } }
    var pings: Int { lock.withLock { pingCount } }
    var sent: [Data] { lock.withLock { sentFrames } }

    func send(_ frame: Data) async throws { lock.withLock { sentFrames.append(frame) } }

    func receive() async throws -> Data {
        try await withCheckedThrowingContinuation { continuation in
            lock.withLock {
                if !inbox.isEmpty {
                    continuation.resume(returning: inbox.removeFirst())
                } else if let failure {
                    continuation.resume(throwing: failure)
                } else {
                    pending = continuation
                }
            }
        }
    }

    func ping() async throws {
        lock.withLock { pingCount += 1 }
        if failPings { throw RelayConnectionError.closed(code: RelayClose.goingAway) }
    }

    func close(code: Int) {
        lock.withLock { closedCode = code }
        fail(RelayConnectionError.closed(code: code))
    }

    /// The relay sends a frame.
    func deliver(_ frame: Data) {
        let waiting = lock.withLock { () -> CheckedContinuation<Data, Error>? in
            if pending == nil { inbox.append(frame) }
            defer { pending = nil }
            return pending
        }
        waiting?.resume(returning: frame)
    }

    /// The network drops the socket.
    func fail(_ error: Error) {
        let waiting = lock.withLock { () -> CheckedContinuation<Data, Error>? in
            failure = failure ?? error
            defer { pending = nil }
            return pending
        }
        waiting?.resume(throwing: error)
    }
}

private final class FakeSockets: RelaySocketFactory, @unchecked Sendable {
    private let failPings: Bool
    private let lock = NSLock()
    private var opened: [FakeSocket] = []

    init(failPings: Bool = false) {
        self.failPings = failPings
    }

    var all: [FakeSocket] { lock.withLock { opened } }

    func open(_ request: URLRequest) -> RelaySocket {
        let socket = FakeSocket(request: request, failPings: failPings)
        lock.withLock { opened.append(socket) }
        return socket
    }
}

/// A sleep that returns at once for reconnects, records each delay, and lets
/// `pingRounds` ping intervals pass before it waits until cancelled.
private actor Sleeps {
    private(set) var reconnectDelays: [Double] = []
    private var pingRounds: Int

    init(pingRounds: Int = 0) {
        self.pingRounds = pingRounds
    }

    func sleep(_ seconds: Double, _ reason: RelayConnection.SleepReason) async throws {
        switch reason {
        case .reconnect:
            reconnectDelays.append(seconds)
        case .ping:
            if pingRounds > 0 {
                pingRounds -= 1
                return
            }
            try await Task.sleep(for: .seconds(3600))
        }
    }
}

@MainActor
private func waitUntil(_ condition: @MainActor () async -> Bool) async {
    for _ in 0..<500 {
        if await condition() { return }
        try? await Task.sleep(for: .milliseconds(2))
    }
}

@Suite("the relay connection")
struct RelayConnectionTests {
    private let keys: WireKeys
    private let signer: RelayKey

    init() throws {
        struct File: Decodable { let keys: WireKeys }
        keys = try Fixtures.load(File.self, "protocol/vectors/wire.json").keys
        signer = try RelayKey(seed: Base64URL.decode(keys.phoneRelay.private)!)
    }

    private func endpoint(relay: String = "wss://relay.example.com:8443/ordewell") -> RelayEndpoint {
        RelayEndpoint(relay: relay, room: keys.computerRelay.public, pairing: nil)
    }

    @Test func theConnectRequestIsSignedForTheHostItDials() throws {
        let now = Date(timeIntervalSince1970: 1_797_500_000)
        let request = try endpoint().connectRequest(signer: signer, now: now, nonce: Data(0xa0..<0xb0))
        #expect(request.url?.absoluteString == "wss://relay.example.com:8443/ordewell/v1/connect")
        let header = try #require(request.value(forHTTPHeaderField: "Ordewell-Relay-Auth"))
        let auth = try RelayAuth.decode(header).get()
        #expect(auth.action == .connect && auth.role == .phone && auth.pairing == nil)
        #expect(auth.room == keys.computerRelay.public && auth.key == keys.phoneRelay.public)
        #expect(auth.ts == 1_797_500_000 && auth.nonce == "oKGio6SlpqeoqaqrrK2urw")
        let expected = [
            "ordewell-relay-auth/1", "relay.example.com:8443", "connect", "phone", keys.computerRelay.public,
            keys.phoneRelay.public, "1797500000", "oKGio6SlpqeoqaqrrK2urw", "-", "-",
        ].joined(separator: "\n")
        #expect(auth.signingString(host: "relay.example.com:8443") == expected)
        let key = try Curve25519.Signing.PublicKey(rawRepresentation: Base64URL.decode(keys.phoneRelay.public)!)
        #expect(key.isValidSignature(Base64URL.decode(auth.sig)!, for: Data(expected.utf8)))
    }

    @Test func reconnectDelaysAreJitteredAndCapped() {
        let backoff = ReconnectBackoff(base: 1, cap: 30)
        #expect(backoff.delay(attempt: 0, random: 0) == 0.5)
        #expect(backoff.delay(attempt: 0, random: 1) == 1)
        #expect(backoff.delay(attempt: 3, random: 0) == 4)
        #expect(backoff.delay(attempt: 3, random: 1) == 8)
        #expect(backoff.delay(attempt: 20, random: 1) == 30)
        #expect(backoff.delay(attempt: 20, random: 0) == 15)
        let delays = (0..<50).map { _ in backoff.delay(attempt: 4) }
        #expect(delays.allSatisfy { (8...16).contains($0) })
        #expect(Set(delays).count > 1)
    }

    @MainActor @Test func itConnectsOnlyWhileTheAppIsInTheForeground() async throws {
        let sockets = FakeSockets()
        let sleeps = Sleeps()
        let connection = RelayConnection(
            endpoint: endpoint(), signer: signer, sockets: sockets, sleep: { try await sleeps.sleep($0, $1) }
        )
        #expect(sockets.all.isEmpty)
        connection.setForeground(true)
        await waitUntil { await MainActor.run { connection.state == .connected } }
        #expect(sockets.all.count == 1)
        connection.setForeground(true)
        #expect(sockets.all.count == 1)

        connection.setForeground(false)
        #expect(connection.state == .idle)
        #expect(sockets.all[0].closedWith == RelayClose.goingAway)
        try await Task.sleep(for: .milliseconds(20))
        #expect(sockets.all.count == 1)
        #expect(await sleeps.reconnectDelays.isEmpty)
    }

    @MainActor @Test func aQuickReturnToTheForegroundKeepsTheNewSocket() async throws {
        let sockets = FakeSockets()
        let sleeps = Sleeps()
        let connection = RelayConnection(
            endpoint: endpoint(), signer: signer, sockets: sockets, sleep: { try await sleeps.sleep($0, $1) }
        )
        connection.setForeground(true)
        await waitUntil { sockets.all.count == 1 }
        // Back to the foreground before the cancelled loop has wound down.
        connection.setForeground(false)
        connection.setForeground(true)
        await waitUntil { sockets.all.count == 2 }
        try await Task.sleep(for: .milliseconds(50))
        #expect(sockets.all.count == 2)
        #expect(sockets.all[0].closedWith == RelayClose.goingAway)
        #expect(sockets.all[1].closedWith == nil)
        #expect(await sleeps.reconnectDelays.isEmpty)
        #expect(connection.state == .connected)
        connection.setForeground(false)
        #expect(sockets.all[1].closedWith == RelayClose.goingAway)
    }

    @MainActor @Test func aDroppedSocketReconnectsAfterABackoffWithAFreshSignature() async throws {
        let sockets = FakeSockets()
        let sleeps = Sleeps()
        let connection = RelayConnection(
            endpoint: endpoint(), signer: signer, sockets: sockets, sleep: { try await sleeps.sleep($0, $1) }
        )
        connection.setForeground(true)
        await waitUntil { sockets.all.count == 1 }
        sockets.all[0].fail(URLError(.networkConnectionLost))
        await waitUntil { sockets.all.count == 2 }
        #expect(sockets.all.count == 2)
        let delays = await sleeps.reconnectDelays
        #expect(delays.count == 1 && (0.5...1).contains(delays[0]))
        let nonces = sockets.all.map { socket in
            socket.request.value(forHTTPHeaderField: RelayAuth.header).flatMap { try? RelayAuth.decode($0).get().nonce }
        }
        #expect(nonces[0] != nil && nonces[0] != nonces[1])
        connection.setForeground(false)
    }

    @MainActor @Test func itPingsWhileConnectedAndReconnectsWhenAPingFails() async throws {
        let sockets = FakeSockets()
        let sleeps = Sleeps(pingRounds: 3)
        let connection = RelayConnection(
            endpoint: endpoint(), signer: signer, sockets: sockets, sleep: { try await sleeps.sleep($0, $1) }
        )
        connection.setForeground(true)
        await waitUntil { sockets.all.first?.pings == 3 }
        #expect(sockets.all.first?.pings == 3)
        connection.setForeground(false)

        // One ping round passes, its ping fails, and the next socket's round never ends.
        let failing = FakeSockets(failPings: true)
        let oneRound = Sleeps(pingRounds: 1)
        let again = RelayConnection(
            endpoint: endpoint(), signer: signer, sockets: failing, sleep: { try await oneRound.sleep($0, $1) }
        )
        again.setForeground(true)
        await waitUntil { failing.all.count == 2 }
        #expect(failing.all.count == 2)
        #expect(failing.all[0].closedWith != nil)
        #expect(await oneRound.reconnectDelays.count == 1)
        again.setForeground(false)
    }

    @MainActor @Test func framesTravelBothWays() async throws {
        let sockets = FakeSockets()
        let connection = RelayConnection(endpoint: endpoint(), signer: signer, sockets: sockets) { _, _ in
            try await Task.sleep(for: .seconds(3600))
        }
        var frames: [RelayFrame] = []
        connection.onFrame = { frames.append($0) }
        connection.setForeground(true)
        await waitUntil { sockets.all.count == 1 }

        let data = RelayFrame.data(peer: keys.computerRelay.public, payload: Data([1, 2, 3]))
        try await connection.send(data)
        #expect(sockets.all[0].sent == [try data.encoded()])

        sockets.all[0].deliver(try data.encoded())
        // A frame no relay sends a phone is dropped, not handed on.
        sockets.all[0].deliver(Data([0x02]) + Data(#"{"type":"allow","phone":"x"}"#.utf8))
        sockets.all[0].deliver(try RelayFrame.control(.presence(peer: keys.computerRelay.public, online: false)).encoded())
        await waitUntil { await MainActor.run { frames.count == 2 } }
        #expect(frames == [data, .control(.presence(peer: keys.computerRelay.public, online: false))])
        connection.setForeground(false)
        await #expect(throws: RelayConnectionError.self) { try await connection.send(data) }
    }
}
