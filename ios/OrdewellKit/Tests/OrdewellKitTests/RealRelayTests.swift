import Foundation
import Testing
@testable import OrdewellKit

/// The fake computer on a real relay socket, for the tests below.
private final class RelayedComputer: @unchecked Sendable {
    let computer: FakeComputer
    private let relay: String
    private let task: URLSessionWebSocketTask

    init(relay: String) throws {
        self.relay = relay
        computer = try FakeComputer()
        var auth = RelayAuth(
            action: .connect, role: .computer, room: computer.room, key: computer.room, ts: Int(Date().timeIntervalSince1970),
            nonce: Base64URL.encode(RelayEndpoint.freshNonce()), pairing: nil, body: nil, sig: ""
        )
        auth.sig = Base64URL.encode(try computer.relayKey.sign(Data(auth.signingString(host: PairingInvite.host(ofRelay: relay)).utf8)))
        var request = URLRequest(url: PairingInvite.connectURL(ofRelay: relay))
        request.setValue(try auth.encoded(), forHTTPHeaderField: RelayAuth.header)
        task = URLSession.shared.webSocketTask(with: request)
        task.resume()
    }

    func start() async throws {
        try await send([.control(.allowlist(phones: []))])
        _ = Task {
            while case .data(let bytes) = try await task.receive() {
                guard case .success(let frame) = RelayFrame.decode(bytes, from: .relay) else { continue }
                if case .control(.presence(let phone, _)) = frame { computer.forgetSessions(of: phone) }
                if case .data(let phone, let payload) = frame { try await send(computer.receive(payload, from: phone)) }
            }
        }
    }

    func showCode() async throws -> PairingInvite {
        let invite = computer.showCode(relay: relay)
        try await send([.control(.pairingOpen(pairing: invite.pairing, expires: invite.expires))])
        // The relay opens it before it can read anything sent after.
        try await Task.sleep(for: .milliseconds(200))
        return invite
    }

    func send(_ frames: [RelayFrame]) async throws {
        for frame in frames { try await task.send(.data(try frame.encoded())) }
    }

    func stop() { task.cancel(with: .goingAway, reason: nil) }
}

private let realRelay = ProcessInfo.processInfo.environment["ORDEWELL_TEST_RELAY"]

/// Skipped unless ORDEWELL_TEST_RELAY names a running relay (ios/README.md):
/// it needs Node and Cloudflare's local runtime, which the ios job has not.
@MainActor
@Suite("against the real relay", .enabled(if: realRelay != nil), .serialized)
struct RealRelayTests {
    @Test func itPairsConnectsSeesTheComputerLeaveAndHearsThatItWasRemoved() async throws {
        let relayURL = try #require(realRelay)
        let keys = PhoneKeyStore(backend: MockKeychain(), sharedAccessGroup: nil)
        let store = ComputerStore(file: FileManager.default.temporaryDirectory.appendingPathComponent("\(UUID().uuidString)/c.json"))
        let links = ComputerLinks(store: store, keys: keys)
        links.setActive(true)

        var far = try RelayedComputer(relay: relayURL)
        try await far.start()
        let invite = try await far.showCode()
        let paired = try await links.pair(invite, name: "Mac", phoneName: "iPhone", gated: false)
        let phone = try #require(try keys.identity()).relayKey.publicKey
        #expect(await waitUntil { links.state(of: paired) == .connected })
        #expect(await waitUntil { far.computer.confirmed == [phone] })

        // The used code is refused at the upgrade (403), as a removed phone is.
        let stranger = ComputerLinks(
            store: ComputerStore(file: FileManager.default.temporaryDirectory.appendingPathComponent("\(UUID().uuidString)/c.json")),
            keys: PhoneKeyStore(backend: MockKeychain(), sharedAccessGroup: nil)
        )
        await #expect(throws: PairingError.codeUsed) { try await stranger.pair(invite, name: "Mac", phoneName: "Other", gated: false) }

        // Two connections of the phone, so the relay sees it sleep and wake.
        links.setActive(false)
        links.setActive(true)
        #expect(await waitUntil { links.state(of: paired) == .connected })

        // Removed while connected: the relay closes the socket with 4003.
        try await far.send(far.computer.remove(phone))
        #expect(await waitUntil { store.computers.first?.removedAt != nil })
        // And at the next connect it answers 403.
        links.retry(try #require(store.computers.first))
        #expect(await waitUntil { store.computers.first?.removedAt != nil })

        // The computer leaves while a phone is connected.
        far.stop()
        far = try RelayedComputer(relay: relayURL)
        try await far.start()
        let again = try await links.pair(try await far.showCode(), name: "Mac", phoneName: "iPhone", gated: false)
        #expect(await waitUntil { links.state(of: again) == .connected })
        far.stop()
        #expect(await waitUntil { links.state(of: again) == .computerOffline })
        links.setActive(false)
    }

    @Test func aStaleSignatureIsRefusedWith401() async throws {
        let relayURL = try #require(realRelay)
        let endpoint = RelayEndpoint(relay: relayURL, room: try FakeComputer().room, pairing: nil)
        let request = try endpoint.connectRequest(signer: .generate(), now: Date(timeIntervalSinceNow: -600), nonce: RelayEndpoint.freshNonce())
        let socket = URLSessionRelaySockets().open(request)
        await #expect(throws: RelayConnectionError.refused(status: 401)) { try await socket.opened() }
    }
}
