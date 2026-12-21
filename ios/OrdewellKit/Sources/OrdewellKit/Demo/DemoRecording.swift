// Demo mode: a recorded sample session the app plays with no computer, so
// the app can be tried, and reviewed, before anything is paired.
import Foundation

public struct DemoRecording: Decodable, Equatable, Sendable {
    public struct Computer: Decodable, Equatable, Sendable {
        public let name: String
    }

    public enum TaskStatus: String, Decodable, Equatable, Sendable {
        case todo
        case running
        case awaiting
        case done
        case failed
    }

    public struct Task: Decodable, Equatable, Identifiable, Sendable {
        public let order: Int
        public let title: String
        public let runner: String
        public var status: TaskStatus

        public var id: Int { order }
    }

    public enum EventKind: String, Decodable, Equatable, Sendable {
        /// What the person typed.
        case user
        /// What the planner said.
        case planner
        /// A task's progress.
        case task
        /// A question that waits on the person.
        case needsYou = "needs-you"
    }

    public struct Event: Decodable, Equatable, Identifiable, Sendable {
        /// Seconds from the start of the playback.
        public let at: Double
        public let kind: EventKind
        public let text: String
        /// The task this event is about, by order.
        public let task: Int?
        /// That task's status from this event on.
        public let status: TaskStatus?

        public var id: String { "\(at)-\(kind.rawValue)-\(task ?? 0)" }
    }

    public struct Session: Decodable, Equatable, Identifiable, Sendable {
        public let id: String
        public let title: String
        public let goal: String
        public let workspace: String
        public let tasks: [Task]
        public let events: [Event]
    }

    public let v: Int
    public let computer: Computer
    public let sessions: [Session]

    public enum LoadError: Error, Equatable {
        case missing
        case unsupportedVersion(Int)
    }

    public static func decode(_ data: Data) throws -> DemoRecording {
        let recording = try JSONDecoder().decode(DemoRecording.self, from: data)
        guard recording.v == 1 else { throw LoadError.unsupportedVersion(recording.v) }
        return recording
    }

    /// The recording bundled with OrdewellKit.
    public static func bundled() throws -> DemoRecording {
        guard let url = Bundle.module.url(forResource: "demo-recording", withExtension: "json") else { throw LoadError.missing }
        return try decode(Data(contentsOf: url))
    }
}

/// What a session shows `elapsed` seconds into its playback.
public struct DemoPlayer: Sendable {
    public let session: DemoRecording.Session

    public init(session: DemoRecording.Session) {
        self.session = session
    }

    public var duration: Double { session.events.last?.at ?? 0 }

    public func visibleEvents(at elapsed: Double) -> [DemoRecording.Event] {
        session.events.filter { $0.at <= elapsed }
    }

    public func tasks(at elapsed: Double) -> [DemoRecording.Task] {
        var tasks = session.tasks
        for event in visibleEvents(at: elapsed) {
            guard let order = event.task, let status = event.status,
                  let index = tasks.firstIndex(where: { $0.order == order }) else { continue }
            tasks[index].status = status
        }
        return tasks
    }

    public func isFinished(at elapsed: Double) -> Bool {
        elapsed >= duration
    }
}
