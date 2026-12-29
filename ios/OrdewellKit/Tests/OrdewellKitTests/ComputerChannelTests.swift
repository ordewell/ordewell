import Foundation
import Testing
@testable import OrdewellKit

@MainActor
@Suite("asking a paired computer, and what is known when the connection goes")
struct ComputerChannelTests {
    @Test func aCallGetsTheDaemonsAnswer() async throws {
        let phone = try await PairedPhone()
        phone.daemon.answers = { _ in (404, #"{"error":"Session not found"}"#) }
        #expect(await waitUntil { phone.channel.state == .open })
        let outcome = await phone.channel.call(.post, "/api/plans/s1/converse", body: Data(#"{"message":"hi"}"#.utf8))
        #expect(outcome == .answer(status: 404, body: Data(#"{"error":"Session not found"}"#.utf8)))
        #expect(phone.daemon.calls == [.init(method: .post, path: "/api/plans/s1/converse", body: #"{"message":"hi"}"#)])
    }

    /// The answer can be read before the send that carried the last of the body has returned.
    @Test func anAnswerReadBeforeTheLastSendReturnsStillTellsThatAllOfItHasGone() async throws {
        let phone = try await PairedPhone()
        #expect(await waitUntil { phone.channel.state == .open })
        let socket = try #require(phone.relay.sockets.last), deliver = socket.onSend
        socket.onSend = { frame in
            deliver?(frame)
            Thread.sleep(forTimeInterval: 0.2)
        }
        var told: [Double] = []
        let outcome = await phone.channel.call(.post, "/api/sessions/s1/attachments", body: Data(repeating: 0x20, count: 1000)) { told.append($0) }
        #expect(outcome == .answer(status: 200, body: Data("{}".utf8)))
        #expect(told.last == 1)
    }

    @Test func aCallTheNetworkCutOffIsUnansweredAndNeverSentAgain() async throws {
        let phone = try await PairedPhone()
        phone.daemon.answers = { _ in nil }
        #expect(await waitUntil { phone.channel.state == .open })
        let channel = phone.channel
        let call = Task { await channel.call(.post, "/api/plans/s1/converse", body: Data("{}".utf8)) }
        #expect(await waitUntil { phone.daemon.calls.count == 1 })
        phone.relay.dropSockets()
        guard case .unanswered = await call.value else { return #expect(Bool(false), "the computer may have done it") }
        #expect(await waitUntil { phone.daemon.sessions == 2 && phone.channel.state == .open })
        // Another call goes through, so anything repeated would have arrived before it.
        phone.daemon.answers = { _ in (200, "{}") }
        _ = await phone.channel.call(.get, "/api/workspaces")
        #expect(phone.daemon.calls.map(\.path) == ["/api/plans/s1/converse", "/api/workspaces"])
    }

    @Test func aCallGivenUpIsLetGoOnTheComputerAndLeavesTheNextOneAlone() async throws {
        let phone = try await PairedPhone()
        phone.daemon.answers = { _ in nil }
        #expect(await waitUntil { phone.channel.state == .open })
        let channel = phone.channel
        let call = Task { await channel.call(.get, "/api/sessions/s1") }
        #expect(await waitUntil { phone.daemon.calls.count == 1 })
        call.cancel()
        guard case .unanswered = await call.value else { return #expect(Bool(false), "it left the phone") }
        #expect(await waitUntil { phone.daemon.letGo == 1 })
        phone.daemon.answers = { _ in (200, "{}") }
        #expect(await channel.call(.get, "/api/workspaces") == .answer(status: 200, body: Data("{}".utf8)))
        #expect(phone.daemon.sessions == 1)
    }

    /// Its id is given and the computer takes no gap in them, so it is still sent, and may be done before it is let go.
    @Test func aCallGivenUpWhileItWaitsToBeSentIsNotSaidToBeUnmade() async throws {
        let phone = try await PairedPhone()
        #expect(await waitUntil { phone.channel.state == .open })
        let socket = try #require(phone.relay.sockets.last), channel = phone.channel
        socket.hold()
        let first = Task { await channel.call(.get, "/api/workspaces") }
        #expect(await waitUntil { socket.holding == 1 })
        let call = Task { await channel.call(.post, "/api/plans/s1/execute") }
        await Task.yield()
        call.cancel()
        let outcome = await call.value
        socket.release()
        #expect(await first.value == .answer(status: 200, body: Data("{}".utf8)))
        #expect(await waitUntil { phone.daemon.calls.count == 2 })
        #expect(phone.daemon.calls.map(\.path) == ["/api/workspaces", "/api/plans/s1/execute"])
        guard case .unanswered = outcome else { return #expect(Bool(false), "the computer did it") }
    }

    @Test func aCallGivenUpBeforeAnyOfItsBodyWentIsNotMade() async throws {
        let phone = try await PairedPhone()
        #expect(await waitUntil { phone.channel.state == .open })
        let socket = try #require(phone.relay.sockets.last), channel = phone.channel
        socket.hold()
        let first = Task { await channel.call(.get, "/api/workspaces") }
        #expect(await waitUntil { socket.holding == 1 })
        let call = Task { await channel.call(.post, "/api/plans/s1/converse", body: Data("{}".utf8)) }
        await Task.yield()
        call.cancel()
        guard case .notMade = await call.value else { return #expect(Bool(false), "the computer never has the whole of it") }
        socket.release()
        _ = await first.value
        // What was queued behind it has gone before this one's answer.
        _ = await channel.call(.get, "/api/server")
        #expect(phone.daemon.calls.map(\.path) == ["/api/workspaces", "/api/server"])
    }

    @Test func aCallWhileTheComputerIsOfflineIsNotMadeThenOrLater() async throws {
        let phone = try await PairedPhone()
        #expect(await waitUntil { phone.channel.state == .open })
        #expect(phone.links.isLive(room: phone.paired.room))
        phone.relay.setComputerOnline(false)
        #expect(await waitUntil { phone.channel.state == .closed })
        #expect(!phone.links.isLive(room: phone.paired.room))
        guard case .notMade = await phone.channel.call(.post, "/api/plans/s1/execute") else { return #expect(Bool(false), "nothing was sent") }
        phone.relay.setComputerOnline(true)
        #expect(await waitUntil { phone.channel.state == .open })
        _ = await phone.channel.call(.get, "/api/workspaces")
        #expect(phone.daemon.calls.map(\.path) == ["/api/workspaces"])
    }

    @Test func aStreamDeliversInOrderUntilTheConnectionBreaksIt() async throws {
        let phone = try await PairedPhone()
        #expect(await waitUntil { phone.channel.state == .open })
        var heard: [ComputerChannel.StreamEvent] = []
        _ = phone.channel.follow("/ws/session/s1?workspace=%2Fwork") { heard.append($0) }
        #expect(await waitUntil { phone.daemon.streams == ["/ws/session/s1?workspace=%2Fwork"] })
        try phone.say(phone.daemon.frame("one"))
        try phone.say(phone.daemon.frame("two"))
        #expect(await waitUntil { heard.count == 2 })
        phone.relay.dropSockets()
        #expect(await waitUntil { heard.count == 3 })
        #expect(heard.prefix(2) == [.frame(Data("one".utf8)), .frame(Data("two".utf8))])
        guard case .closed(1006, _) = heard[2] else { return #expect(Bool(false), "a broken stream says so") }
    }

    @Test func aStreamLetGoIsClosedOnTheComputerAndHeardNoMore() async throws {
        let phone = try await PairedPhone()
        #expect(await waitUntil { phone.channel.state == .open })
        var heard = 0
        let token = phone.channel.follow("/ws/session/s1") { _ in heard += 1 }
        #expect(await waitUntil { phone.daemon.streams.count == 1 })
        phone.channel.unfollow(token)
        #expect(await waitUntil { phone.daemon.letGo == 1 })
        #expect(heard == 0)
    }

    @Test func aStreamAskedForOfflineIsToldItClosed() async throws {
        let phone = try await PairedPhone()
        phone.relay.setComputerOnline(false)
        #expect(await waitUntil { phone.channel.state == .closed })
        var heard: [ComputerChannel.StreamEvent] = []
        _ = phone.channel.follow("/ws/session/s1") { heard.append($0) }
        #expect(await waitUntil { heard.count == 1 })
    }

    @Test func aComputerTooOldForTheAppIsNamedAndNotAskedAgain() async throws {
        let phone = try await PairedPhone(daemon: FakeDaemon(contract: 1, since: 1))
        #expect(await waitUntil { phone.channel.state == .outdated(.them) })
        guard case .notMade = await phone.channel.call(.get, "/api/workspaces") else { return #expect(Bool(false), "nothing was sent") }
        // The reason stays while the computer is away: it is as old as it was.
        phone.relay.setComputerOnline(false)
        #expect(await waitUntil { phone.links.state(of: phone.paired) != .connected })
        #expect(phone.channel.state == .outdated(.them))
    }

    @Test func aComputerThatStopsAnsweringIsConnectedToAgain() async throws {
        let phone = try await PairedPhone()
        #expect(await waitUntil { phone.channel.state == .open })
        let link = try #require(phone.links.link(to: phone.paired))
        phone.daemon.deaf = true
        // Its clocks run at once; the link's own, and the app's channel, still wait.
        let channel = ComputerChannel(sleep: { _, _ in try await Task.sleep(for: .milliseconds(20)) })
        channel.linkChanged(link, .connected)
        #expect(await waitUntil { phone.daemon.sessions > 1 })
    }

    @Test func removingTheComputerEndsWhatWasAsked() async throws {
        let phone = try await PairedPhone()
        phone.daemon.answers = { _ in nil }
        #expect(await waitUntil { phone.channel.state == .open })
        let channel = phone.channel
        let call = Task { await channel.call(.get, "/api/workspaces") }
        #expect(await waitUntil { phone.daemon.calls.count == 1 })
        try phone.links.remove(phone.paired)
        guard case .unanswered = await call.value else { return #expect(Bool(false), "it left the phone") }
        #expect(channel.state == .closed)
        // Paired again, it is another channel: this one's screens are gone.
        #expect(phone.links.channel(to: phone.paired) !== channel)
    }
}
