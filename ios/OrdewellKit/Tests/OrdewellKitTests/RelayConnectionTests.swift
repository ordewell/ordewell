import CryptoKit
import Foundation
import Testing
@testable import OrdewellKit

private final class FakeSockets: RelaySocketFactory, @unchecked Sendable {
    enum Answer { case accept, wait, refuse(Int, Double? = nil) }

    private let failPings: Bool
    private let answers: [Answer]
    private let lock = NSLock()
    private var opened: [FakeSocket] = []

    /// `answers` is what each upgrade meets, the last one for every later one.
    init(failPings: Bool = false, answers: [Answer] = [.accept]) {
        self.failPings = failPings
        self.answers = answers
    }

    var all: [FakeSocket] { lock.withLock { opened } }

    func open(_ request: URLRequest) -> RelaySocket {
        let socket = FakeSocket(request: request, failPings: failPings)
        let answer = lock.withLock {
            opened.append(socket)
            return answers[min(opened.count, answers.count) - 1]
        }
        switch answer {
        case .accept: socket.accept()
        case .wait: break
        case .refuse(let status, let retryAfter): socket.refuse(RelayConnectionError.refused(status: status, retryAfter: retryAfter))
        }
        return socket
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
        await waitUntil { connection.state == .connected }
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
        await waitUntil { connection.state == .connected }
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
        await waitUntil { connection.state == .connected }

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

    @MainActor private func connection(_ sockets: FakeSockets, _ sleeps: Sleeps) -> RelayConnection {
        RelayConnection(endpoint: endpoint(), signer: signer, sockets: sockets, sleep: { try await sleeps.sleep($0, $1) })
    }

    @MainActor @Test func itSaysConnectedOnlyOnceTheRelayAcceptsTheUpgrade() async throws {
        let sockets = FakeSockets(answers: [.wait])
        let connection = connection(sockets, Sleeps())
        connection.setForeground(true)
        await waitUntil { sockets.all.count == 1 }
        try await Task.sleep(for: .milliseconds(20))
        #expect(connection.state == .connecting)
        await #expect(throws: RelayConnectionError.notConnected) {
            try await connection.send(.data(peer: keys.computerRelay.public, payload: Data([1])))
        }
        sockets.all[0].accept()
        #expect(await waitUntil { connection.state == .connected })
        connection.setForeground(false)
    }

    @MainActor @Test func anUpgradeThatIsNeverAnsweredIsGivenUpAndTriedAgain() async {
        let sockets = FakeSockets(answers: [.wait, .accept])
        let connection = connection(sockets, Sleeps(deadlines: 1))
        connection.setForeground(true)
        #expect(await waitUntil { connection.state == .connected })
        #expect(sockets.all.count == 2)
        #expect(sockets.all[0].closedWith == RelayClose.goingAway)
        connection.setForeground(false)
    }

    @MainActor @Test func aPhoneTheComputerRemovedStopsAskingUntilItIsToldTo() async throws {
        // Refused at the upgrade, as after the app was closed.
        let refused = FakeSockets(answers: [.refuse(403), .accept])
        let sleeps = Sleeps()
        let first = connection(refused, sleeps)
        first.setForeground(true)
        #expect(await waitUntil { first.state == .stopped })
        first.networkChanged()
        first.setForeground(false)
        first.setForeground(true)
        try await Task.sleep(for: .milliseconds(30))
        #expect(first.state == .stopped)
        #expect(refused.all.count == 1)
        #expect(await sleeps.reconnectDelays.isEmpty)
        first.retry()
        #expect(await waitUntil { first.state == .connected })
        first.setForeground(false)

        // Removed while connected.
        let live = FakeSockets()
        let second = connection(live, sleeps)
        second.setForeground(true)
        await waitUntil { second.state == .connected }
        live.all[0].end(code: 4003)
        #expect(await waitUntil { second.state == .stopped })
        #expect(live.all.count == 1)
    }

    @MainActor @Test func eachRefusalIsToldApartAndWaitsAsLongAsItShould() async {
        let cases: [(Int, RelayFailure, ClosedRange<Double>)] = [
            (401, .clock, 30...30), (429, .rateLimited, 60...75), (404, .refused(status: 404), 30...30), (503, .unreachable, 0.5...1),
        ]
        for (status, failure, delays) in cases {
            let sockets = FakeSockets(answers: [.refuse(status), .accept])
            let sleeps = Sleeps()
            let connection = connection(sockets, sleeps)
            var seen: [RelayConnection.State] = []
            connection.onState = { seen.append($0) }
            connection.setForeground(true)
            #expect(await waitUntil { connection.state == .connected })
            let delay = await sleeps.reconnectDelays.first ?? -1
            #expect(delays.contains(delay), "HTTP \(status) waited \(delay)")
            #expect(seen == [.connecting, .waiting(delay, failure), .connecting, .connected])
            connection.setForeground(false)
        }
    }

    @MainActor @Test func aWaitTheRelayAsksForIsKeptUpToAnHour() async throws {
        let cases: [(Int, Double, ClosedRange<Double>)] = [
            (503, 3600, 3600...4500), (503, 60, 60...75), (502, 90, 90...112.5), (429, 60, 60...75), (429, 600, 600...750), (429, 3600, 3600...4500),
            (404, 120, 120...150), (503, 1e12, 3600...4500), (503, 0, 0.5...1),
        ]
        for (status, retryAfter, delays) in cases {
            let sockets = FakeSockets(answers: [.refuse(status, retryAfter), .accept])
            let sleeps = Sleeps()
            let connection = connection(sockets, sleeps)
            connection.setForeground(true)
            #expect(await waitUntil { connection.state == .connected })
            let delay = await sleeps.reconnectDelays.first ?? -1
            #expect(delays.contains(delay), "HTTP \(status) with \(retryAfter) waited \(delay)")
            connection.setForeground(false)
        }
    }

    @Test func aWaitTheRelayAsksForIsSpreadAndNeverShorter() {
        #expect(RelayFailure.spread(3600, random: 0) == 3600)
        #expect(RelayFailure.spread(3600, random: 1) == 4500)
    }

    @MainActor @Test func aClockSetBackDoesNotStartTheWaitAgainAtEachLook() {
        let rest = RelayRest()
        let now = Date()
        rest.begin(3600, .unreachable, now: now)
        #expect(rest.left(now: now.addingTimeInterval(-86400))?.seconds == 4500)
        #expect(rest.left(now: now.addingTimeInterval(-86400 + 3000))?.seconds == 1500)
        #expect(rest.left(now: now.addingTimeInterval(-86400 + 4500)) == nil)
    }

    @MainActor @Test func aRestingRelaySaysWhenItIsAskedAgain() async throws {
        let sockets = FakeSockets(answers: [.refuse(503, 3600)])
        let connection = connection(sockets, Sleeps(holdsRests: true))
        connection.setForeground(true)
        #expect(await waitUntil { if case .waiting = connection.state { return true } else { return false } })
        guard case .waiting(let delay, .resting(let until)) = connection.state else { return #expect(Bool(false), "\(connection.state)") }
        #expect(abs(until.timeIntervalSinceNow - delay) < 5)
        connection.setForeground(false)
    }

    @MainActor @Test func onlyThePersonCutsAWaitTheRelayAskedForShort() async throws {
        let sockets = FakeSockets(answers: [.refuse(503, 3600), .refuse(503, 3600), .accept])
        let connection = connection(sockets, Sleeps(holdsRests: true))
        func isResting() -> Bool { if case .waiting(_, .resting) = connection.state { return true } else { return false } }
        connection.setForeground(true)
        #expect(await waitUntil { isResting() })
        connection.networkChanged()
        connection.setForeground(false)
        #expect(connection.state == .idle)
        connection.setForeground(true)
        #expect(await waitUntil { isResting() })
        try await Task.sleep(for: .milliseconds(50))
        #expect(sockets.all.count == 1)

        // Once, at once, and the relay's word holds again.
        connection.retry()
        #expect(await waitUntil { sockets.all.count == 2 && isResting() })
        try await Task.sleep(for: .milliseconds(50))
        #expect(sockets.all.count == 2)
        connection.retry()
        #expect(await waitUntil { connection.state == .connected })
        connection.setForeground(false)
    }

    @MainActor @Test func aRelayThatAcceptsAndDropsIsAskedLessAndLess() async {
        let sockets = FakeSockets()
        let sleeps = Sleeps()
        let connection = connection(sockets, sleeps)
        connection.setForeground(true)
        for round in 1...5 {
            await waitUntil { sockets.all.count == round && connection.state == .connected }
            sockets.all[round - 1].end(code: 1006)
        }
        await waitUntil { sockets.all.count == 6 }
        connection.setForeground(false)
        let delays = await sleeps.reconnectDelays
        #expect(delays.count == 5 && delays.last! >= 8, "\(delays)")
    }

    @MainActor @Test func aNetworkChangeReplacesTheSocketAtOnce() async {
        let sockets = FakeSockets()
        let sleeps = Sleeps()
        let connection = connection(sockets, sleeps)
        connection.setForeground(true)
        await waitUntil { connection.state == .connected }
        connection.networkChanged()
        #expect(await waitUntil { sockets.all.count == 2 && connection.state == .connected })
        #expect(sockets.all[0].closedWith == RelayClose.goingAway)
        #expect(await sleeps.reconnectDelays.isEmpty)
        connection.setForeground(false)
    }
}

@Suite("which network changes are worth a new connection")
struct NetworkChangeTests {
    @Test func aNewNetworkOrOneThatCameBackIsAndNothingElse() {
        let wifi = NetworkPath(isUp: true, interfaces: ["en0", "pdp_ip0"])
        let cellular = NetworkPath(isUp: true, interfaces: ["pdp_ip0"])
        let none = NetworkPath(isUp: false, interfaces: [])
        var filter = NetworkChangeFilter()
        let reports = [wifi, wifi, cellular, none, none, cellular, wifi]
        #expect(reports.map { filter.isChange($0) } == [false, false, true, false, false, true, true])
    }
}
