import Foundation
import Testing
@testable import OrdewellKit

private final class FakeAuthenticator: DeviceAuthenticator, @unchecked Sendable {
    var available = true
    var answers: [Bool] = []
    private(set) var asked = 0

    func biometryAvailable() -> Bool { available }

    func authenticate(reason: String) async -> DeviceAuthentication? {
        asked += 1
        return !answers.isEmpty && answers.removeFirst() ? DeviceAuthentication(context: nil) : nil
    }
}

/// Answers when the test does, in the order it was asked.
@MainActor
private final class WaitingAuthenticator: DeviceAuthenticator {
    private(set) var asked = 0
    private var waiting: [Int: CheckedContinuation<DeviceAuthentication?, Never>] = [:]

    nonisolated func biometryAvailable() -> Bool { true }

    func authenticate(reason: String) async -> DeviceAuthentication? {
        asked += 1
        let question = asked
        return await withCheckedContinuation { waiting[question] = $0 }
    }

    func answer(_ question: Int, passed: Bool) {
        waiting.removeValue(forKey: question)?.resume(returning: passed ? DeviceAuthentication(context: nil) : nil)
    }

    /// Bounded, so that a question that never comes fails the test instead of holding it.
    func isAsked(_ question: Int) async -> Bool {
        for _ in 0..<1000 where waiting[question] == nil { await Task.yield() }
        return waiting[question] != nil
    }
}

@MainActor
@Suite("the Face ID lock")
struct AppLockTests {
    private func defaults() -> UserDefaults {
        let name = "AppLockTests-\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: name)!
        defaults.removePersistentDomain(forName: name)
        return defaults
    }

    @Test func itIsOffByDefaultAndNeverLocks() async {
        let auth = FakeAuthenticator()
        let lock = AppLock(defaults: defaults(), authenticator: auth, gateKey: { _, _ in })
        #expect(!lock.isEnabled && !lock.isLocked)
        lock.appDidEnterBackground()
        #expect(!lock.isLocked)
        #expect(auth.asked == 0)
    }

    @Test func turningItOnAsksForFaceIDFirst() async {
        let auth = FakeAuthenticator()
        let store = defaults()
        let lock = AppLock(defaults: store, authenticator: auth, gateKey: { _, _ in })
        auth.answers = [false]
        #expect(await lock.setEnabled(true) == false)
        #expect(!lock.isEnabled)
        auth.answers = [true]
        #expect(await lock.setEnabled(true) == true)
        #expect(lock.isEnabled && !lock.isLocked)
        // It persists: a new launch starts locked.
        let relaunched = AppLock(defaults: store, authenticator: auth, gateKey: { _, _ in })
        #expect(relaunched.isEnabled && relaunched.isLocked)
    }

    @Test func itCannotBeTurnedOnWithoutBiometrics() async {
        let auth = FakeAuthenticator()
        auth.available = false
        auth.answers = [true]
        let lock = AppLock(defaults: defaults(), authenticator: auth, gateKey: { _, _ in })
        #expect(!lock.isAvailable)
        #expect(await lock.setEnabled(true) == false)
        #expect(auth.asked == 0)
    }

    @Test func itLocksInTheBackgroundAndUnlocksOnlyOnSuccess() async {
        let auth = FakeAuthenticator()
        let lock = AppLock(defaults: defaults(), authenticator: auth, gateKey: { _, _ in })
        auth.answers = [true]
        _ = await lock.setEnabled(true)
        lock.appDidEnterBackground()
        #expect(lock.isLocked)
        auth.answers = [false]
        await lock.unlock()
        #expect(lock.isLocked)
        auth.answers = [true]
        await lock.unlock()
        #expect(!lock.isLocked)
        // Turning it off asks too: a phone left open is not enough.
        auth.answers = [false]
        #expect(await lock.setEnabled(false) == true)
        auth.answers = [true]
        #expect(await lock.setEnabled(false) == false)
        lock.appDidEnterBackground()
        #expect(!lock.isLocked)
    }

    @Test func theSwitchMovesTheConnectionKeyBehindFaceIDAndBack() async throws {
        let keychain = MockKeychain()
        let keys = PhoneKeyStore(backend: keychain, sharedAccessGroup: nil)
        let identity = try keys.loadOrCreateIdentity()
        let auth = FakeAuthenticator()
        auth.answers = [true, true]
        let lock = AppLock(defaults: defaults(), authenticator: auth) { try keys.setConnectionKeyGated($0, authentication: $1) }
        var relay: (item: KeychainItem, data: Data)? { keychain.items[PhoneKeyStore.relayAccount] }
        #expect(await lock.setEnabled(true))
        #expect(relay?.item.requiresBiometry == true)
        #expect(await lock.setEnabled(false) == false)
        #expect(relay?.item.requiresBiometry == false)
        #expect(relay?.data == identity.relayKey.seed)
    }

    @Test func theSwitchStaysOffWhenTheKeyCannotBeGuarded() async throws {
        let keychain = MockKeychain()
        keychain.refuseGatedWrites()
        let keys = PhoneKeyStore(backend: keychain, sharedAccessGroup: nil)
        _ = try keys.loadOrCreateIdentity()
        let auth = FakeAuthenticator()
        auth.answers = [true]
        let store = defaults()
        let lock = AppLock(defaults: store, authenticator: auth) { try keys.setConnectionKeyGated($0, authentication: $1) }
        #expect(await lock.setEnabled(true) == false)
        #expect(AppLock(defaults: store, authenticator: auth, gateKey: { _, _ in }).isEnabled == false)
    }

    @Test func itHidesTheScreenWhileInactiveAndLocksOnlyInTheBackground() async {
        let auth = FakeAuthenticator()
        let lock = AppLock(defaults: defaults(), authenticator: auth, gateKey: { _, _ in })
        lock.appDidBecomeInactive()
        #expect(!lock.isCovered)
        auth.answers = [true]
        _ = await lock.setEnabled(true)
        // Control Center, the app switcher: hidden, and back with no question.
        lock.appDidBecomeInactive()
        #expect(lock.isCovered && !lock.isLocked)
        lock.appDidBecomeActive()
        #expect(!lock.isCovered && !lock.isLocked)
        lock.appDidBecomeInactive()
        lock.appDidEnterBackground()
        #expect(lock.isCovered && lock.isLocked && lock.authentication == nil)
    }

    @Test func comingBackAsksOnceAndADismissedPromptDoesNotAskAgainByItself() async {
        let auth = FakeAuthenticator()
        let lock = AppLock(defaults: defaults(), authenticator: auth, gateKey: { _, _ in })
        auth.answers = [true, false]
        _ = await lock.setEnabled(true)
        lock.appDidEnterBackground()
        await lock.unlockOnReturn()
        await lock.unlockOnReturn()
        #expect(auth.asked == 2 && lock.isLocked)
        lock.appDidEnterBackground()
        auth.answers = [true]
        await lock.unlockOnReturn()
        #expect(!lock.isLocked && lock.authentication != nil)
    }

    @Test func itAsksByItselfOnlyOnce() async throws {
        let auth = WaitingAuthenticator()
        let lock = AppLock(defaults: defaults(), authenticator: auth, gateKey: { _, _ in })
        let turning = Task { await lock.setEnabled(true) }
        try #require(await auth.isAsked(1))
        lock.appDidEnterBackground()
        lock.appDidBecomeActive()
        await lock.unlockOnReturn()
        auth.answer(1, passed: true)
        #expect(await turning.value)
        let unlocking = Task { await lock.unlock() }
        try #require(await auth.isAsked(2))
        auth.answer(2, passed: false)
        await unlocking.value
        let returning = Task { await lock.unlockOnReturn() }
        #expect(await auth.isAsked(3) == false)
        auth.answer(3, passed: false)
        await returning.value
        #expect(auth.asked == 2 && lock.isLocked)
        let again = Task { await lock.unlock() }
        try #require(await auth.isAsked(3))
        auth.answer(3, passed: true)
        await again.value
        #expect(!lock.isLocked)
    }

    @Test func itStaysLocked() async {
        let auth = WaitingAuthenticator()
        let store = defaults()
        store.set(true, forKey: "ordewell.requireFaceID")
        let lock = AppLock(defaults: store, authenticator: auth, gateKey: { _, _ in })
        let asking = Task { await lock.unlock() }
        #expect(await auth.isAsked(1))
        lock.appDidEnterBackground()
        auth.answer(1, passed: true)
        await asking.value
        #expect(lock.isLocked && lock.authentication == nil)
    }

    @Test func itAsksOnReturn() async throws {
        let auth = WaitingAuthenticator()
        let store = defaults()
        store.set(true, forKey: "ordewell.requireFaceID")
        let lock = AppLock(defaults: store, authenticator: auth, gateKey: { _, _ in })
        let first = Task { await lock.unlock() }
        #expect(await auth.isAsked(1))
        lock.appDidEnterBackground()
        lock.appDidBecomeActive()
        let second = Task { await lock.unlockOnReturn() }
        try #require(await auth.isAsked(2))
        auth.answer(1, passed: true)
        await first.value
        #expect(lock.isLocked)
        await lock.unlock()
        #expect(auth.asked == 2)
        auth.answer(2, passed: true)
        await second.value
        #expect(!lock.isLocked && lock.authentication != nil)
    }

    @Test func itIsOnAndLocked() async throws {
        let auth = WaitingAuthenticator()
        let store = defaults()
        let lock = AppLock(defaults: store, authenticator: auth, gateKey: { _, _ in })
        let turning = Task { await lock.setEnabled(true) }
        try #require(await auth.isAsked(1))
        lock.appDidEnterBackground()
        auth.answer(1, passed: true)
        #expect(await turning.value)
        #expect(lock.isEnabled && lock.isLocked && lock.authentication == nil)
        #expect(store.bool(forKey: "ordewell.requireFaceID"))
    }

    @Test func itIsOnAndLockedOnceTheKeyHasMoved() async throws {
        let auth = FakeAuthenticator()
        auth.answers = [true]
        let moving = WaitingAuthenticator()
        let lock = AppLock(defaults: defaults(), authenticator: auth) { _, _ in _ = await moving.authenticate(reason: "") }
        let turning = Task { await lock.setEnabled(true) }
        try #require(await moving.isAsked(1))
        lock.appDidEnterBackground()
        moving.answer(1, passed: true)
        #expect(await turning.value)
        #expect(lock.isEnabled && lock.isLocked && lock.authentication == nil)
    }

    @Test func itAsksOnReturnOnceTurnedOn() async throws {
        let auth = WaitingAuthenticator()
        let store = defaults()
        store.set(true, forKey: "ordewell.requireFaceID")
        let lock = AppLock(defaults: store, authenticator: auth, gateKey: { _, _ in })
        let opening = Task { await lock.unlockOnReturn() }
        try #require(await auth.isAsked(1))
        auth.answer(1, passed: true)
        await opening.value
        let turningOff = Task { await lock.setEnabled(false) }
        try #require(await auth.isAsked(2))
        auth.answer(2, passed: true)
        #expect(await turningOff.value == false)
        let turningOn = Task { await lock.setEnabled(true) }
        try #require(await auth.isAsked(3))
        lock.appDidEnterBackground()
        auth.answer(3, passed: true)
        #expect(await turningOn.value)
        let returning = Task { await lock.unlockOnReturn() }
        try #require(await auth.isAsked(4))
        auth.answer(4, passed: true)
        await returning.value
        #expect(!lock.isLocked && lock.authentication != nil)
    }

    @Test(arguments: [true, false])
    func turningItOffKeepsTheKeyAndTheSettingTogether(passed: Bool) async throws {
        let keychain = MockKeychain()
        let keys = PhoneKeyStore(backend: keychain, sharedAccessGroup: nil)
        _ = try keys.loadOrCreateIdentity(gated: true)
        let auth = WaitingAuthenticator()
        let store = defaults()
        store.set(true, forKey: "ordewell.requireFaceID")
        let lock = AppLock(defaults: store, authenticator: auth) { try keys.setConnectionKeyGated($0, authentication: $1) }
        let opening = Task { await lock.unlock() }
        try #require(await auth.isAsked(1))
        auth.answer(1, passed: true)
        await opening.value
        let turning = Task { await lock.setEnabled(false) }
        try #require(await auth.isAsked(2))
        lock.appDidEnterBackground()
        auth.answer(2, passed: passed)
        #expect(await turning.value == !passed)
        #expect(store.bool(forKey: "ordewell.requireFaceID") == !passed)
        #expect(keychain.items[PhoneKeyStore.relayAccount]?.item.requiresBiometry == !passed)
        let returning = Task { await lock.unlockOnReturn() }
        try #require(await auth.isAsked(3))
        auth.answer(3, passed: true)
        await returning.value
        #expect(!lock.isLocked)
    }

    @Test func theSettingChangesOneAtATime() async throws {
        let auth = WaitingAuthenticator()
        let store = defaults()
        store.set(true, forKey: "ordewell.requireFaceID")
        let lock = AppLock(defaults: store, authenticator: auth, gateKey: { _, _ in })
        let turning = Task { await lock.setEnabled(false) }
        try #require(await auth.isAsked(1))
        lock.appDidEnterBackground()
        let returning = Task { await lock.unlockOnReturn() }
        try #require(await auth.isAsked(2))
        auth.answer(2, passed: true)
        await returning.value
        #expect(!lock.isLocked)
        // One change of the setting at a time.
        #expect(await lock.setEnabled(false))
        #expect(auth.asked == 2)
        auth.answer(1, passed: true)
        #expect(await turning.value == false)
        #expect(!lock.isEnabled && !lock.isLocked)
    }
}
