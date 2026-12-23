// The computers this phone has paired with. Only public keys and the relay
// URL live here, so a file in Application Support is enough; the private keys
// are in the Keychain (PhoneKeyStore).
import Foundation

@MainActor
public final class ComputerStore: ObservableObject {
    @Published public private(set) var computers: [PairedComputer] = []
    private let file: URL

    public init(file: URL) {
        self.file = file
        if let data = try? Data(contentsOf: file), let list = try? Self.decoder.decode([PairedComputer].self, from: data) {
            computers = list
        }
    }

    /// The store in the app's Application Support folder.
    public static func standard() -> ComputerStore {
        let folder = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask)[0]
        return ComputerStore(file: folder.appendingPathComponent("computers.json"))
    }

    /// Adds a computer, replacing one with the same room (a computer paired again).
    public func add(_ computer: PairedComputer) throws {
        var next = computers.filter { $0.room != computer.room }
        next.append(computer)
        try save(next)
    }

    public func remove(room: String) throws {
        try save(computers.filter { $0.room != room })
    }

    /// Notes that the computer removed this phone, or, with nil, that it may be asked again.
    public func setRemoved(room: String, at date: Date?) throws {
        guard let index = computers.firstIndex(where: { $0.room == room }), computers[index].removedAt != date else { return }
        var next = computers
        next[index].removedAt = date
        try save(next)
    }

    private func save(_ list: [PairedComputer]) throws {
        try FileManager.default.createDirectory(at: file.deletingLastPathComponent(), withIntermediateDirectories: true)
        try Self.encoder.encode(list).write(to: file, options: [.atomic, .completeFileProtectionUntilFirstUserAuthentication])
        computers = list
    }

    private static let encoder: JSONEncoder = {
        let encoder = JSONEncoder()
        encoder.dateEncodingStrategy = .iso8601
        return encoder
    }()

    private static let decoder: JSONDecoder = {
        let decoder = JSONDecoder()
        decoder.dateDecodingStrategy = .iso8601
        return decoder
    }()
}
