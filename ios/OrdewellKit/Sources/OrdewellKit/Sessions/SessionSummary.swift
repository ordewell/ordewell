// One session as the list shows it: the daemon's `SessionListEntry`, with the
// status words and order the Desktop app's Sessions sidebar uses, and what
// waits on the person first.
import Foundation

public enum SessionStatus: Equatable, Sendable {
    /// Something in it ended on a failure and waits on the person.
    case failed
    case needsYou
    /// With its counts when the computer sent both: "Running 3/" says nothing.
    case running(done: Int?, total: Int?)
    case planning
    /// At rest, in the word its saved status has.
    case resting(String)

    public var waitsOnYou: Bool { self == .failed || self == .needsYou }
    public var isLive: Bool { rank < 3 }
    /// Whether its word tells the person something. That a session was once started or saved does not.
    public var says: Bool { self != .resting("Started") && self != .resting("Saved") }

    fileprivate var rank: Int {
        switch self {
        case .failed, .needsYou: return 0
        case .running: return 1
        case .planning: return 2
        case .resting: return 3
        }
    }

    public var text: String {
        switch self {
        case .failed: return String(localized: "Failed")
        case .needsYou: return String(localized: "Needs you")
        case .running(let done?, let total?): return String(localized: "Running \(done)/\(total)")
        case .running: return String(localized: "Running")
        case .planning: return String(localized: "Planning")
        case .resting(let word): return word
        }
    }
}

public struct SessionSummary: Identifiable, Equatable, Sendable {
    public var ref: SessionRef
    public var goal: String
    public var status: SessionStatus
    public var taskCount: Int
    public var updatedAt: Date?

    /// Two folders may hold the same session's copy.
    public var id: SessionRef { ref }

    public var folder: String {
        ref.workspace.split(whereSeparator: { $0 == "/" || $0 == "\\" }).last.map(String.init) ?? ref.workspace
    }

    /// The rows of `GET /api/sessions`, or nil for an answer that is not that list.
    static func list(_ body: Data, workspace: String) -> [SessionSummary]? {
        guard let rows = (try? JSONSerialization.jsonObject(with: body)) as? [[String: Any]] else { return nil }
        var seen = Set<String>()
        return rows.compactMap { row in
            // A daemon from before one file per session can list an id twice.
            guard let id = row["id"] as? String, seen.insert(id).inserted else { return nil }
            let goal = (row["goal"] as? String).flatMap { $0.isEmpty ? nil : $0 } ?? id
            let taskCount = row["taskCount"] as? Int ?? 0
            return SessionSummary(
                ref: SessionRef(id: id, workspace: workspace), goal: goal, status: status(row, taskCount: taskCount), taskCount: taskCount,
                updatedAt: ((row["updatedAt"] ?? row["createdAt"]) as? String).flatMap(date)
            )
        }
    }

    /// What waits on the person first, then what is at work, then the rest; the newest first in each.
    static func ordered(_ rows: [SessionSummary]) -> [SessionSummary] {
        rows.sorted {
            if $0.status.rank != $1.status.rank { return $0.status.rank < $1.status.rank }
            let (a, b) = ($0.updatedAt ?? .distantPast, $1.updatedAt ?? .distantPast)
            return a == b ? $0.ref.id < $1.ref.id : a > b
        }
    }

    /// The row once nothing is heard of its computer: what it was doing may be over.
    var atRest: SessionSummary {
        var row = self
        if row.status.isLive { row.status = .resting(String(localized: "Last seen: \(row.status.text)")) }
        return row
    }

    private static func status(_ row: [String: Any], taskCount: Int) -> SessionStatus {
        if let waits = row["needsYou"] as? [String: Any], (waits["count"] as? Int ?? 0) > 0 {
            return waits["failed"] as? Bool == true ? .failed : .needsYou
        }
        if let run = row["run"] as? [String: Any], run["live"] as? Bool == true {
            guard let done = run["done"] as? Int, let total = run["total"] as? Int else { return .running(done: nil, total: nil) }
            return .running(done: done, total: total)
        }
        if (row["planner"] as? [String: Any])?["live"] as? Bool == true { return .planning }
        let saved = row["status"] as? String ?? ""
        if saved == "draft" && taskCount == 0 { return .resting(String(localized: "No plan yet")) }
        return .resting(words[saved] ?? String(localized: "Saved"))
    }

    private static let words = [
        "planning": String(localized: "Planning"), "draft": String(localized: "Draft"), "approved": String(localized: "Started"), "running": String(localized: "Running"),
        "completed": String(localized: "Settled"), "settled": String(localized: "Settled"), "failed": String(localized: "Failed"), "rejected": String(localized: "Rejected"),
    ]

    private static func date(_ text: String) -> Date? {
        (try? Date(text, strategy: .iso8601.year().month().day().time(includingFractionalSeconds: true)))
            ?? (try? Date(text, strategy: .iso8601))
    }
}
