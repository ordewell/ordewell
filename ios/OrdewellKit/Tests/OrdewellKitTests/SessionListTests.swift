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
        let slow = Flag()
        phone.daemon.answers = { call in
            if call.path == "/api/workspaces" { return (200, #"{"workspaces":["/a"]}"#) }
            return slow.isSet ? nil : (200, #"[{"id":"s1","goal":"One","run":{"live":true}}]"#)
        }
        let list = SessionList(channel: phone.channel, sleep: { try await Task.sleep(for: .seconds($0 == SessionList.liveSeconds ? 0.05 : 3600)) })
        list.setShowing(true)
        #expect(await waitUntil { !list.isCatchingUp })

        // A session is opened while its folder is being read again, and left at once: nothing was lost.
        slow.isSet = true
        let asked = phone.daemon.calls.count
        #expect(await waitUntil { phone.daemon.calls.count > asked })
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
        let list = SessionList(channel: phone.channel, sleep: { try await Task.sleep(for: .seconds($0 == SessionList.answerSeconds ? 0.3 : 3600)) })
        list.setShowing(true)
        #expect(await waitUntil { !list.isCatchingUp })

        stuck.isSet = true
        phone.relay.setComputerOnline(false)
        #expect(await waitUntil { list.isCatchingUp })
        phone.relay.setComputerOnline(true)
        #expect(await waitUntil { !list.isCatchingUp })
        #expect(list.sessions.map(\.isCurrent) == [true, false])
        #expect(list.problem != nil)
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
