// The sessions of one paired computer, from every folder it knows, kept fresh
// while a screen shows them. The rows outlive the connection, in memory alone,
// so a list on screen when the computer goes away keeps each in its place, as it
// was last known: never that something is still at work, nor that it has ended.
import Combine
import Foundation

@MainActor
public final class SessionList: ObservableObject {
    @Published public private(set) var sessions: [SessionSummary] = []
    /// When the rows were last read whole; nil before the first time.
    @Published public private(set) var readAt: Date?
    /// Whether the rows are still to be read since the connection came, or was lost.
    @Published public private(set) var isCatchingUp = true
    /// Why the last read failed, while the computer is there.
    @Published public private(set) var problem: String?

    /// How soon folders with a session at work are read again, and how soon all are.
    static let liveSeconds = 5.0
    static let allSeconds = 30.0
    /// How long nothing of an answer may come before it is given up: a long list over a slow network takes as long as it
    /// takes while it still comes. Nothing else ends a call while the connection holds.
    static let answerSeconds = 60.0
    /// Reads at once: a computer may know dozens of folders.
    private static let atOnce = 4

    private let channel: ComputerChannel
    private let routes = SessionRoutes.bundled
    private let sleep: @Sendable (Double) async throws -> Void
    private let now: () -> Date
    private var byFolder: [String: [SessionSummary]] = [:]
    private var showing = false
    private var loops: [Task<Void, Never>] = []
    /// The folders whose answer is still out.
    private var asked: Set<String> = []
    private var watch: AnyCancellable?

    public init(
        channel: ComputerChannel, now: @escaping () -> Date = Date.init,
        sleep: @escaping @Sendable (Double) async throws -> Void = { try await Task.sleep(for: .seconds($0)) }
    ) {
        self.channel = channel
        self.sleep = sleep
        self.now = now
        // The new value, before the property holds it: the next turn of the main actor reads it.
        watch = channel.$state.removeDuplicates().sink { [weak self] _ in Task { self?.connectionChanged() } }
    }

    /// A screen shows the list, or no longer does.
    public func setShowing(_ showing: Bool) {
        guard showing != self.showing else { return }
        self.showing = showing
        // Nobody read them while another screen was over the list.
        if showing, let readAt, now().timeIntervalSince(readAt) > Self.allSeconds { outdate() }
        connectionChanged()
    }

    /// Reads every folder again now.
    public func refresh() async {
        guard channel.state == .open else { return }
        await readAll()
    }

    private func connectionChanged() {
        if channel.state != .open { outdate() }
        guard showing, channel.state == .open else {
            for loop in loops { loop.cancel() }
            loops = []
            return
        }
        guard loops.isEmpty else { return }
        // Apart, so that a folder slow to answer does not keep the others from being read.
        loops = [
            Task { [weak self, sleep] in
                while !Task.isCancelled {
                    await self?.readAll()
                    guard (try? await sleep(Self.allSeconds)) != nil else { return }
                }
            },
            Task { [weak self, sleep] in
                while (try? await sleep(Self.liveSeconds)) != nil, !Task.isCancelled { await self?.readLive() }
            },
        ]
    }

    /// What is known of each stays, and so does its place, until its folder is read again.
    private func outdate() {
        byFolder = byFolder.mapValues { $0.map(\.lastKnown) }
        isCatchingUp = true
        publish()
    }

    private func readAll() async {
        // One the connection cut off is made again with it.
        defer { if channel.state == .open, !Task.isCancelled { isCatchingUp = false } }
        guard let request = routes.listRequest("workspaces.list"), let answer = await answer(request) else { return }
        guard let folders = ((try? JSONSerialization.jsonObject(with: answer)) as? [String: Any])?["workspaces"] as? [String] else {
            problem = "The computer sent a list this app cannot read."
            return
        }
        guard await read(folders) else { return }
        byFolder = byFolder.filter { folders.contains($0.key) }
        readAt = now()
        problem = nil
        publish()
    }

    private func readLive() async {
        let live = byFolder.filter { !asked.contains($0.key) && $0.value.contains(where: \.status.isLive) }.keys.sorted()
        // From when the rows are is the oldest's to say.
        if !live.isEmpty, await read(live), sessions.allSatisfy(\.isCurrent) { readAt = now() }
    }

    /// Whether every folder answered. One whose list cannot be read keeps the rows it had.
    private func read(_ folders: [String]) async -> Bool {
        var next = folders.makeIterator()
        var whole = true
        asked.formUnion(folders)
        await withTaskGroup(of: (String, Data?).self) { group in
            func add() {
                guard let folder = next.next(), let request = routes.listRequest("sessions.list", workspace: folder) else { return }
                group.addTask { (folder, await self.answer(request)) }
            }
            for _ in 0..<Self.atOnce { add() }
            for await (folder, body) in group {
                asked.remove(folder)
                if let body, let rows = SessionSummary.list(body, workspace: folder) {
                    byFolder[folder] = channel.state == .open ? rows : rows.map(\.lastKnown)
                } else {
                    // One given up here, for another screen, says nothing of how they stand.
                    if !Task.isCancelled { byFolder[folder] = byFolder[folder]?.map(\.lastKnown) }
                    whole = false
                }
                publish()
                add()
            }
        }
        return whole
    }

    private func answer(_ request: SessionRoutes.Request) async -> Data? {
        var pieces = 0
        let call = Task { await channel.call(request.method, request.path, arrives: { pieces += 1 }) }
        let limit = Task { [sleep] in
            var before: Int
            repeat {
                before = pieces
                guard (try? await sleep(Self.answerSeconds)) != nil else { return }
            } while pieces > before
            call.cancel()
        }
        defer { limit.cancel() }
        switch await withTaskCancellationHandler(operation: { await call.value }, onCancel: { call.cancel() }) {
        case .answer(200, let body): return body
        case .answer(let status, let body):
            let said = ((try? JSONSerialization.jsonObject(with: body)) as? [String: Any])?["error"] as? String
            problem = said ?? "The computer answered with an error (\(status))."
            return nil
        case .notMade(let why), .unanswered(let why):
            // Where it ended, or was never there, the link says why.
            if channel.state == .open, !Task.isCancelled { problem = why }
            return nil
        }
    }

    private func publish() {
        let rows = SessionSummary.ordered(byFolder.values.flatMap { $0 })
        if rows != sessions { sessions = rows }
    }
}
