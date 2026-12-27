// The phone's private keys in the Keychain (ADR-0088, "Keys"), each stored
// for who must read it and when:
//
// - The Noise static key decrypts pushes as well as making handshakes. The
//   Notification Service Extension opens a push while the phone may be
//   locked, with no one to ask for Face ID, so it is readable after first
//   unlock, never leaves this device, is never biometry-gated, and lives in an
//   access group the extension can share.
// - The relay key signs every connect, so it gates the connection. It stays in
//   the app's own group, readable only while unlocked, and can be Face ID-gated.
//   It is stored with no access group, so it goes to the app's default group:
//   the first one its keychain-access-groups lists, which ios/project.yml keeps
//   as the app's own ($(AppIdentifierPrefix)ai.ordewell.app), ahead of the
//   shared one.
import Foundation
import LocalAuthentication
import Security

public enum KeyAccessibility: Equatable, Sendable {
    case whenUnlockedThisDeviceOnly
    case afterFirstUnlockThisDeviceOnly
}

/// One generic-password item, and how it is protected.
public struct KeychainItem: Equatable, Sendable {
    public var service: String
    public var account: String
    /// nil for the app's default group: the first in its keychain-access-groups.
    public var accessGroup: String?
    public var accessibility: KeyAccessibility
    /// Reading it asks for Face ID (or Touch ID) on the current enrolment.
    public var requiresBiometry: Bool
}

/// Where items are kept: the system Keychain in the app, a mock in tests.
public protocol KeychainBackend: Sendable {
    /// Adds the item, or replaces it and its protection.
    func write(_ data: Data, as item: KeychainItem) throws
    /// nil when there is no such item. `authentication` is a Face ID check the
    /// person has just passed, so that a gated item does not ask again.
    func read(_ item: KeychainItem, authentication: DeviceAuthentication?) throws -> Data?
    func delete(_ item: KeychainItem) throws
}

public enum KeyStoreError: Error, Equatable, Sendable {
    case keychain(OSStatus)
    /// A stored key that is not a key: refused, never silently replaced, so
    /// a paired computer is not lost to a read error.
    case damaged(String)
    /// The keys the paired computers know are gone, or one of the two is.
    /// iOS deletes a Face ID-gated key when a face is added or removed, and
    /// moves neither key to a new phone. New keys would be a new phone to
    /// every computer, so they are made only when the person says so.
    case lost
}

public struct PhoneKeyStore: Sendable {
    public static let service = "ai.ordewell.e2e"
    static let noiseAccount = "noise-static"
    static let relayAccount = "relay-signing"

    private let backend: KeychainBackend
    private let sharedAccessGroup: String?

    /// `sharedAccessGroup` is the team-prefixed group the app and its
    /// Notification Service Extension both list in `keychain-access-groups`.
    public init(backend: KeychainBackend = SystemKeychain(), sharedAccessGroup: String?) {
        self.backend = backend
        self.sharedAccessGroup = sharedAccessGroup
    }

    private var noiseItem: KeychainItem { Self.noiseItem(sharedAccessGroup: sharedAccessGroup) }

    static func noiseItem(sharedAccessGroup: String?) -> KeychainItem {
        KeychainItem(
            service: service, account: noiseAccount, accessGroup: sharedAccessGroup,
            accessibility: .afterFirstUnlockThisDeviceOnly, requiresBiometry: false
        )
    }

    private func relayItem(gated: Bool) -> KeychainItem {
        KeychainItem(
            service: Self.service, account: Self.relayAccount, accessGroup: nil, accessibility: .whenUnlockedThisDeviceOnly,
            requiresBiometry: gated
        )
    }

    /// The stored identity, or nil before the first pairing.
    public func identity(authentication: DeviceAuthentication? = nil) throws -> PhoneIdentity? {
        let noise = try backend.read(noiseItem, authentication: nil)
        let seed = try backend.read(relayItem(gated: false), authentication: authentication)
        if noise == nil && seed == nil { return nil }
        guard let noise, let seed else { throw KeyStoreError.lost }
        guard noise.count == 32 else { throw KeyStoreError.damaged("the Noise key is \(noise.count) bytes") }
        guard seed.count == 32 else { throw KeyStoreError.damaged("the relay key is \(seed.count) bytes") }
        return try PhoneIdentity(noisePrivateKey: noise, relayKey: RelayKey(seed: seed))
    }

    /// The stored identity, or a new one when neither key is there. One
    /// missing is `lost`, never replaced: the other is still what the paired
    /// computers know. `gated` is how a new relay key is stored.
    public func loadOrCreateIdentity(gated: Bool = false, authentication: DeviceAuthentication? = nil) throws -> PhoneIdentity {
        if let identity = try identity(authentication: authentication) { return identity }
        let identity = PhoneIdentity.generate()
        try backend.write(identity.noisePrivateKey, as: noiseItem)
        do {
            try backend.write(identity.relayKey.seed, as: relayItem(gated: gated))
        } catch {
            // Half an identity would read as a lost one.
            try? backend.delete(noiseItem)
            throw error
        }
        return identity
    }

    /// Re-stores the relay key with or without Face ID. Reading it to move it
    /// asks for Face ID once if it is gated now.
    public func setConnectionKeyGated(_ gated: Bool, authentication: DeviceAuthentication? = nil) throws {
        guard let seed = try backend.read(relayItem(gated: !gated), authentication: authentication) else { return }
        do {
            try backend.write(seed, as: relayItem(gated: gated))
        } catch {
            // A write replaces: put the key back as it was before saying it failed.
            try backend.write(seed, as: relayItem(gated: !gated))
            throw error
        }
    }

    /// The same, with what a notice may say outside the app changed beside it.
    /// It says less before the lock is on, and more only once it is off.
    public func setConnectionKeyGated(_ gated: Bool, authentication: DeviceAuthentication? = nil, notices: PushStore) throws {
        if gated { try notices.setHides(true) }
        do {
            try setConnectionKeyGated(gated, authentication: authentication)
        } catch {
            if gated { try? notices.setHides(false) }
            throw error
        }
        if !gated { try? notices.setHides(false) }
    }

    public func deleteIdentity() throws {
        try backend.delete(noiseItem)
        try backend.delete(relayItem(gated: false))
    }
}

/// The system Keychain, data-protection style on every platform.
public struct SystemKeychain: KeychainBackend {
    public init() {}

    /// The attributes an item is added with.
    static func attributes(for item: KeychainItem) throws -> [String: Any] {
        var attributes = query(for: item)
        let accessible = item.accessibility == .afterFirstUnlockThisDeviceOnly
            ? kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly : kSecAttrAccessibleWhenUnlockedThisDeviceOnly
        if item.requiresBiometry {
            var error: Unmanaged<CFError>?
            guard let control = SecAccessControlCreateWithFlags(nil, accessible, .biometryCurrentSet, &error) else {
                throw KeyStoreError.keychain(errSecParam)
            }
            attributes[kSecAttrAccessControl as String] = control
        } else {
            attributes[kSecAttrAccessible as String] = accessible
        }
        return attributes
    }

    private static func query(for item: KeychainItem) -> [String: Any] {
        var query: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: item.service,
            kSecAttrAccount as String: item.account,
            kSecAttrSynchronizable as String: false,
            kSecUseDataProtectionKeychain as String: true,
        ]
        if let group = item.accessGroup { query[kSecAttrAccessGroup as String] = group }
        return query
    }

    public func write(_ data: Data, as item: KeychainItem) throws {
        // Protection cannot be updated in place: delete, then add.
        try delete(item)
        var attributes = try Self.attributes(for: item)
        attributes[kSecValueData as String] = data
        let status = SecItemAdd(attributes as CFDictionary, nil)
        guard status == errSecSuccess else { throw KeyStoreError.keychain(status) }
    }

    public func read(_ item: KeychainItem, authentication: DeviceAuthentication?) throws -> Data? {
        var query = Self.query(for: item)
        query[kSecReturnData as String] = true
        query[kSecMatchLimit as String] = kSecMatchLimitOne
        let context = authentication?.context ?? LAContext()
        context.localizedReason = String(localized: "Unlock your Ordewell keys")
        query[kSecUseAuthenticationContext as String] = context
        var result: CFTypeRef?
        let status = SecItemCopyMatching(query as CFDictionary, &result)
        if status == errSecItemNotFound { return nil }
        guard status == errSecSuccess, let data = result as? Data else { throw KeyStoreError.keychain(status) }
        return data
    }

    public func delete(_ item: KeychainItem) throws {
        let status = SecItemDelete(Self.query(for: item) as CFDictionary)
        guard status == errSecSuccess || status == errSecItemNotFound else { throw KeyStoreError.keychain(status) }
    }
}
