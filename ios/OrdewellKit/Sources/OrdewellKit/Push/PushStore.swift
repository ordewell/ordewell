// What push keeps in the Keychain (ADR-0088, "Push"), each item written by one
// side alone, so the app and its extension never undo each other's words: the
// app writes who may notify it, the extension what it saw. The credentials are
// the app's own, and no extension can read them.
import Foundation

/// What the extension leaves for the app and for its own next run.
struct PushMarks: Codable, Equatable, Sendable {
    /// The `ts` of each notice shown, by its id.
    var seen: [String: Int] = [:]
    /// How many notices did not open with the keys at hand. A credential made at another count may be a stranger's to use.
    var unopened = 0
}

/// A credential of this phone's, and what it was made with.
struct PushCredential: Codable, Equatable, Sendable {
    var value: String
    var token: String
    var environment: String
    var madeAt: Date
    /// `PushMarks.unopened` then.
    var unopened: Int
}

struct PushCredentials: Codable, Equatable, Sendable {
    struct Computer: Codable, Equatable, Sendable {
        /// The one the computer is known to hold.
        var held: PushCredential?
        /// One it may not have yet: handed over again, not made anew.
        var next: PushCredential?
    }

    /// By room.
    var computers: [String: Computer] = [:]
    /// Still to be taken back at the endpoint.
    var retiring: [String] = []
    /// The rooms still to be told to forget theirs.
    var forgetting: Set<String> = []

    var isEmpty: Bool { self == PushCredentials() }
}

public struct PushStore: Sendable {
    private let backend: KeychainBackend
    private let sharedAccessGroup: String?

    /// The group is `PhoneKeyStore`'s.
    public init(backend: KeychainBackend = SystemKeychain(), sharedAccessGroup: String?) {
        self.backend = backend
        self.sharedAccessGroup = sharedAccessGroup
    }

    private func item(_ account: String, shared: Bool) -> KeychainItem {
        KeychainItem(
            service: PhoneKeyStore.service, account: account, accessGroup: shared ? sharedAccessGroup : nil,
            accessibility: .afterFirstUnlockThisDeviceOnly, requiresBiometry: false
        )
    }

    private var keysItem: KeychainItem { item("push-keys", shared: true) }
    private var marksItem: KeychainItem { item("push-marks", shared: true) }
    private var credentialsItem: KeychainItem { item("push-credentials", shared: false) }

    private func read<Value: Decodable>(_ type: Value.Type, _ item: KeychainItem) throws -> Value? {
        try backend.read(item, authentication: nil).flatMap { try? JSONDecoder().decode(type, from: $0) }
    }

    private func write(_ value: some Encodable, _ item: KeychainItem) throws {
        try backend.write(JSONEncoder().encode(value), as: item)
    }

    func noiseKey() throws -> Data? { try backend.read(PhoneKeyStore.noiseItem(sharedAccessGroup: sharedAccessGroup), authentication: nil) }

    func keys() throws -> PushKeys? { try read(PushKeys.self, keysItem) }
    func write(_ keys: PushKeys) throws { try write(keys, keysItem) }

    /// Whether a notice may say what it is about. Nothing is there to change before the first pairing.
    func setHides(_ hides: Bool) throws {
        guard var keys = try keys(), keys.hides != hides else { return }
        keys.hides = hides
        try write(keys)
    }

    func marks() -> PushMarks { (try? read(PushMarks.self, marksItem)) ?? PushMarks() }
    func write(_ marks: PushMarks) throws { try write(marks, marksItem) }

    func credentials() throws -> PushCredentials { try read(PushCredentials.self, credentialsItem) ?? PushCredentials() }
    func write(_ credentials: PushCredentials) throws { try write(credentials, credentialsItem) }

    /// With the phone's keys: what is here is of no use to the next ones.
    func deleteAll() throws {
        for item in [keysItem, marksItem, credentialsItem] { try backend.delete(item) }
    }
}
