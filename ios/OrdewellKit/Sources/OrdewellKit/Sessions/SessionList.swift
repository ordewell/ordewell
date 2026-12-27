// The sessions of one paired computer, from every folder it knows, kept fresh
// while a screen shows them. The rows outlive the connection, in memory alone,
// so a list on screen when the computer goes away says what it last knew and
// when, and never that something is still at work.
import Combine
import Foundation

@MainActor
public final class SessionList: ObservableObject {
    @Published public private(set) var sessions: [SessionSummary] = []
    /// When the rows were last read whole; nil before the first time.
    @Published public private(set) var readAt: Date?
    /// Why the last read failed, while the computer is there.
    @Published public private(set) var problem: String?

    /// How soon folders with a session at work are read again, and how soon all are.
    static let liveSeconds = 5.0
    static let allSeconds = 30.0
    /// Reads at once: a computer may know dozens of folders.
    private static let atOnce = 4

    private let channel: ComputerChannel
    private let routes = SessionRoutes.bundled
    private let sleep: @Sendable (Double) async throws -> Void
    private var byFolder: [String: [SessionSummary]] = [:]
    private var showing = false
    private var loop: Task<Void, Never>?
    private var watch: AnyCancellable?

    public init(
        channel: ComputerChannel, sleep: @escaping @Sendable (Double) async throws -> Void = { try await Task.sleep(for: .seconds($0)) }
    ) {
        self.channel = channel
        self.sleep = sleep
        // The new value, before the property holds it: the next turn of the main actor reads it.
        watch = channel.$state.removeDuplicates().sink { [weak self] _ in Task { self?.connectionChanged() } }
    }

    /// A screen shows the list, or no longer does.
    public func setShowing(_ showing: Bool) {
        guard showing != self.showing else { return }
        self.showing = showing
        connectionChanged()
    }

    /// Reads every folder again now.
    public func refresh() async {
        guard channel.state == .open else { return }
        await readAll()
    }

    private func connectionChanged() {
        if channel.state != .open { byFolder = byFolder.mapValues { $0.map(\.atRest) }; publish() }
        guard showing, channel.state == .open else {
            loop?.cancel()
            loop = nil
            return
        }
        guard loop == nil else { return }
        loop = Task { [weak self, sleep] in
            while !Task.isCancelled {
                await self?.readAll()
                var waited = 0.0
                while waited < Self.allSeconds {
                    guard (try? await sleep(Self.liveSeconds)) != nil, !Task.isCancelled else { return }
                    waited += Self.liveSeconds
                    await self?.readLive()
                }
            }
        }
    }

    private func readAll() async {
        guard let request = routes.listRequest("workspaces.list"), let answer = await answer(request) else { return }
        guard let folders = ((try? JSONSerialization.jsonObject(with: answer)) as? [String: Any])?["workspaces"] as? [String] else {
            problem = String(localized: "The computer sent a list this app cannot read.")
            return
        }
        guard await read(folders) else { return }
        byFolder = byFolder.filter { folders.contains($0.key) }
        readAt = Date()
        problem = nil
        publish()
    }

    private func readLive() async {
        let live = byFolder.filter { $0.value.contains(where: \.status.isLive) }.keys.sorted()
        if !live.isEmpty, await read(live) { readAt = Date() }
    }

    /// Whether every folder answered. One whose list cannot be read keeps the rows it had.
    private func read(_ folders: [String]) async -> Bool {
        var next = folders.makeIterator()
        var whole = true
        await withTaskGroup(of: (String, Data?).self) { group in
            func add() {
                guard let folder = next.next(), let request = routes.listRequest("sessions.list", workspace: folder) else { return }
                group.addTask { (folder, await self.answer(request)) }
            }
            for _ in 0..<Self.atOnce { add() }
            for await (folder, body) in group {
                if let body, let rows = SessionSummary.list(body, workspace: folder) { byFolder[folder] = rows } else { whole = false }
                publish()
                add()
            }
        }
        return whole
    }

    private func answer(_ request: SessionRoutes.Request) async -> Data? {
        switch await channel.call(request.method, request.path) {
        case .answer(200, let body): return body
        case .answer(let status, let body):
            let said = ((try? JSONSerialization.jsonObject(with: body)) as? [String: Any])?["error"] as? String
            problem = said ?? String(localized: "The computer answered with an error (\(status)).")
            return nil
        // The link says why: it ended, or was never there.
        case .notMade, .unanswered: return nil
        }
    }

    private func publish() {
        let rows = SessionSummary.ordered(byFolder.values.flatMap { $0 })
        if rows != sessions { sessions = rows }
    }
}
