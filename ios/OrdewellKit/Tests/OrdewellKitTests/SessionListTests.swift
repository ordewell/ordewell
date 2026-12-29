import Combine
import Foundation
import Testing
@testable import OrdewellKit

@Suite("a session as the list shows it")
struct SessionSummaryTests {
    private func rows(_ json: String) -> [SessionSummary] { SessionSummary.list(Data(json.utf8), workspace: "/code/harbor") ?? [] }

    @Test func eachStatusHasTheDesktopsWord() {
        let rows = rows("""
        [{"id":"a","goal":"A","taskCount":5,"status":"approved","run":{"live":true,"done":2,"total":5}},
         {"id":"b","goal":"B","taskCount":5,"status":"approved","run":{"live":true,"done":2,"total":5},"needsYou":{"count":1,"failed":false}},
         {"id":"c","goal":"C","taskCount":5,"status":"approved","needsYou":{"count":2,"failed":true}},
         {"id":"d","goal":"","taskCount":0,"status":"draft","planner":{"live":true}},
         {"id":"e","goal":"E","taskCount":0,"status":"draft"},
         {"id":"f","goal":"F","taskCount":3,"status":"approved","run":{"live":false,"done":2,"total":3}},
         {"id":"g","goal":"G","taskCount":3,"status":"a word from a newer computer"},
         {"id":"a","goal":"twice"}]
        """)
        #expect(rows.map(\.status.text) == ["Running 2/5", "Needs you", "Failed", "Planning", "No plan yet", "Started", "Saved"])
        #expect(rows[3].goal == "d" && rows[0].folder == "harbor")
    }

    @Test func whatWaitsOnThePersonIsFirst() {
        let rows = rows("""
        [{"id":"rest","status":"approved","updatedAt":"2026-01-05T00:00:00.000Z"},
         {"id":"plan","planner":{"live":true},"updatedAt":"2026-01-04T00:00:00.000Z"},
         {"id":"run","run":{"live":true},"updatedAt":"2026-01-03T00:00:00Z"},
         {"id":"older","needsYou":{"count":1},"updatedAt":"2026-01-01T00:00:00.000Z"},
         {"id":"failed","needsYou":{"count":1,"failed":true},"updatedAt":"2026-01-02T00:00:00.000Z"}]
        """)
        #expect(SessionSummary.ordered(rows).map(\.ref.id) == ["failed", "older", "run", "plan", "rest"])
    }

    @Test func aListThatIsNotOneIsRefused() {
        #expect(SessionSummary.list(Data(#"{"error":"no"}"#.utf8), workspace: "/w") == nil)
    }
}

@MainActor
@Suite("the sessions of a paired computer")
struct SessionListTests {
    @Test func itReadsEveryFolderAndSaysWhatItLastKnewOffline() async throws {
        let phone = try await PairedPhone()
        phone.daemon.answers = { call in
            switch call.path {
            case "/api/workspaces": return (200, #"{"workspaces":["/code/a","/code/b c"]}"#)
            case "/api/sessions?workspace=%2Fcode%2Fa": return (200, #"[{"id":"s1","goal":"One","run":{"live":true,"done":1,"total":4}}]"#)
            case "/api/sessions?workspace=%2Fcode%2Fb%20c": return (200, #"[{"id":"s2","goal":"Two","needsYou":{"count":1}}]"#)
            default: return (404, "{}")
            }
        }
        let list = SessionList(channel: phone.channel, sleep: { _ in try await Task.sleep(for: .seconds(3600)) })
        #expect(await waitUntil { phone.channel.state == .open })
        #expect(phone.daemon.calls.isEmpty)
        list.setShowing(true)
        #expect(await waitUntil { list.readAt != nil })
        #expect(list.sessions.map(\.status.text) == ["Needs you", "Running 1/4"])

        phone.relay.setComputerOnline(false)
        #expect(await waitUntil { list.sessions.allSatisfy { !$0.isCurrent } })
        // As it was, in the place it had, and never as if it had ended.
        #expect(list.sessions.map(\.status.text) == ["Needs you", "Running 1/4"])
        #expect(list.sessions.map(\.lastSeen) == ["Last seen: Needs you", "Last seen: Running 1/4"])

        phone.relay.setComputerOnline(true)
        #expect(await waitUntil { list.sessions.allSatisfy(\.isCurrent) })
        #expect(list.sessions.map(\.status.text) == ["Needs you", "Running 1/4"])
    }

    @Test func aFolderThatCannotBeReadKeepsItsRowsAndSaysWhy() async throws {
        let phone = try await PairedPhone()
        let broken = Flag()
        phone.daemon.answers = { call in
            if call.path == "/api/workspaces" { return (200, #"{"workspaces":["/code/a"]}"#) }
            return broken.isSet ? (500, #"{"error":"The folder is gone"}"#) : (200, #"[{"id":"s1","goal":"One"}]"#)
        }
        let list = SessionList(channel: phone.channel, sleep: { _ in try await Task.sleep(for: .seconds(3600)) })
        list.setShowing(true)
        #expect(await waitUntil { list.readAt != nil })
        broken.isSet = true
        await list.refresh()
        #expect(list.sessions.map(\.goal) == ["One"])
        #expect(list.problem == "The folder is gone")
        // How they stand is not known any more, and nothing is on its way to say it.
        #expect(list.sessions.allSatisfy { !$0.isCurrent })
        #expect(!list.isCatchingUp)
    }

    @Test func aFolderThatAnswersLaterStaysAsItWasLastKnownUntilThen() async throws {
        let phone = try await PairedPhone()
        let late = Flag()
        phone.daemon.answers = { call in
            switch call.path {
            case "/api/workspaces": return (200, #"{"workspaces":["/a","/b"]}"#)
            case "/api/sessions?workspace=%2Fa": return (200, #"[{"id":"s1","goal":"One","run":{"live":true}}]"#)
            default: return late.isSet ? nil : (200, #"[{"id":"s2","goal":"Two","planner":{"live":true}}]"#)
            }
        }
        let list = SessionList(channel: phone.channel, sleep: { try await Task.sleep(for: .seconds($0 == SessionList.liveSeconds ? 0.05 : 3600)) })
        list.setShowing(true)
        #expect(await waitUntil { !list.isCatchingUp })
        let read = list.readAt

        late.isSet = true
        phone.relay.setComputerOnline(false)
        #expect(await waitUntil { list.isCatchingUp })
        phone.relay.setComputerOnline(true)
        #expect(await waitUntil { list.sessions.first?.isCurrent == true })
        #expect(list.sessions.map(\.status.text) == ["Running", "Planning"])
        #expect(list.sessions.map(\.isCurrent) == [true, false])
        #expect(list.isCatchingUp && list.readAt == read)
        // The others are read again meanwhile.
        let asked = phone.daemon.calls.count
        #expect(await waitUntil { phone.daemon.calls.dropFirst(asked).contains { $0.path.hasSuffix("%2Fa") } })
    }

    @Test func aListNobodyReadForLongIsNotShownAsItStandsNow() async throws {
        let phone = try await PairedPhone()
        phone.daemon.answers = { call in
            call.path == "/api/workspaces" ? (200, #"{"workspaces":["/a"]}"#) : (200, #"[{"id":"s1","goal":"One","run":{"live":true}}]"#)
        }
        var time = Date(timeIntervalSince1970: 1_800_000_000)
        let list = SessionList(channel: phone.channel, now: { time }, sleep: { _ in try await Task.sleep(for: .seconds(3600)) })
        list.setShowing(true)
        #expect(await waitUntil { !list.isCatchingUp })

        // A look into a session and back, then an hour in one.
        list.setShowing(false)
        time += 5
        list.setShowing(true)
        #expect(list.sessions.map(\.isCurrent) == [true])
        #expect(await waitUntil { list.readAt == time })
        list.setShowing(false)
        time += 3600
        list.setShowing(true)
        #expect(list.sessions.map(\.isCurrent) == [false])
        #expect(await waitUntil { list.sessions.map(\.isCurrent) == [true] && !list.isCatchingUp })
    }

    @Test func aReadGivenUpForAnotherScreenLeavesTheRowsAsTheyStood() async throws {
        let phone = try await PairedPhone()
        let slow = Flag(), withheld = Flag()
        phone.daemon.answers = { call in
            if call.path == "/api/workspaces" { return (200, #"{"workspaces":["/a"]}"#) }
            guard slow.isSet else { return (200, #"[{"id":"s1","goal":"One","run":{"live":true}}]"#) }
            withheld.isSet = true
            return nil
        }
        let list = SessionList(channel: phone.channel, sleep: { try await Task.sleep(for: .seconds($0 == SessionList.liveSeconds ? 0.05 : 3600)) })
        list.setShowing(true)
        #expect(await waitUntil { !list.isCatchingUp })

        // A session is opened while its folder is being read again, and left at once: nothing was lost.
        slow.isSet = true
        #expect(await waitUntil { withheld.isSet })
        var seen: [Bool] = []
        let watch = list.$sessions.sink { seen += $0.map(\.isCurrent) }
        list.setShowing(false)
        try await Task.sleep(for: .seconds(0.2))
        list.setShowing(true)
        #expect(!seen.contains(false))
        #expect(list.problem == nil)
        watch.cancel()
    }

    @Test func aFolderThatNeverAnswersIsGivenUpSoTheListDoesNotStayBehind() async throws {
        let phone = try await PairedPhone()
        let stuck = Flag()
        phone.daemon.answers = { call in
            switch call.path {
            case "/api/workspaces": return (200, #"{"workspaces":["/a","/b"]}"#)
            case "/api/sessions?workspace=%2Fa": return (200, #"[{"id":"s1","goal":"One","run":{"live":true}}]"#)
            default: return stuck.isSet ? nil : (200, #"[{"id":"s2","goal":"Two","planner":{"live":true}}]"#)
            }
        }
        let clock = StillClock()
        let list = SessionList(channel: phone.channel, sleep: { try await clock.sleep($0) })
        list.setShowing(true)
        #expect(await waitUntil { !list.isCatchingUp })

        stuck.isSet = true
        phone.relay.setComputerOnline(false)
        #expect(await waitUntil { list.isCatchingUp })
        phone.relay.setComputerOnline(true)
        // Every other answer is in, however long it took, and one alone is waited for.
        #expect(await waitUntil { list.sessions.map(\.isCurrent) == [true, false] && clock.waiting(SessionList.answerSeconds) == 1 })
        #expect(list.isCatchingUp && list.problem == nil)
        clock.pass(SessionList.answerSeconds)
        #expect(await waitUntil { !list.isCatchingUp })
        #expect(list.sessions.map(\.isCurrent) == [true, false])
        #expect(list.problem != nil)
    }

    /// One folder with a list too long for one message, which the computer sends as the test says.
    private func longList(_ clock: StillClock) async throws -> (phone: PairedPhone, list: SessionList) {
        let phone = try await PairedPhone()
        let rows = #"[{"id":"s1","goal":"One"}"# + String(repeating: " ", count: 150_000) + "]"
        phone.daemon.answers = { call in call.path == "/api/workspaces" ? (200, #"{"workspaces":["/a"]}"#) : (200, rows) }
        phone.daemon.holds = { $0.path.hasPrefix("/api/sessions?") }
        let list = SessionList(channel: phone.channel, sleep: { try await clock.sleep($0) })
        list.setShowing(true)
        #expect(await waitUntil { phone.daemon.piecesHeld > 2 && clock.waiting(SessionList.answerSeconds) == 1 })
        return (phone, list)
    }

    /// The next message of the held answer, read by the phone: what is asked after it is answered after it.
    private func sendPiece(_ phone: PairedPhone) async throws {
        try phone.say(phone.daemon.nextPiece())
        guard case .answer = await phone.channel.call(.get, "/api/server") else { return #expect(Bool(false), "the connection holds") }
    }

    @Test func aFolderWhoseLongListIsStillComingIsNotGivenUp() async throws {
        let clock = StillClock()
        let (phone, list) = try await longList(clock)
        while phone.daemon.piecesHeld > 1 {
            try await sendPiece(phone)
            clock.pass(SessionList.answerSeconds)
            #expect(await waitUntil { clock.waiting(SessionList.answerSeconds) == 1 })
            #expect(list.isCatchingUp && list.problem == nil)
        }
        try await sendPiece(phone)
        #expect(await waitUntil { !list.isCatchingUp })
        #expect(list.sessions.map(\.goal) == ["One"] && list.problem == nil)
    }

    @Test func aFolderWhoseAnswerStopsHalfwayIsGivenUp() async throws {
        let clock = StillClock()
        let (phone, list) = try await longList(clock)
        try await sendPiece(phone)
        clock.pass(SessionList.answerSeconds)
        #expect(await waitUntil { clock.waiting(SessionList.answerSeconds) == 1 })
        #expect(list.isCatchingUp)
        clock.pass(SessionList.answerSeconds)
        #expect(await waitUntil { !list.isCatchingUp })
        #expect(list.sessions.isEmpty && list.problem != nil)
    }
}

/// A clock that stands still: a wait ends when the test passes it, or with its task.
private final class StillClock: @unchecked Sendable {
    private let lock = NSLock()
    private var waits: [UUID: (seconds: Double, end: CheckedContinuation<Void, Error>)] = [:]

    func sleep(_ seconds: Double) async throws {
        let id = UUID()
        try await withTaskCancellationHandler {
            try await withCheckedThrowingContinuation { end in
                let gone = lock.withLock {
                    if !Task.isCancelled { waits[id] = (seconds, end) }
                    return waits[id] == nil
                }
                if gone { end.resume(throwing: CancellationError()) }
            }
        } onCancel: {
            lock.withLock { waits.removeValue(forKey: id) }?.end.resume(throwing: CancellationError())
        }
    }

    func waiting(_ seconds: Double) -> Int { lock.withLock { waits.values.count { $0.seconds == seconds } } }

    /// So long has gone by for all that wait for it now.
    func pass(_ seconds: Double) {
        let over = lock.withLock {
            let over = waits.filter { $0.value.seconds == seconds }
            for id in over.keys { waits[id] = nil }
            return over.values.map(\.end)
        }
        for end in over { end.resume() }
    }
}

private final class Flag: @unchecked Sendable {
    private let lock = NSLock()
    private var value = false
    var isSet: Bool {
        get { lock.withLock { value } }
        set { lock.withLock { value = newValue } }
    }
}
