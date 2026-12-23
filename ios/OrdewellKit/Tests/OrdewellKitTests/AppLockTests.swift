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
}
