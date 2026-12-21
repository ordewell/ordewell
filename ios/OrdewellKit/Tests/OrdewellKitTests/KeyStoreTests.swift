import Foundation
import Security
import Testing
@testable import OrdewellKit

/// A keychain in memory that records how each item was stored.
private final class MockKeychain: KeychainBackend, @unchecked Sendable {
    private(set) var items: [String: (item: KeychainItem, data: Data)] = [:]
    private(set) var deletes: [String] = []

    func write(_ data: Data, as item: KeychainItem) throws {
        items[item.account] = (item, data)
    }

    func read(_ item: KeychainItem) throws -> Data? {
        guard let stored = items[item.account], stored.item.accessGroup == item.accessGroup else { return nil }
        return stored.data
    }

    func delete(_ item: KeychainItem) throws {
        deletes.append(item.account)
        items[item.account] = nil
    }
}

@Suite("the phone's keys in the Keychain")
struct KeyStoreTests {
    private let group = "TEAMID.ai.ordewell.shared"

    @Test func aNewIdentityIsMadeOnceAndReadBack() throws {
        let keychain = MockKeychain()
        let store = PhoneKeyStore(backend: keychain, sharedAccessGroup: group)
        #expect(try store.identity() == nil)
        let made = try store.loadOrCreateIdentity()
        let again = try store.loadOrCreateIdentity()
        #expect(again.noisePrivateKey == made.noisePrivateKey)
        #expect(again.relayKey.seed == made.relayKey.seed)
        #expect(keychain.items.count == 2)
    }

    @Test func thePushDecryptionKeyIsReadableAfterFirstUnlockByTheExtensionsGroup() throws {
        let keychain = MockKeychain()
        let identity = try PhoneKeyStore(backend: keychain, sharedAccessGroup: group).loadOrCreateIdentity()
        let noise = try #require(keychain.items[PhoneKeyStore.noiseAccount])
        #expect(noise.data == identity.noisePrivateKey)
        #expect(noise.item.accessibility == .afterFirstUnlockThisDeviceOnly)
        #expect(noise.item.accessGroup == group)
        #expect(noise.item.requiresBiometry == false)
        #expect(noise.item.service == PhoneKeyStore.service)
    }

    @Test func theConnectionKeyStaysInTheAppAndCanBeFaceIDGated() throws {
        let keychain = MockKeychain()
        let store = PhoneKeyStore(backend: keychain, sharedAccessGroup: group)
        let identity = try store.loadOrCreateIdentity()
        var relay = try #require(keychain.items[PhoneKeyStore.relayAccount])
        #expect(relay.data == identity.relayKey.seed)
        #expect(relay.item.accessibility == .whenUnlockedThisDeviceOnly)
        #expect(relay.item.accessGroup == nil)
        #expect(relay.item.requiresBiometry == false)

        try store.setConnectionKeyGated(true)
        relay = try #require(keychain.items[PhoneKeyStore.relayAccount])
        #expect(relay.item.requiresBiometry == true)
        #expect(relay.data == identity.relayKey.seed)
        // The push key is never gated: the extension reads it with no one to ask.
        #expect(keychain.items[PhoneKeyStore.noiseAccount]?.item.requiresBiometry == false)

        try store.setConnectionKeyGated(false)
        #expect(keychain.items[PhoneKeyStore.relayAccount]?.item.requiresBiometry == false)
    }

    /// The relay key is stored with no access group, and an item stored with
    /// none goes to the first group the app's keychain-access-groups lists
    /// (Apple, "Sharing access to keychain items among a collection of apps").
    /// So the app's own group must come first, ahead of the extension's shared
    /// one. Read in place from ios/project.yml, which makes the entitlements.
    @Test func theAppsOwnGroupIsItsDefaultKeychainGroup() throws {
        let yaml = String(decoding: try Fixtures.data("ios/project.yml"), as: UTF8.self)
        let lines = yaml.split(separator: "\n").map { $0.trimmingCharacters(in: .whitespaces) }
        let start = try #require(lines.firstIndex(of: "keychain-access-groups:"))
        let groups = lines[(start + 1)...].prefix { $0.hasPrefix("- ") }.map { String($0.dropFirst(2)) }
        #expect(groups.first == "$(AppIdentifierPrefix)ai.ordewell.app")
        #expect(groups.contains("$(AppIdentifierPrefix)ai.ordewell.shared"))
        #expect(yaml.contains("PRODUCT_BUNDLE_IDENTIFIER: ai.ordewell.app\n"))
    }

    @Test func forgettingTheIdentityDeletesBothKeys() throws {
        let keychain = MockKeychain()
        let store = PhoneKeyStore(backend: keychain, sharedAccessGroup: group)
        _ = try store.loadOrCreateIdentity()
        try store.deleteIdentity()
        #expect(keychain.items.isEmpty)
        #expect(Set(keychain.deletes) == [PhoneKeyStore.noiseAccount, PhoneKeyStore.relayAccount])
    }

    @Test func aDamagedKeyIsRefusedNotReplaced() throws {
        let keychain = MockKeychain()
        let store = PhoneKeyStore(backend: keychain, sharedAccessGroup: group)
        _ = try store.loadOrCreateIdentity()
        try keychain.write(Data([1, 2, 3]), as: keychain.items[PhoneKeyStore.noiseAccount]!.item)
        #expect(throws: (any Error).self) { try store.identity() }
    }

    @Test func theSystemKeychainQuerySaysWhatTheItemAsks() throws {
        let push = KeychainItem(
            service: PhoneKeyStore.service, account: "a", accessGroup: group, accessibility: .afterFirstUnlockThisDeviceOnly,
            requiresBiometry: false
        )
        let attributes = try SystemKeychain.attributes(for: push)
        #expect(attributes[kSecClass as String] as? String == kSecClassGenericPassword as String)
        #expect(attributes[kSecAttrService as String] as? String == PhoneKeyStore.service)
        #expect(attributes[kSecAttrAccessGroup as String] as? String == group)
        #expect(attributes[kSecAttrAccessible as String] as? String == kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly as String)
        #expect(attributes[kSecAttrAccessControl as String] == nil)
        #expect(attributes[kSecAttrSynchronizable as String] as? Bool == false)

        let gated = KeychainItem(
            service: PhoneKeyStore.service, account: "b", accessGroup: nil, accessibility: .whenUnlockedThisDeviceOnly,
            requiresBiometry: true
        )
        let gatedAttributes = try SystemKeychain.attributes(for: gated)
        #expect(gatedAttributes[kSecAttrAccessControl as String] != nil)
        #expect(gatedAttributes[kSecAttrAccessible as String] == nil)
        #expect(gatedAttributes[kSecAttrAccessGroup as String] == nil)
    }
}
