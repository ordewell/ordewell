// What was typed in a session's page and not sent. The page goes with its
// screen, so its words are held here, in memory alone and for as long as the
// app runs: going back to the list loses none of them.
import Combine
import Foundation

@MainActor
public final class SessionDrafts: ObservableObject {
    /// A session of a computer, or with no id the one still to be started there.
    struct Place: Hashable {
        var room: String
        var session: String?
    }

    /// In the page's own words, which nothing here reads.
    private var held: [Place: String] = [:]
    /// The files those words are to be sent with.
    let files = HeldFiles()

    public init() {}

    subscript(_ place: Place) -> String? {
        get { held[place] }
        set { held[place] = newValue?.isEmpty == false ? newValue : nil }
    }

    /// Lets go of what was typed for one computer.
    public func forget(room: String) {
        held = held.filter { $0.key.room != room }
        files.forget(room: room)
    }

    /// Lets go of what was typed for every other computer.
    public func keep(only rooms: some Sequence<String>) {
        let rooms = Set(rooms)
        held = held.filter { rooms.contains($0.key.room) }
        files.keep(only: rooms)
    }
}
