import Combine
import Foundation
import Testing
@testable import OrdewellKit

@MainActor
@Suite("pairing and staying connected, against a fake computer on the shared vectors")
struct ComputerLinksTests {
    private let computer: FakeComputer
    private let relay: FakeRelay
    private let keychain = MockKeychain()
    private let keys: PhoneKeyStore
    private let store: ComputerStore
    private let sleeps = Sleeps()

    init() throws {
        computer = try FakeComputer()
        relay = FakeRelay(computer: computer)
        keys = PhoneKeyStore(backend: keychain, sharedAccessGroup: nil)
        store = ComputerStore(file: scratchFile("links-\(UUID().uuidString)/computers.json"))
    }

    private func links(sleeps other: Sleeps? = nil) -> ComputerLinks {
        let sleeps = other ?? sleeps
        let links = ComputerLinks(store: store, keys: keys, sockets: relay, sleep: { try await sleeps.sleep($0, $1) })
        links.setActive(true)
        return links
    }

    private var phone: String { get throws { try #require(try keys.identity()).relayKey.publicKey } }

    /// A phone that has paired and is connected.
    private func paired(sleeps: Sleeps? = nil) async throws -> (ComputerLinks, PairedComputer) {
        let links = links(sleeps: sleeps)
        let invite = relay.showCode()
        let paired = try await links.pair(invite, name: invite.name!, phoneName: "Alex’s iPhone", gated: false)
        #expect(await waitUntil { links.state(of: paired) == .connected })
        return (links, paired)
    }

    @Test func pairingSavesTheComputerUnderItsNameAndConnects() async throws {
        let (links, paired) = try await paired()
        #expect(store.computers == [paired])
        #expect(paired.name == "Alex’s Mac Studio" && paired.room == computer.room && paired.relay == PairingInvite.officialRelay)
        #expect(computer.listed == [try phone: "Alex’s iPhone"])
        // The computer counts the phone as there too, before any message is sent.
        #expect(await waitUntil { computer.confirmed == (try? [phone]) })
        #expect(computer.messages.isEmpty)
        links.setActive(false)
        #expect(links.state(of: paired) == .idle)
    }

    /// The app as it starts while its list is still protected: before the phone's first unlock.
    private func startedTooEarly() async throws -> (ComputerLinks, ComputerStore, URL) {
        let (first, _) = try await paired()
        first.setActive(false)
        let file = store.file
        try FileManager.default.setAttributes([.posixPermissions: 0], ofItemAtPath: file.path)
        let late = ComputerStore(file: file)
        let sleeps = sleeps
        return (ComputerLinks(store: late, keys: keys, sockets: relay, sleep: { try await sleeps.sleep($0, $1) }), late, file)
    }

    @Test func aListThatCouldNotBeReadAtLaunchIsReadAndConnectedToOnceTheAppIsInFront() async throws {
        let (links, late, file) = try await startedTooEarly()
        links.setActive(true)
        #expect(late.computers.isEmpty)
        try FileManager.default.setAttributes([.posixPermissions: 0o600], ofItemAtPath: file.path)
        // In front all along: Control Center came and went.
        links.setActive(true)
        let paired = try #require(late.computers.first)
        #expect(await waitUntil { links.state(of: paired) == .connected })
        links.setActive(false)
    }

    @Test func whileTheListCannotBeReadNoCodeIsUsedUpAndNoKeyDeleted() async throws {
        let (links, _, file) = try await startedTooEarly()
        links.setActive(true)
        let before = try phone
        let listed = computer.listed
        let invite = relay.showCode()
        await #expect(throws: CocoaError.self) { try await links.pair(invite, name: "Mac", phoneName: "Other", gated: false) }
        #expect(computer.listed == listed)
        let lock = AppLock(defaults: try #require(UserDefaults(suiteName: "links-\(UUID().uuidString)"))) { _, _ in }
        await #expect(throws: CocoaError.self) { try await links.startOver(lock: lock) }
        #expect(try phone == before)
        try FileManager.default.setAttributes([.posixPermissions: 0o600], ofItemAtPath: file.path)
        try await links.pair(invite, name: "Mac", phoneName: "Other", gated: false)
        links.setActive(false)
    }

    @Test func messagesTravelBothWaysInOrder() async throws {
        let (links, paired) = try await paired()
        let link = try #require(links.link(to: paired))
        var heard: [Data] = []
        link.onMessage = { heard.append($0) }
        // Larger than a frame, so pieces of two messages could interleave.
        let messages = (0..<4).map { Data(repeating: UInt8($0), count: 150_000) }
        try await withThrowingTaskGroup(of: Void.self) { group in
            for message in messages { group.addTask { try await link.send(message) } }
            try await group.waitForAll()
        }
        #expect(Set(computer.messages) == Set(messages))
        try relay.say(Data("hello".utf8), to: phone)
        #expect(await waitUntil { heard == [Data("hello".utf8)] })
    }

    @Test func aCodeWorksOnceAndAUsedOneSaysSo() async throws {
        let (links, _) = try await paired()
        let used = relay.showCode()
        _ = relay.showCode()
        let other = ComputerLinks(
            store: ComputerStore(file: scratchFile("\(UUID().uuidString).json")),
            keys: PhoneKeyStore(backend: MockKeychain(), sharedAccessGroup: nil), sockets: relay
        )
        await #expect(throws: PairingError.codeUsed) { try await other.pair(used, name: "Mac", phoneName: "Other", gated: false) }
        #expect(computer.listed.count == 1)
        links.setActive(false)
    }

    @Test func aWrongSecretIsNotAnsweredAndNothingIsSaved() async throws {
        let links = links()
        var invite = relay.showCode()
        invite.secret = Base64URL.encode(Data(repeating: 7, count: 32))
        await sleeps.passDeadlines { [computer] in computer.unanswered }
        await #expect(throws: PairingError.noAnswer) { try await links.pair(invite, name: "Mac", phoneName: "iPhone", gated: false) }
        #expect(store.computers.isEmpty && computer.listed.isEmpty)
    }

    @Test func pairingSaysWhichEndIsAway() async throws {
        let links = links()
        let invite = relay.showCode()
        relay.setComputerOnline(false)
        await #expect(throws: PairingError.computerOffline) { try await links.pair(invite, name: "Mac", phoneName: "iPhone", gated: false) }
        relay.setUp(false)
        await #expect(throws: PairingError.connection(.unreachable)) {
            try await links.pair(invite, name: "Mac", phoneName: "iPhone", gated: false)
        }
        var expired = invite
        expired.expires = Int(Date().timeIntervalSince1970) - 1
        relay.setUp(true)
        relay.setComputerOnline(true)
        await #expect(throws: PairingError.self) { try await links.pair(expired, name: "Mac", phoneName: "iPhone", gated: false) }
        // None of it used the code up.
        try await links.pair(invite, name: "Mac", phoneName: "iPhone", gated: false)
        links.setActive(false)
    }

    @Test func theComputerGoingAwayAndComingBackNeedsNoReconnect() async throws {
        let (links, paired) = try await paired()
        let sockets = relay.sockets.count
        relay.setComputerOnline(false)
        #expect(await waitUntil { links.state(of: paired) == .computerOffline })
        relay.setComputerOnline(true)
        #expect(await waitUntil { links.state(of: paired) == .connected })
        #expect(relay.sockets.count == sockets)
        links.setActive(false)
    }

    @Test func aConnectionLostOnceIsMadeAgainBeforeAnythingIsSaidToBeWrong() async throws {
        let (links, paired) = try await paired()
        var seen: [ComputerLink.State] = []
        let watch = links.$states.compactMap { $0[paired.room] }.removeDuplicates().sink { seen.append($0) }
        // From Wi-Fi to mobile data, say: the old network's socket ends, and the next attempt gets through.
        relay.dropSockets()
        computer.forgetSessions()
        #expect(await waitUntil { seen.count > 1 && seen.last == .connected })
        #expect(seen == [.connected, .connecting, .connected])
        watch.cancel()
        links.setActive(false)
    }

    @Test func aRelayRestartIsRiddenOut() async throws {
        let (links, paired) = try await paired()
        relay.setUp(false)
        #expect(await waitUntil { links.state(of: paired) == .retrying(.unreachable) })
        await waitUntil { await sleeps.reconnectDelays.count >= 3 }
        relay.setUp(true)
        computer.forgetSessions()
        #expect(await waitUntil { links.state(of: paired) == .connected })
        links.setActive(false)
    }

    @Test func openingTheAppAgainDoesNotAskARestingRelay() async throws {
        let (links, paired) = try await paired(sleeps: Sleeps(holdsRests: true))
        func isResting() -> Bool { if case .retrying(.resting) = links.state(of: paired) { return true } else { return false } }
        relay.refuseAll(with: .refused(status: 503, retryAfter: 3600))
        #expect(await waitUntil { isResting() })
        let sockets = relay.sockets.count
        links.setActive(false)
        links.setActive(true)
        #expect(await waitUntil { isResting() })
        try await Task.sleep(for: .milliseconds(50))
        #expect(relay.sockets.count == sockets)

        // The one try a person asked for, and the relay's answer to that one holds too.
        links.retry(paired)
        #expect(await waitUntil { relay.sockets.count == sockets + 1 && isResting() })
        links.setActive(false)
        links.setActive(true)
        #expect(await waitUntil { isResting() })
        try await Task.sleep(for: .milliseconds(50))
        #expect(relay.sockets.count == sockets + 1)

        relay.refuseAll(with: nil)
        links.retry(paired)
        #expect(await waitUntil { links.state(of: paired) == .connected })
        links.setActive(false)
    }

    @Test func sleepClosesTheSocketAndWakingConnectsAgain() async throws {
        let (links, paired) = try await paired()
        links.setActive(false)
        #expect(relay.sockets.last?.closedWith == RelayClose.goingAway)
        links.setActive(true)
        #expect(await waitUntil { links.state(of: paired) == .connected })
        links.setActive(false)
    }

    @Test func aComputerThatDoesNotAnswerIsNotCalledConnected() async throws {
        let (links, paired) = try await paired()
        computer.silent = true
        await sleeps.passDeadlines { [computer] in computer.unanswered }
        links.networkChanged()
        #expect(await waitUntil { links.state(of: paired) == .notAnswering })
        await sleeps.holdDeadlines()
        computer.silent = false
        #expect(await waitUntil { links.state(of: paired) == .connected })
        links.setActive(false)
    }

    @Test func aPhoneTheComputerRemovedStopsAskingAndRemembersIt() async throws {
        let (links, paired) = try await paired()
        let sockets = relay.sockets.count
        relay.remove(try phone)
        #expect(await waitUntil { store.computers.first?.removedAt != nil })
        let removed = try #require(store.computers.first)
        #expect(links.state(of: removed) == .removed)
        links.networkChanged()
        links.setActive(false)
        // The next launch.
        let again = self.links()
        try await Task.sleep(for: .milliseconds(50))
        #expect(relay.sockets.count == sockets)
        #expect(again.state(of: removed) == .removed)

        // Asked to, it tries once more, and is told again.
        again.retry(removed)
        #expect(await waitUntil { relay.sockets.count == sockets + 1 && store.computers.first?.removedAt != nil })
        // Pairing again is the way back, under the same keys.
        let invite = relay.showCode(name: "Studio")
        let back = try await again.pair(invite, name: "Studio", phoneName: "iPhone", gated: false)
        #expect(await waitUntil { again.state(of: back) == .connected })
        #expect(store.computers.map(\.name) == ["Studio"] && paired.room == back.room)
        again.setActive(false)
    }

    @Test func pairingAgainWhileConnectedDoesNotFightItsOwnSocket() async throws {
        let (links, _) = try await paired()
        let sockets = relay.sockets.count
        let back = try await links.pair(relay.showCode(), name: "Mac", phoneName: "iPhone", gated: false)
        #expect(await waitUntil { links.state(of: back) == .connected })
        #expect(relay.sockets.count == sockets + 2)
        #expect(computer.listed.count == 1)
        links.setActive(false)
    }

    @Test func aCodeForAKnownComputerWithAnotherKeyIsRefused() async throws {
        let (links, paired) = try await paired()
        var invite = relay.showCode()
        invite.noise = Base64URL.encode(PhoneIdentity.generate().noisePublicKey)
        await #expect(throws: PairingError.imposter) { try await links.pair(invite, name: "Mac", phoneName: "iPhone", gated: false) }
        #expect(store.computers == [paired] && links.state(of: paired) == .connected)
        links.setActive(false)
    }

    @Test func removingAComputerClosesItsSocketAndForgetsIt() async throws {
        let (links, paired) = try await paired()
        try links.remove(paired)
        #expect(store.computers.isEmpty)
        #expect(relay.sockets.last?.closedWith != nil)
        #expect(links.link(to: paired) == nil)
    }

    @Test func lostKeysAreSaidSoAndOnlyStartingOverMakesNewOnes() async throws {
        let (links, paired) = try await paired()
        let before = try phone
        try keys.setConnectionKeyGated(true)
        links.setActive(false)
        keychain.enrolAnotherFace()
        links.setActive(true)
        #expect(await waitUntil { links.keyProblem == .lost })
        let invite = relay.showCode()
        await #expect(throws: KeyStoreError.lost) { try await links.pair(invite, name: "Mac", phoneName: "iPhone", gated: true) }
        #expect(store.computers == [paired])

        let lock = AppLock(defaults: UserDefaults(suiteName: "links-\(UUID().uuidString)")!, gateKey: { _, _ in })
        try await links.startOver(lock: lock)
        #expect(links.keyProblem == nil && store.computers.isEmpty && keychain.items.isEmpty)
        try await links.pair(invite, name: "Mac", phoneName: "iPhone", gated: false)
        #expect(try phone != before)
        links.setActive(false)
    }

    @Test func aListRestoredToAPhoneWithoutItsKeysIsLostNotRemoved() async throws {
        let (links, _) = try await paired()
        links.setActive(false)
        try keys.deleteIdentity()
        let restored = self.links()
        #expect(await waitUntil { restored.keyProblem == .lost })
        #expect(store.computers.first?.removedAt == nil)
        #expect(keychain.items.isEmpty)
    }

    @Test func aPhonesNameIsCutToWhatTheProtocolTakes() {
        #expect(PhonePairing.displayName("  Alex’s iPhone\n") == "Alex’s iPhone")
        #expect(PhonePairing.displayName("a\u{202e}b\tc") == "abc")
        #expect(PhonePairing.displayName(String(repeating: "é", count: 40)) == String(repeating: "é", count: 32))
        #expect(PhonePairing.displayName(" \n") == nil)
    }
}
