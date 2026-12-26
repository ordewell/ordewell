// The photos and PDFs of messages not sent yet, ready to upload. They are held
// as the words beside them are (SessionDrafts): in memory alone, for as long
// as the app runs, by the session they were added in.
import Foundation

@MainActor
final class HeldFiles {
    /// Several messages' worth, and still little to the phone.
    static let most = 120 * 1024 * 1024

    private var held: [SessionDrafts.Place: [String: PreparedFile]] = [:]

    func file(_ id: String, in place: SessionDrafts.Place) -> PreparedFile? { held[place]?[id] }

    /// False when there is no room for it.
    func hold(_ file: PreparedFile, as id: String, in place: SessionDrafts.Place) -> Bool {
        let bytes = held.values.reduce(0) { $0 + $1.values.reduce(0) { $0 + $1.bytes.count } }
        guard bytes + file.bytes.count <= Self.most else { return false }
        held[place, default: [:]][id] = file
        return true
    }

    func drop(_ id: String, in place: SessionDrafts.Place) { held[place]?[id] = nil }

    func keep(only ids: Set<String>, in place: SessionDrafts.Place) { held[place] = held[place]?.filter { ids.contains($0.key) } }

    func forget(room: String) { held = held.filter { $0.key.room != room } }

    func keep(only rooms: Set<String>) { held = held.filter { rooms.contains($0.key.room) } }
}
