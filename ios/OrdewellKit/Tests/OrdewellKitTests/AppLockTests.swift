import Foundation
import Testing
@testable import OrdewellKit

private final class FakeAuthenticator: DeviceAuthenticator, @unchecked Sendable {
    var available = true
    var answers: [Bool] = []
    private(set) var asked = 0

    func biometryAvailable() -> Bool { available }

    func authenticate(reason: String) async -> Bool {
        asked += 1
        return answers.isEmpty ? false : answers.removeFirst()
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
        let lock = AppLock(defaults: defaults(), authenticator: auth)
        #expect(!lock.isEnabled && !lock.isLocked)
        lock.appDidEnterBackground()
        #expect(!lock.isLocked)
        #expect(auth.asked == 0)
    }

    @Test func turningItOnAsksForFaceIDFirst() async {
        let auth = FakeAuthenticator()
        let store = defaults()
        let lock = AppLock(defaults: store, authenticator: auth)
        auth.answers = [false]
        #expect(await lock.setEnabled(true) == false)
        #expect(!lock.isEnabled)
        auth.answers = [true]
        #expect(await lock.setEnabled(true) == true)
        #expect(lock.isEnabled && !lock.isLocked)
        // It persists: a new launch starts locked.
        let relaunched = AppLock(defaults: store, authenticator: auth)
        #expect(relaunched.isEnabled && relaunched.isLocked)
    }

    @Test func itCannotBeTurnedOnWithoutBiometrics() async {
        let auth = FakeAuthenticator()
        auth.available = false
        auth.answers = [true]
        let lock = AppLock(defaults: defaults(), authenticator: auth)
        #expect(!lock.isAvailable)
        #expect(await lock.setEnabled(true) == false)
        #expect(auth.asked == 0)
    }

    @Test func itLocksInTheBackgroundAndUnlocksOnlyOnSuccess() async {
        let auth = FakeAuthenticator()
        let lock = AppLock(defaults: defaults(), authenticator: auth)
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
        _ = await lock.setEnabled(false)
        lock.appDidEnterBackground()
        #expect(!lock.isLocked)
    }
}
