// The optional Face ID lock (Settings > Require Face ID): off by default; when
// on, the app opens locked and locks again whenever it goes to the background,
// and the key that signs connects is itself Face ID-gated (PhoneKeyStore).
// A lost, unlocked phone drives every session on its computers (ADR-0088,
// threat model), so this is the person's second line after the passcode.
import Foundation
import LocalAuthentication

/// A Face ID or Touch ID check the person passed. While it is kept, the
/// Keychain gives a gated key without asking again.
public struct DeviceAuthentication: @unchecked Sendable {
    let context: LAContext?
    /// Reading with it shows the person nothing.
    let isSilent: Bool

    public init(context: LAContext?) {
        self.init(context: context, isSilent: false)
    }

    private init(context: LAContext?, isSilent: Bool) {
        self.context = context
        self.isSilent = isSilent
    }

    /// None, and none is to be asked for: a gated key is then as good as not there.
    static var silent: DeviceAuthentication {
        let context = LAContext()
        context.interactionNotAllowed = true
        return DeviceAuthentication(context: context, isSilent: true)
    }
}

public protocol DeviceAuthenticator: Sendable {
    func biometryAvailable() -> Bool
    /// Asks for Face ID or Touch ID; nil when the person did not pass.
    func authenticate(reason: String) async -> DeviceAuthentication?
}

/// LocalAuthentication, biometrics only: a lock the passcode alone opens
/// would add nothing to the phone's own lock screen.
public struct BiometricAuthenticator: DeviceAuthenticator {
    public init() {}

    public func biometryAvailable() -> Bool {
        LAContext().canEvaluatePolicy(.deviceOwnerAuthenticationWithBiometrics, error: nil)
    }

    public func authenticate(reason: String) async -> DeviceAuthentication? {
        let context = LAContext()
        let passed = (try? await context.evaluatePolicy(.deviceOwnerAuthenticationWithBiometrics, localizedReason: reason)) ?? false
        return passed ? DeviceAuthentication(context: context) : nil
    }
}

@MainActor
public final class AppLock: ObservableObject {
    static let key = "ordewell.requireFaceID"

    /// Moves the connection key behind Face ID, or out from behind it.
    public typealias KeyGate = @Sendable (_ gated: Bool, DeviceAuthentication) async throws -> Void

    @Published public private(set) var isEnabled: Bool
    @Published public private(set) var isLocked: Bool
    /// Hides the screen while the app is inactive, as it is in the app
    /// switcher. Not locked: Control Center and Face ID's own prompt make it
    /// inactive too, and asking again after each would never end.
    @Published public private(set) var isCovered = false
    /// The check that unlocked the app, for the Keychain. Gone once it locks.
    public private(set) var authentication: DeviceAuthentication?

    private let defaults: UserDefaults
    private let authenticator: DeviceAuthenticator
    private let gateKey: KeyGate
    /// How often the app has left, so which visit to it this is. A check counts only for the visit it was asked in.
    private var visit = 0
    /// The visit whose question is open. One left open by an earlier visit does not keep this one from asking.
    private var askingIn: Int?
    /// The setting is being changed: one change at a time, whatever the visit.
    private var changing = false
    private var askedOnReturn = false

    public init(
        defaults: UserDefaults = .standard, authenticator: DeviceAuthenticator = BiometricAuthenticator(), gateKey: @escaping KeyGate
    ) {
        self.defaults = defaults
        self.authenticator = authenticator
        self.gateKey = gateKey
        let enabled = defaults.bool(forKey: Self.key)
        isEnabled = enabled
        isLocked = enabled
    }

    public var isAvailable: Bool { authenticator.biometryAvailable() }

    /// Either way asks for Face ID first: on, so it cannot lock out someone
    /// whose Face ID does not work, and off, since the key has to be read to be
    /// moved. The setting changes only once the key has. Returns the setting it
    /// ended with.
    @discardableResult
    public func setEnabled(_ enabled: Bool) async -> Bool {
        guard enabled != isEnabled, !changing, askingIn != visit, isAvailable else { return isEnabled }
        changing = true
        let askedIn = beginAsking()
        defer {
            changing = false
            endAsking(askedIn)
        }
        let reason = enabled ? "Turn on the lock" : "Turn off the lock"
        guard let passed = await authenticator.authenticate(reason: reason) else { return isEnabled }
        do {
            try await gateKey(enabled, passed)
        } catch {
            return isEnabled
        }
        let isSameVisit = askedIn == visit
        if enabled && !isSameVisit {
            isLocked = true
            askedOnReturn = false
        }
        isEnabled = enabled
        authentication = enabled && isSameVisit ? passed : nil
        defaults.set(enabled, forKey: Self.key)
        return isEnabled
    }

    public func appDidBecomeInactive() {
        isCovered = isEnabled
    }

    public func appDidBecomeActive() {
        isCovered = false
    }

    public func appDidEnterBackground() {
        visit += 1
        guard isEnabled else { return }
        isCovered = true
        isLocked = true
        askedOnReturn = false
        authentication = nil
    }

    /// Asks as the app comes back, once: a prompt the person dismissed also
    /// brings the app back, and the Unlock button is there for a second try.
    public func unlockOnReturn() async {
        guard isLocked, !askedOnReturn else { return }
        askedOnReturn = true
        await unlock()
    }

    public func unlock() async {
        guard isLocked, askingIn != visit else { return }
        let askedIn = beginAsking()
        defer { endAsking(askedIn) }
        guard let passed = await authenticator.authenticate(reason: "Unlock Ordewell"), askedIn == visit else { return }
        authentication = passed
        isLocked = false
    }

    private func beginAsking() -> Int {
        askingIn = visit
        return visit
    }

    private func endAsking(_ askedIn: Int) {
        if askingIn == askedIn { askingIn = nil }
    }

    /// Turns the lock off without Face ID. Only for starting over, once the
    /// keys it guarded are deleted.
    func reset() {
        isEnabled = false
        isLocked = false
        isCovered = false
        authentication = nil
        defaults.set(false, forKey: Self.key)
    }
}
