// The demo's computer: it answers what the app's screens and the session page
// ask of a paired one, from the recording, and moves it on as time goes by and
// as the person answers. It is in memory alone, touches no network and no
// file, and is thrown away with everything typed in it.
//
// packages/ui has the same player for its tests, which play the whole demo in
// the real page (src/phone/__tests__/demoComputer.ts). `Tests/demo-trace.json`
// holds the two to the same answers, so a change here is a change there.
import Foundation

@MainActor
public final class DemoComputer {
    /// The room of no computer: a real one's is a key.
    public nonisolated static let room = "demo"

    /// How the app lists it. It was never paired, and its keys are nobody's.
    public let computer: PairedComputer
    public let channel: ComputerChannel

    private let content: JSONValue
    private let now: () -> Int64
    private let sleep: @MainActor (Double) async throws -> Void
    private let startedAt: Int64
    private var sessions: [String: Session] = [:]
    /// In the order they came.
    private var order: [String] = []
    private var settings: JSONValue
    private var runners: JSONValue
    private var followers: [ComputerChannel.StreamToken: Follower] = [:]
    /// Names a turn, a message or a file.
    private var count = 0
    private var followed = 0
    private var work: [UUID: Task<Void, Never>] = [:]
    private var isOver = false
    /// What was added in the demo, by its hash, as it is read back.
    private var held: [String: JSONValue] = [:]

    /// How many messages of a conversation are read at once.
    private static let page = 8
    /// Seconds: before a planner's first word, between its pieces, and before a task answers words sent to it.
    private static let thinks = 0.8, piece = 0.12, replies = 1.5
    private static let stream = "demo"

    /// `now` in milliseconds since 1970.
    public init(
        _ recording: DemoRecording, now: @escaping () -> Int64 = { Int64(Date().timeIntervalSince1970 * 1000) },
        sleep: @escaping @MainActor (Double) async throws -> Void = { try await Task.sleep(for: .seconds($0)) }
    ) {
        content = recording.content
        self.now = now
        self.sleep = sleep
        startedAt = now()
        settings = content["settings"] ?? [:]
        runners = content["runners"] ?? [:]
        computer = PairedComputer(room: Self.room, noise: "", relay: "", name: recording.computer, pairedAt: Date(timeIntervalSince1970: Double(startedAt) / 1000))
        let line = Line()
        channel = ComputerChannel(standIn: line)
        line.computer = self
        for session in content["sessions"]?.items ?? [] { add(fill(session, [:])) }
    }

    /// Nothing moves or is told any more.
    public func end() {
        isOver = true
        for task in work.values { task.cancel() }
        work = [:]
        followers = [:]
    }

    // MARK: - What it holds

    /// A plan's socket: the session's own, or a subplanner's.
    @MainActor private final class Socket {
        var seq = 0
        var turn: Turn?
        /// Turns take turns.
        var last: Task<Void, Never>?
    }

    @MainActor private final class Turn {
        let id: String
        var frames: [JSONValue] = []
        var stopped = false
        init(_ id: String) { self.id = id }
    }

    private struct Plan {
        var tasks: [JSONValue]
        var said: [JSONValue]
        /// A subplanner's place in the tree; null for the session's own plan.
        var entry: JSONValue = .null
    }

    @MainActor private final class Session {
        let id: String
        let workspace: String
        let goal: String
        var updatedAt: String
        /// By subplanner, the session's own by "".
        var plans: [String: Plan] = [:]
        var children: [String] = []
        var facts: JSONValue
        var run: JSONValue
        var asks: [JSONValue]
        var logs: [String: JSONValue]
        let changes: JSONValue
        let cues: [JSONValue]
        var sockets: [String: Socket] = [:]
        var answers: [String: (option: String, note: String)] = [:]
        var waiting: [String: CheckedContinuation<Void, Never>] = [:]
        var note = ""
        var files: [JSONValue] = []
        var isPlaying = false

        init(_ row: JSONValue, updatedAt: String) {
            id = row["id"]?.string ?? ""
            workspace = row["workspace"]?.string ?? ""
            goal = row["goal"]?.string ?? ""
            self.updatedAt = updatedAt
            facts = row["plan"] ?? [:]
            run = row["run"] ?? [:]
            asks = row["asks"]?.items ?? []
            logs = row["logs"]?.members ?? [:]
            changes = row["changes"] ?? [:]
            cues = row["cues"]?.items ?? []
            plans[""] = Plan(tasks: row["tasks"]?.items ?? [], said: row["said"]?.items ?? [])
            for child in row["children"]?.items ?? [] {
                guard let id = child["entry"]?["sessionId"]?.string else { continue }
                children.append(id)
                plans[id] = Plan(tasks: child["tasks"]?.items ?? [], said: child["said"]?.items ?? [], entry: child["entry"] ?? .null)
            }
        }

        var tasks: [JSONValue] { plans[""]?.tasks ?? [] }

        func socket(_ child: String) -> Socket {
            if let socket = sockets[child] { return socket }
            let socket = Socket()
            sockets[child] = socket
            return socket
        }

        /// A task by its id, or by `subplanner/id`.
        func task(_ key: String) -> JSONValue? {
            let (child, id) = Self.split(key)
            return plans[child]?.tasks.first { $0["id"]?.string == id }
        }

        static func split(_ key: String) -> (child: String, id: String) {
            guard let cut = key.firstIndex(of: "/") else { return ("", key) }
            return (String(key[..<cut]), String(key[key.index(after: cut)...]))
        }
    }

    private struct Follower {
        var session: String
        var child: String
        var order: Int
        var listener: (ComputerChannel.StreamEvent) -> Void
    }

    private func add(_ row: JSONValue) {
        let session = Session(row, updatedAt: iso(startedAt + Int64(row["at"]?.number ?? 0) * 60_000))
        sessions[session.id] = session
        order.append(session.id)
    }

    // MARK: - What is asked

    private struct Answer {
        var status = 200
        var body: JSONValue = ["ok": true]
    }

    private func refuse(_ sentence: String?) -> Answer { Answer(status: 409, body: ["error": .string(sentence ?? "")]) }
    private func missing(_ sentence: String) -> Answer { Answer(status: 404, body: ["error": .string(sentence), "code": "session_not_found"]) }
    private var words: JSONValue { content["words"] ?? [:] }
    private var cannot: Answer { refuse(words["cannot"]?.string) }
    private func cannot(_ what: String) -> Answer { refuse(words["cannotBy"]?[what]?.string) }

    fileprivate func call(_ method: ChannelMethod, _ target: String, _ body: Data) -> ComputerChannel.Outcome {
        let said = (try? JSONReader.parse(String(decoding: body, as: UTF8.self)).get()) ?? [:]
        let answer = answer(method.rawValue, target, said)
        return .answer(status: answer.status, body: Data(answer.body.jsonText.utf8))
    }

    private func answer(_ method: String, _ target: String, _ said: JSONValue) -> Answer {
        let (path, query) = Self.read(target)
        let route = "\(method) \(target.prefix { $0 != "?" })"
        if let fixed = content["fixed"]?[route] { return Answer(body: fixed) }
        let projects = content["projects"]?.items ?? []
        switch route {
        case "GET /api/workspaces": return Answer(body: ["workspaces": .array(projects)])
        case "GET /api/workspaces/projects": return Answer(body: ["projects": .array(projects.map { ["path": $0, "lastUsedAt": .string(iso(startedAt))] })])
        case "GET /api/sessions": return Answer(body: .array(order.compactMap { sessions[$0] }.filter { $0.workspace == query["workspace"] }.map(row)))
        case "GET /api/settings": return Answer(body: settings)
        case "PATCH /api/settings":
            change(said)
            return Answer(body: settings)
        case "GET /api/runners": return Answer(body: runners)
        default: break
        }
        guard path.count >= 3, path[0] == "api" else { return missing("This is not part of the demo.") }
        let id = path[2], rest = Array(path.dropFirst(3))
        if path[1] == "runners" {
            if method == "PUT" { enable(id, said["enabled"] == true) }
            return Answer()
        }
        if path[1] == "plans", method == "POST", rest == ["converse", "start"] { return start(id, in: query["workspace"] ?? "", said) }
        guard let session = sessions[id] else { return missing("This session is not part of the demo.") }
        return path[1] == "sessions" ? answer(session, method, rest, query, said) : plan(session, method, rest, query, said)
    }

    private func answer(_ session: Session, _ method: String, _ rest: [String], _ query: [String: String], _ said: JSONValue) -> Answer {
        switch "\(method) \(rest.joined(separator: "/"))" {
        case "POST load": return Answer(body: load(session, query))
        case "GET ": return Answer(body: ["meta": row(session), "plan": planOf(session), "run": runOf(session), "position": position(session, "")])
        case "POST open": return Answer()
        case "POST attachments": return Answer(body: keep(said))
        case "DELETE attachments":
            held = [:]
            return Answer(body: ["plan": planOf(session)])
        case "GET children": return Answer(body: ["children": .array(session.children.compactMap { session.plans[$0]?.entry })])
        case "GET tree": return Answer(body: overview(session))
        default: break
        }
        if method == "GET", rest.count == 2, rest[0] == "attachments" {
            // The app draws it small itself, so the whole does for both.
            guard let file = held[rest[1]] else { return Answer(status: 404, body: ["error": "This file is not part of the demo.", "code": "attachment_missing"]) }
            return Answer(body: file)
        }
        if method == "GET", rest.first == "tasks" { return Answer(body: log(session, "", Array(rest.dropFirst()))) }
        guard rest.first == "children", rest.count >= 2 else { return cannot }
        let child = rest[1], below = Array(rest.dropFirst(2))
        guard let plan = session.plans[child] else { return missing("This subplanner is not part of the demo.") }
        if method == "GET", below.isEmpty {
            let run = session.run.with(["tasks": .array(plan.tasks), "runMerge": .null, "handoff": .null, "mergeResult": .null, "escalations": []])
            let goal = session.task(plan.entry["taskId"]?.string ?? "")?["goal"] ?? .null
            return Answer(body: JSONValue.object([
                "child": plan.entry, "goal": goal, "row": treeRow(session, child), "run": run,
                "plan": session.facts.with(["tasks": .array(plan.tasks), "conversationHistory": .array(plan.said)]), "position": position(session, child),
            ]).with(turnOf(session.socket(child))))
        }
        if method == "POST", below == ["message"] {
            if plan.entry["state"] == "ended" { return refuse("This subplanner is done, so it reads no more messages.") }
            speak(session, child, to: said["message"]?.string ?? "", text: words["subplanner"]?.string ?? "")
            return Answer(body: ["status": "woken"])
        }
        guard below.count >= 3 else { return cannot }
        let key = "\(child)/\(below[1])"
        switch below[2] {
        case "log": return Answer(body: log(session, "\(child)/", Array(below.dropFirst())))
        case "diff": return Answer(body: diff(session, key, query))
        case "message": return tellTask(session, key, said["message"]?.string ?? "")
        case "stop": return cannot("stop")
        default: return cannot
        }
    }

    private func plan(_ session: Session, _ method: String, _ rest: [String], _ query: [String: String], _ said: JSONValue) -> Answer {
        let text = said["message"]?.string ?? ""
        switch "\(method) \(rest.joined(separator: "/"))" {
        case "POST converse/message", "POST converse/message/now":
            speak(session, "", to: text, text: words["chat"]?.string ?? "", files: said["attachments"]?.items ?? [])
            return Answer(body: ["plan": planOf(session)])
        case "POST converse/queue":
            speak(session, "", to: text, text: words["chat"]?.string ?? "", files: said["attachments"]?.items ?? [])
            return Answer(body: [:])
        case "POST planning/stop":
            let turn = session.socket("").turn
            turn?.stopped = true
            return Answer(body: ["cancelled": .bool(turn != nil)])
        case "POST execute":
            guard session.facts["status"] == "draft", !session.tasks.isEmpty else { return cannot }
            settle(session, "run", "run", "")
            return Answer(body: ["status": "running", "message": ""])
        case "POST escalations/answer": return reply(session, said["id"]?.string ?? "", said["option"]?.string ?? "", said["note"]?.string ?? "")
        case "POST execute-command": return command(session, said)
        case "POST isolation/merge": return merge(session)
        case "POST conversation/compact":
            speak(session, "", to: "/compact", text: words["compact"]?.string ?? "", files: [])
            return Answer(body: ["plan": planOf(session)])
        default: break
        }
        guard rest.first == "tasks", rest.count >= 3 else { return cannot }
        switch rest[2] {
        case "message": return tellTask(session, rest[1], text)
        case "diff": return Answer(body: diff(session, rest[1], query))
        case "merge-gate": return Answer(body: ["mergeGate": []])
        case "card-edit": return edit(session, rest[1], said)
        default: return cannot
        }
    }

    private func command(_ session: Session, _ said: JSONValue) -> Answer {
        switch said["command"]?.string {
        case "message_task": return tellTask(session, said["task"]?.string ?? "", said["text"]?.string ?? "")
        case "answer_approval":
            let asked = session.asks.first { $0["approval"] != nil && $0["approval"] == said["approval"] }
            return reply(session, asked?["id"]?.string ?? "", said["answer"]?.string ?? "", said["note"]?.string ?? "")
        case "merge_all": return merge(session)
        case "stop_run", "stop_task", "interrupt_task": return cannot("stop")
        default: return cannot
        }
    }

    private func start(_ id: String, in workspace: String, _ said: JSONValue) -> Answer {
        guard sessions[id] == nil else { return Answer(status: 409, body: ["error": "This session has started already.", "code": "session_exists"]) }
        let goal = said["goal"]?.string ?? "", begun = iso(now())
        add(fill(content["started"] ?? [:], ["goal": goal, "now": begun]).with(["id": .string(id), "workspace": .string(workspace), "goal": .string(goal)]))
        guard let session = sessions[id] else { return cannot }
        session.updatedAt = begun
        session.files = said["attachments"]?.items ?? []
        play(session)
        return Answer(body: ["plan": planOf(session)])
    }

    private func enable(_ id: String, _ on: Bool) {
        let rows = (runners["runners"]?.items ?? []).map { $0["id"]?.string == id ? $0.with(["enabled": .bool(on)]) : $0 }
        runners = runners.with(["runners": .array(rows)])
    }

    private func change(_ said: JSONValue) {
        if let planner = said["env"]?["AI_PROVIDER"]?.string {
            settings = settings.with(["aiProvider": .string(planner), "orchestratorModel": firstModel(planner)?["modelId"] ?? ""])
        }
        if let most = said["env"]?["ORDEWELL_MAX_PARALLEL"]?.string.flatMap(Double.init) { settings = settings.with(["maxParallel": .number(most)]) }
        for key in ["orchestratorModel", "plannerThinkingEffort", "autonomousMode"] { if let value = said[key] { settings = settings.with([key: value]) } }
        settings = settings.with(["run": (settings["run"] ?? [:]).with(said["run"]?.members ?? [:])])
    }

    private func firstModel(_ runner: String) -> JSONValue? {
        content["fixed"]?["GET /api/models"]?["modelsByRunner"]?[runner]?.items.first
    }

    private func keep(_ said: JSONValue) -> JSONValue {
        count += 1
        let mime = said["mime"]?.string ?? "", data = said["data"]?.string ?? ""
        let facts: JSONValue = [
            "name": .string(said["name"]?.string ?? ""), "mime": .string(mime), "bytes": .number(Double(data.utf8.count * 3 / 4)), "kind": mime == "application/pdf" ? "pdf" : "image",
        ]
        let sha256 = SentFile.hash(Data(base64Encoded: data) ?? Data())
        held[sha256] = facts.with(["data": .string(data)])
        return facts.with(["id": .string("file-\(count)"), "sha256": .string(sha256)])
    }

    private func edit(_ session: Session, _ id: String, _ said: JSONValue) -> Answer {
        if said["kind"] == "runner", let runner = said["runner"]?.string, let model = firstModel(runner) {
            let assigned: JSONValue = ["modelId": model["modelId"] ?? "", "modelLabel": model["modelLabel"] ?? ""]
            apply(session, ["tasks": [id: ["assignedRunner": .string(runner), "assignedModel": assigned]]])
        } else if said["kind"] == "model", let assignment = said["assignment"] {
            apply(session, ["tasks": [id: ["assignedModel": assignment]]])
        } else {
            return cannot
        }
        return Answer()
    }

    private func merge(_ session: Session) -> Answer {
        guard let handoff = session.run["handoff"], handoff != .null else { return Answer(body: ["outcome": "nothing", "message": "Nothing is left to merge."]) }
        session.run = session.run.with(["handoff": .null, "mergeResult": ["outcome": "merged"]])
        tell(session, "", ["type": "isolation_merge", "result": ["outcome": "merged"]])
        return Answer(body: ["outcome": "merged"])
    }

    // MARK: - What the person says

    private func reply(_ session: Session, _ id: String, _ option: String, _ note: String) -> Answer {
        let asked = session.asks.first { $0["id"]?.string == id }
        guard asked?["options"]?.items.contains(where: { $0["id"]?.string == option }) == true else { return refuse("That was answered already.") }
        settle(session, id, option, note)
        return Answer(body: ["ok": true, "message": ""])
    }

    private func settle(_ session: Session, _ id: String, _ option: String, _ note: String) {
        let waited = session.asks.contains { $0["id"]?.string == id }
        session.asks.removeAll { $0["id"]?.string == id }
        session.answers[id] = (option, note)
        if !note.isEmpty { session.note = note }
        if waited { tell(session, "", status(session)) }
        session.waiting.removeValue(forKey: id)?.resume()
    }

    /// A task that asks takes the words as its answer; any other reads them and says that this is a demo.
    private func tellTask(_ session: Session, _ key: String, _ text: String) -> Answer {
        if let asked = session.asks.first(where: { $0["kind"] == "input" && $0["task"]?["id"]?.string == key }) {
            return reply(session, asked["id"]?.string ?? "", "reply", text)
        }
        count += 1
        let works = session.task(key)?["status"] == "in_progress"
        write(session, key, [works
            ? ["type": "message_delivered", "messageId": .string("m\(count)"), "text": .string(text)]
            : ["type": "turn_start", "message": .string(text), "startedAt": .string(iso(now()))]])
        begin { [self] in
            try await sleep(Self.replies)
            write(session, key, [["type": "text", "text": words["task"] ?? ""]] + (works ? [] : [["type": "turn_end", "reason": "completed"]]))
        }
        return Answer(body: ["ok": true, "message": "", "status": "delivered"])
    }

    /// One turn of a planner: what it is told, then its words a few at a time, then its reply as it is kept.
    private func speak(_ session: Session, _ child: String, to: String? = nil, about: String? = nil, text: String, files: [JSONValue] = []) {
        let socket = session.socket(child), before = socket.last
        let names: [JSONValue] = files.map { ["name": $0["name"] ?? "", "kind": $0["kind"] ?? "", "sha256": $0["sha256"] ?? ""] }
        socket.last = begin { [self] in
            await before?.value
            count += 1
            let turn = Turn("turn-\(count)"), id = JSONValue.string(turn.id), begun = iso(now())
            socket.turn = turn
            @MainActor func say(_ frame: JSONValue) {
                turn.frames.append(frame)
                tell(session, child, frame)
            }
            say(.present([
                "type": "planner_turn_started", "turnId": id, "startedAt": .string(begun), "prompt": to.map(JSONValue.string),
                "wakeUps": about.map { [.string($0)] }, "attachments": names.isEmpty ? nil : .array(names),
            ]))
            try await sleep(Self.thinks)
            var told = ""
            for piece in Self.pieces(text) {
                if turn.stopped { break }
                told += piece
                say(["type": "planner_text_delta", "turnId": id, "segmentId": "reply", "text": .string(piece)])
                try await sleep(Self.piece)
            }
            let ended = iso(now())
            var kept: [JSONValue] = []
            if let to { kept.append(["role": "user", "content": .string(to), "timestamp": .string(begun)]) }
            if let about { kept.append(["role": "user", "kind": "wake_up", "content": .string(about), "timestamp": .string(begun)]) }
            if !told.isEmpty { kept.append(["role": "assistant", "content": .string(told), "timestamp": .string(ended)]) }
            session.plans[child]?.said += kept
            socket.turn = nil
            session.updatedAt = ended
            if !told.isEmpty { tell(session, child, ["type": "planner_message", "turnId": id, "content": .string(told), "timestamp": .string(ended)]) }
            tell(session, child, ["type": "planner_turn_ended", "turnId": id, "outcome": turn.stopped ? "stopped" : "message"])
        }
    }

    /// Four words at a time, each with the space after it.
    private static func pieces(_ text: String) -> [String] {
        var pieces: [String] = [], piece = "", words = 0, inSpace = false
        for character in text {
            if inSpace, !character.isWhitespace {
                words += 1
                if words == 4 {
                    pieces.append(piece)
                    (piece, words) = ("", 0)
                }
            }
            inSpace = character.isWhitespace
            piece.append(character)
        }
        return piece.isEmpty ? pieces : pieces + [piece]
    }

    // MARK: - What happens

    @discardableResult
    private func begin(_ run: @escaping @MainActor () async throws -> Void) -> Task<Void, Never> {
        let id = UUID()
        let task = Task { [weak self] in
            // Given up as the demo ends.
            try? await run()
            self?.work[id] = nil
        }
        if !isOver { work[id] = task } else { task.cancel() }
        return task
    }

    private func play(_ session: Session) {
        guard !session.isPlaying else { return }
        session.isPlaying = true
        begin { [self] in
            for cue in session.cues {
                let once = cue["once"]?.string
                if let once, session.answers[once] == nil { await answered(session, once) }
                try Task.checkCancellation()
                if let only = cue["if"]?.string, session.answers[once ?? ""]?.option != only { continue }
                if let after = cue["after"]?.number, after > 0 { try await sleep(after) }
                apply(session, fill(cue, ["note": session.note, "now": iso(now())]))
            }
        }
    }

    private func answered(_ session: Session, _ id: String) async {
        await withTaskCancellationHandler {
            await withCheckedContinuation { waiting in
                if Task.isCancelled { waiting.resume() } else { session.waiting[id] = waiting }
            }
        } onCancel: {
            Task { @MainActor in session.waiting.removeValue(forKey: id)?.resume() }
        }
    }

    private func apply(_ session: Session, _ cue: JSONValue) {
        guard !isOver else { return }
        session.updatedAt = iso(now())
        let plan = cue["plan"]?.members, tasks = plan?["tasks"]?.items
        session.facts = session.facts.with((plan ?? [:]).filter { $0.key != "tasks" })
        if let tasks { session.plans[""]?.tasks = tasks }
        session.run = session.run.with(cue["run"]?.members ?? [:])
        for frame in cue["tells"]?.items ?? [] { tell(session, "", frame) }
        for key in cue.keys("logs") { write(session, key, cue["logs"]?[key]?.items ?? []) }
        var moved: [String] = []
        for key in cue.keys("tasks") {
            let (child, id) = Session.split(key)
            guard let at = session.plans[child]?.tasks.firstIndex(where: { $0["id"]?.string == id }), var task = session.plans[child]?.tasks[at].members else { continue }
            if !moved.contains(child) { moved.append(child) }
            for (field, value) in cue["tasks"]?[key]?.members ?? [:] { task[field] = value == .null ? nil : value }
            session.plans[child]?.tasks[at] = .object(task)
        }
        if let asks = cue["asks"] { session.asks.append(asks) }
        let own = moved.contains("")
        if own || plan != nil || cue["run"] != nil || cue["asks"] != nil { tell(session, "", status(session)) }
        if let handoff = cue["run"]?["handoff"], handoff != .null { tell(session, "", handoff.with(["type": "isolation_handoff"])) }
        // Which has the plan read again: what a task handed over is in the plan alone.
        if own || plan != nil { tell(session, "", ["type": "task_updated", "taskId": session.tasks.first?["id"] ?? "", "changes": [:]]) }
        for child in moved where !child.isEmpty { tell(session, child, ["type": "status_update", "tasks": .array(session.plans[child]?.tasks ?? [])]) }
        for (id, change) in cue["children"]?.members ?? [:] {
            guard let entry = session.plans[id]?.entry else { continue }
            session.plans[id]?.entry = entry.with(change.members ?? [:])
        }
        if cue["children"] != nil { send(session, "", tree(session)) }
        if let says = cue["says"], let text = says["text"]?.string {
            let to = says["to"]?.string
            speak(session, says["child"]?.string ?? "", to: to, about: says["about"]?.string, text: text, files: to == nil ? [] : session.files)
        }
    }

    private func write(_ session: Session, _ key: String, _ events: [JSONValue]) {
        session.logs[key] = .array((session.logs[key]?.items ?? []) + events)
        let (child, id) = Session.split(key)
        tell(session, child, ["type": "task_log", "taskId": .string(id), "attempt": 1, "events": .array(events)])
    }

    private func tell(_ session: Session, _ child: String, _ frame: JSONValue) {
        let socket = session.socket(child)
        socket.seq += 1
        send(session, child, frame.with(["stream": .string(Self.stream), "seq": .number(Double(socket.seq))]))
    }

    private func send(_ session: Session, _ child: String, _ frame: JSONValue) {
        let data = Data(frame.jsonText.utf8)
        for follower in followers.values.sorted(by: { $0.order < $1.order }) where follower.session == session.id && follower.child == child { follower.listener(.frame(data)) }
    }

    fileprivate func follow(_ target: String, _ token: ComputerChannel.StreamToken, _ listener: @escaping (ComputerChannel.StreamEvent) -> Void) {
        let (path, _) = Self.read(target)
        guard !isOver, path.count >= 3 else { return }
        followed += 1
        let id = path[2], child = path.count >= 5 ? path[4] : ""
        // One still to be started has nothing to tell yet, and is told of from its start on.
        followers[token] = Follower(session: id, child: child, order: followed, listener: listener)
        guard let session = sessions[id] else { return }
        let greeting = JSONValue.object(["type": "connected", "sessionId": .string(child.isEmpty ? id : child)]).with(position(session, child).members ?? [:])
        listener(.frame(Data(greeting.jsonText.utf8)))
        guard child.isEmpty else { return }
        listener(.frame(Data(tree(session).jsonText.utf8)))
        play(session)
    }

    fileprivate func unfollow(_ token: ComputerChannel.StreamToken) {
        followers[token] = nil
    }

    // MARK: - What is read

    private func load(_ session: Session, _ query: [String: String]) -> JSONValue {
        let socket = session.socket(""), position = position(session, ""), said = session.plans[""]?.said ?? []
        let head: JSONValue = ["ok": true, "goal": .string(session.goal), "position": position]
        switch query["part"] {
        case "chat":
            if query["since"] == "\(Self.stream).\(socket.seq)" { return head.with(["part": "chat", "unchanged": true]) }
            let older = query["before"].map { before in said.filter { ($0["timestamp"]?.string ?? "") < before } } ?? said
            let page = Array(older.suffix(Self.page))
            var part = head.with(["part": "chat", "conversation": ["conversationHistory": .array(page)]])
            if page.count < older.count { part = part.with(["earlier": page[0]["timestamp"] ?? ""]) }
            if let before = query["before"] { return part.with(["before": .string(before)]) }
            return part.with(turnOf(socket)).with([
                "approvals": [], "run": .present(["activity": session.run["activity"], "escalations": .array(session.asks)]),
                "progress": ["done": .number(Double(session.tasks.count(where: Self.isDone))), "total": .number(Double(session.tasks.count))],
            ])
        case "plan":
            let run = (session.run.members ?? [:]).merging(["escalations": .array(session.asks)]) { $1 }
            return [
                "ok": true, "part": "plan", "position": position, "reading": .string("\(Self.stream).\(socket.seq)"), "order": .array(session.tasks.compactMap { $0["id"] }),
                "rows": .array(session.tasks.map { ["task": $0] }), "plan": session.facts, "run": .object(run), "runTasks": .array(session.tasks),
            ]
        case "task": return .present(["ok": true, "part": "task", "position": position, "task": session.tasks.first { $0["id"]?.string == query["task"] }])
        default: return head.with(["plan": planOf(session), "run": runOf(session)]).with(turnOf(socket))
        }
    }

    private func log(_ session: Session, _ prefix: String, _ rest: [String]) -> JSONValue {
        let events = session.logs[prefix + (rest.first ?? "")], position = position(session, String(prefix.dropLast()))
        guard rest.count >= 3 else { return ["attempts": events == nil ? [] : [1], "position": position] }
        return ["attempt": 1, "events": events ?? [], "position": position]
    }

    private func diff(_ session: Session, _ key: String, _ query: [String: String]) -> JSONValue {
        // What a task changes is there once it is done, as its cue says.
        let files = session.task(key)?["status"] == "completed" ? session.changes[key]?.items ?? [] : []
        func word(_ file: JSONValue, _ name: String) -> String { file[name]?.string ?? String(Int(file[name]?.number ?? 0)) }
        guard let path = query["path"] else {
            return ["available": true, "text": .string(files.map { "[repo .] \(word($0, "path")): +\(word($0, "added")) -\(word($0, "removed"))" }.joined(separator: "\n"))]
        }
        let file = files.first { $0["path"]?.string == path }
        return ["available": true, "text": .string(file.map { "[repo .] \(word($0, "path"))\n\(word($0, "patch"))" } ?? "")]
    }

    private static func isDone(_ task: JSONValue) -> Bool { task["status"] == "completed" || task["status"] == "skipped" }

    private func row(_ session: Session) -> JSONValue {
        let tasks = session.tasks, done = tasks.count(where: Self.isDone), status = session.facts["status"] ?? ""
        let counts: JSONValue = ["live": true, "done": .number(Double(done)), "total": .number(Double(tasks.count))]
        return .present([
            "id": .string(session.id), "goal": .string(session.goal), "runners": session.facts["runners"], "taskCount": .number(Double(tasks.count)),
            "status": status == "approved" && !tasks.isEmpty && done == tasks.count ? "completed" : status,
            "createdAt": session.facts["generatedAt"], "updatedAt": .string(session.updatedAt),
            "run": session.run["activity"]?["running"] == true ? counts : nil,
            "planner": session.sockets[""]?.turn == nil ? nil : ["live": true],
            "needsYou": session.asks.isEmpty ? nil : ["count": .number(Double(session.asks.count))],
        ])
    }

    private func planOf(_ session: Session) -> JSONValue {
        session.facts.with(["tasks": .array(session.tasks), "conversationHistory": .array(session.plans[""]?.said ?? [])])
    }

    private func runOf(_ session: Session) -> JSONValue {
        session.run.with(["tasks": .array(session.tasks), "escalations": .array(session.asks)])
    }

    private func status(_ session: Session) -> JSONValue {
        .present(["type": "status_update", "tasks": .array(session.tasks), "activity": session.run["activity"], "escalations": .array(session.asks)])
    }

    private func tree(_ session: Session) -> JSONValue {
        ["type": "child_tree", "sessionId": .string(session.id), "children": .array(session.children.compactMap { session.plans[$0]?.entry })]
    }

    private func treeRow(_ session: Session, _ child: String) -> JSONValue {
        guard let plan = session.plans[child] else { return .null }
        let entry = plan.entry, holder = session.task(entry["taskId"]?.string ?? "")
        func count(_ status: String) -> JSONValue { .number(Double(plan.tasks.count { $0["status"]?.string == status })) }
        return .present([
            "sessionId": entry["sessionId"], "node": entry["node"], "parent": entry["parent"], "depth": entry["depth"], "taskId": entry["taskId"],
            "task": .string("#\(Int(holder?["order"]?.number ?? 0))"), "title": entry["title"], "goal": entry["title"], "state": entry["state"], "status": holder?["status"],
            "tasks": [
                "completed": count("completed"), "running": count("in_progress"), "waiting": count("awaiting_user"),
                "pending": count("pending"), "failed": count("failed"), "skipped": count("skipped"),
            ],
            "below": 0,
        ])
    }

    private func overview(_ session: Session) -> JSONValue {
        let plans = session.children.map { treeRow(session, $0) }
        func count(_ state: String) -> JSONValue { .number(Double(plans.count { $0["state"]?.string == state })) }
        return ["plans": .array(plans), "from": 1, "total": .number(Double(plans.count)), "states": ["working": count("working"), "parked": count("parked"), "ended": count("ended")]]
    }

    private func position(_ session: Session, _ child: String) -> JSONValue {
        ["stream": .string(Self.stream), "seq": .number(Double(session.socket(child).seq))]
    }

    /// The turn under way, for a page that comes in the middle of it.
    private func turnOf(_ socket: Socket) -> [String: JSONValue] {
        guard let turn = socket.turn else { return [:] }
        return ["plannerTurnId": .string(turn.id), "plannerTurn": ["turnId": .string(turn.id), "frames": .array(turn.frames)]]
    }

    // MARK: - Words

    /// A path in its parts, and its query.
    private static func read(_ target: String) -> (path: [String], query: [String: String]) {
        let halves = target.split(separator: "?", maxSplits: 1, omittingEmptySubsequences: false).map(String.init)
        var query: [String: String] = [:]
        for pair in (halves.count > 1 ? halves[1] : "").split(separator: "&") {
            let sides = pair.split(separator: "=", maxSplits: 1, omittingEmptySubsequences: false).map { $0.removingPercentEncoding ?? String($0) }
            query[sides[0]] = sides.count > 1 ? sides[1] : ""
        }
        return (halves[0].split(separator: "/").map { $0.removingPercentEncoding ?? String($0) }, query)
    }

    /// The recording's own words filled in: a moment alone in its string, and `{now}`, `{goal}` and `{note}` in any.
    private func fill(_ value: JSONValue, _ words: [String: String]) -> JSONValue {
        switch value {
        case .string(let text):
            guard text.contains("{") else { return value }
            if text.hasPrefix("{"), text.hasSuffix("}"), let minutes = Int64(text.dropFirst().dropLast()) { return .string(iso(startedAt + minutes * 60_000)) }
            // In one pass, so what the person wrote is never filled in itself.
            var out = "", rest = Substring(text)
            while let open = rest.firstIndex(of: "{") {
                out += rest[..<open]
                rest = rest[open...]
                if let (name, word) = words.first(where: { rest.hasPrefix("{\($0.key)}") }) {
                    out += word
                    rest = rest.dropFirst(name.count + 2)
                } else {
                    out += "{"
                    rest = rest.dropFirst()
                }
            }
            return .string(out + rest)
        case .array(let items): return .array(items.map { fill($0, words) })
        case .object(let members): return .object(members.mapValues { fill($0, words) })
        default: return value
        }
    }

    /// As JavaScript writes a date, to the millisecond.
    private func iso(_ time: Int64) -> String {
        let seconds = Date(timeIntervalSince1970: Double(time / 1000)).formatted(.iso8601)
        return "\(seconds.dropLast()).\(String(format: "%03d", Int(time % 1000)))Z"
    }

    /// What the channel asks in place of a link. It does not keep the demo.
    private final class Line: ChannelStandIn {
        weak var computer: DemoComputer?

        func call(_ method: ChannelMethod, _ path: String, body: Data) async -> ComputerChannel.Outcome {
            computer?.call(method, path, body) ?? .notMade("The demo has ended.")
        }

        func follow(_ path: String, _ token: ComputerChannel.StreamToken, _ listener: @escaping (ComputerChannel.StreamEvent) -> Void) {
            computer?.follow(path, token, listener)
        }

        func unfollow(_ token: ComputerChannel.StreamToken) {
            computer?.unfollow(token)
        }
    }
}

// MARK: - JSON as the demo handles it

extension JSONValue: ExpressibleByStringLiteral, ExpressibleByBooleanLiteral, ExpressibleByIntegerLiteral, ExpressibleByArrayLiteral, ExpressibleByDictionaryLiteral {
    public init(stringLiteral value: String) { self = .string(value) }
    public init(booleanLiteral value: Bool) { self = .bool(value) }
    public init(integerLiteral value: Int) { self = .number(Double(value)) }
    public init(arrayLiteral elements: JSONValue...) { self = .array(elements) }
    public init(dictionaryLiteral elements: (String, JSONValue)...) { self = .object(Dictionary(elements) { $1 }) }

    var items: [JSONValue] {
        if case .array(let items) = self { return items }
        return []
    }

    var members: [String: JSONValue]? {
        if case .object(let members) = self { return members }
        return nil
    }

    /// The same object with these members in place of its own.
    func with(_ more: [String: JSONValue]) -> JSONValue {
        .object((members ?? [:]).merging(more) { $1 })
    }

    /// The names in one of its objects, in one order.
    func keys(_ name: String) -> [String] {
        (self[name]?.members?.keys).map { $0.sorted() } ?? []
    }

    /// An object of the members there are.
    static func present(_ members: [String: JSONValue?]) -> JSONValue {
        .object(members.compactMapValues { $0 })
    }
}
