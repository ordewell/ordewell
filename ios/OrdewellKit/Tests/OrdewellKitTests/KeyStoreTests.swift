import Foundation
import Security
import Testing
@testable import OrdewellKit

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
        #expect(groups.first == "$(AppIdentifierPrefix)$(PRODUCT_BUNDLE_IDENTIFIER)")
        #expect(groups.contains("$(AppIdentifierPrefix)$(PRODUCT_BUNDLE_IDENTIFIER).shared"))
        // The group the app asks for is the one it is entitled to.
        #expect(yaml.contains("OrdewellSharedKeychainGroup: $(AppIdentifierPrefix)$(PRODUCT_BUNDLE_IDENTIFIER).shared\n"))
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

    @Test(arguments: [PhoneKeyStore.noiseAccount, PhoneKeyStore.relayAccount])
    func oneMissingKeyIsReportedAndTheOtherIsKept(missing: String) throws {
        let keychain = MockKeychain()
        let store = PhoneKeyStore(backend: keychain, sharedAccessGroup: group)
        _ = try store.loadOrCreateIdentity()
        try keychain.delete(keychain.items[missing]!.item)
        let kept = keychain.items.mapValues(\.data)
        #expect(throws: KeyStoreError.lost) { try store.loadOrCreateIdentity() }
        #expect(keychain.items.mapValues(\.data) == kept)
    }

    @Test func aNewFaceTakesTheGatedKeyAndTheAppMakesNoOtherByItself() throws {
        let keychain = MockKeychain()
        let store = PhoneKeyStore(backend: keychain, sharedAccessGroup: group)
        let identity = try store.loadOrCreateIdentity(gated: true)
        #expect(keychain.items[PhoneKeyStore.relayAccount]?.item.requiresBiometry == true)
        keychain.enrolAnotherFace()
        #expect(throws: KeyStoreError.lost) { try store.loadOrCreateIdentity(gated: true) }
        #expect(keychain.items[PhoneKeyStore.noiseAccount]?.data == identity.noisePrivateKey)
    }

    @Test func aKeyThatCannotBeGatedIsPutBack() throws {
        let keychain = MockKeychain()
        let store = PhoneKeyStore(backend: keychain, sharedAccessGroup: group)
        let identity = try store.loadOrCreateIdentity()
        keychain.refuseGatedWrites()
        #expect(throws: (any Error).self) { try store.setConnectionKeyGated(true) }
        let relay = try #require(keychain.items[PhoneKeyStore.relayAccount])
        #expect(relay.data == identity.relayKey.seed && !relay.item.requiresBiometry)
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
