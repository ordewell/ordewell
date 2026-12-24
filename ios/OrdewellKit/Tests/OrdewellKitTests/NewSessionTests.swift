import Foundation
import Testing
@testable import OrdewellKit

@MainActor
@Suite("a session still to be started")
struct NewSessionTests {
    private func opened(_ answer: @escaping (FakeDaemon.Call) -> (status: Int, body: String)?) async throws -> (PairedPhone, NewSession) {
        let phone = try await PairedPhone()
        phone.daemon.answers = answer
        #expect(await waitUntil { phone.channel.state == .open })
        return (phone, NewSession(channel: phone.channel))
    }

    @Test func itOffersTheComputersProjectsInItsOrder() async throws {
        let (phone, new) = try await opened { _ in (200, #"{"projects":[{"path":"/code/b","lastUsedAt":"2026-01-02T00:00:00.000Z"},{"path":"/code/a","lastUsedAt":"x"},{"no":"path"}]}"#) }
        #expect(await waitUntil { new.state == .ready(["/code/b", "/code/a"]) })
        #expect(phone.daemon.calls == [.init(method: .get, path: "/api/workspaces/projects", body: "")])
        // Kept from then on: a screen in use is not taken to another folder.
        phone.relay.setComputerOnline(false)
        phone.relay.setComputerOnline(true)
        #expect(await waitUntil { phone.daemon.sessions == 2 && phone.channel.state == .open })
        await new.read()
        #expect(phone.daemon.calls.count == 1)
    }

    @Test func itSaysWhyTheComputerRefusedAndAsksAgainWhenThePersonDoes() async throws {
        let (phone, new) = try await opened { _ in (403, #"{"error":"Refused: not this one."}"#) }
        #expect(await waitUntil { new.state == .refused("Refused: not this one.") })
        phone.daemon.answers = { _ in (200, #"{"projects":[]}"#) }
        await new.read()
        #expect(new.state == .ready([]))
    }

    @Test func itWaitsForTheComputerAndReadsOnceItIsThere() async throws {
        let phone = try await PairedPhone()
        #expect(await waitUntil { phone.channel.state == .open })
        phone.relay.setComputerOnline(false)
        #expect(await waitUntil { phone.channel.state != .open })
        let new = NewSession(channel: phone.channel)
        await new.read()
        #expect(new.state == .reading && phone.daemon.calls.isEmpty)
        phone.daemon.answers = { _ in (200, #"{"projects":[{"path":"/w"}]}"#) }
        phone.relay.setComputerOnline(true)
        #expect(await waitUntil { new.state == .ready(["/w"]) })
    }

    @Test func everyOneHasAnIdOfItsOwn() async throws {
        let (phone, new) = try await opened { _ in (200, #"{"projects":[]}"#) }
        #expect(new.id.wholeMatch(of: /session-[0-9a-f]{32}/) != nil)
        #expect(NewSession(channel: phone.channel).id != new.id)
    }
}
