// The optional Face ID lock (Settings > Require Face ID): off by default; when
// on, the app opens locked and locks again whenever it leaves the foreground.
// A lost, unlocked phone drives every session on its computers (ADR-0088,
// threat model), so this is the person's second line after the passcode.
import Foundation
import LocalAuthentication

public protocol DeviceAuthenticator: Sendable {
    func biometryAvailable() -> Bool
    /// Asks for Face ID or Touch ID; true when the person passed.
    func authenticate(reason: String) async -> Bool
}

/// LocalAuthentication, biometrics only: a lock the passcode alone opens
/// would add nothing to the phone's own lock screen.
public struct BiometricAuthenticator: DeviceAuthenticator {
    public init() {}

    public func biometryAvailable() -> Bool {
        LAContext().canEvaluatePolicy(.deviceOwnerAuthenticationWithBiometrics, error: nil)
    }

    public func authenticate(reason: String) async -> Bool {
        let context = LAContext()
        return (try? await context.evaluatePolicy(.deviceOwnerAuthenticationWithBiometrics, localizedReason: reason)) ?? false
    }
}

@MainActor
public final class AppLock: ObservableObject {
    static let key = "ordewell.requireFaceID"

    @Published public private(set) var isEnabled: Bool
    @Published public private(set) var isLocked: Bool

    private let defaults: UserDefaults
    private let authenticator: DeviceAuthenticator

    public init(defaults: UserDefaults = .standard, authenticator: DeviceAuthenticator = BiometricAuthenticator()) {
        self.defaults = defaults
        self.authenticator = authenticator
        let enabled = defaults.bool(forKey: Self.key)
        isEnabled = enabled
        isLocked = enabled
    }

    public var isAvailable: Bool { authenticator.biometryAvailable() }

    /// Turning the lock on asks for Face ID first, so it cannot lock out
    /// someone whose Face ID does not work. Returns the setting it ended with.
    @discardableResult
    public func setEnabled(_ enabled: Bool) async -> Bool {
        if enabled {
            guard isAvailable, await authenticator.authenticate(reason: "Turn on the Face ID lock") else { return isEnabled }
        }
        isEnabled = enabled
        isLocked = false
        defaults.set(enabled, forKey: Self.key)
        return isEnabled
    }

    public func appDidEnterBackground() {
        if isEnabled { isLocked = true }
    }

    public func unlock() async {
        guard isLocked else { return }
        if await authenticator.authenticate(reason: "Unlock Ordewell") { isLocked = false }
    }
}
