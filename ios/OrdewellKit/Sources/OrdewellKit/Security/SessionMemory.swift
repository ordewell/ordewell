// What a session looked like when its page was last left, so that going back to
// it shows that at once and reads only what changed. In memory alone: nothing
// of a session is kept on the phone, so it goes when the app locks, when iOS
// asks for memory, and with the computer it is of.
import Combine
import Foundation

@MainActor
public final class SessionMemory: ObservableObject {
    /// In the page's own words, which nothing here reads, and what the page made of it will ask of its session first.
    struct Page: Equatable, Sendable {
        var text: String
        var ask: [String: String]
    }

    struct Place: Hashable {
        var room: String
        var session: String
    }

    /// Of one session, and of all together: a plan of a thousand tasks is some two megabytes.
    static let mostOfOne = 8 << 20
    static let mostOfAll = 24 << 20

    private var held: [Place: Page] = [:]
    /// The session left longest ago first.
    private var order: [Place] = []
    /// Counts what emptied it, so a page that was still being asked then adds nothing after.
    private(set) var emptied = 0
    private var isLocked = false
    /// The computers it may be of; every one until it is told.
    private var rooms: Set<String>?

    public init() {}

    subscript(_ place: Place) -> Page? { held[place] }

    /// `asked`: how often this had been emptied when the page was asked for it.
    func keep(_ page: Page, for place: Place, asked: Int) {
        guard asked == emptied, !isLocked, rooms?.contains(place.room) ?? true else { return }
        drop(place)
        guard page.text.utf8.count <= Self.mostOfOne else { return }
        held[place] = page
        order.append(place)
        while held.values.reduce(0, { $0 + $1.text.utf8.count }) > Self.mostOfAll, let oldest = order.first { drop(oldest) }
    }

    func drop(_ place: Place) {
        held[place] = nil
        order.removeAll { $0 == place }
    }

    /// The app locks, and holds nothing of a session until it is unlocked, nor takes any: a page may still go meanwhile.
    public func lock() {
        isLocked = true
        empty()
    }

    public func unlock() {
        isLocked = false
    }

    /// Lets go of all of it: iOS wants the memory.
    public func empty() {
        emptied += 1
        held = [:]
        order = []
    }

    /// Lets go of what is of one computer.
    public func forget(room: String) {
        emptied += 1
        held = held.filter { $0.key.room != room }
        order.removeAll { $0.room == room }
    }

    /// Lets go of what is of every other computer.
    public func keep(only rooms: some Sequence<String>) {
        let rooms = Set(rooms)
        self.rooms = rooms
        emptied += 1
        held = held.filter { rooms.contains($0.key.room) }
        order.removeAll { !rooms.contains($0.room) }
    }
}
