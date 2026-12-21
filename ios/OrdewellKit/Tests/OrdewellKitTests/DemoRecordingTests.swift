import Foundation
import Testing
@testable import OrdewellKit

@Suite("demo mode")
struct DemoRecordingTests {
    @Test func theBundledRecordingLoads() throws {
        let recording = try DemoRecording.bundled()
        #expect(recording.v == 1)
        #expect(!recording.computer.name.isEmpty)
        #expect(recording.sessions.count >= 2)
        for session in recording.sessions {
            #expect(!session.title.isEmpty && !session.goal.isEmpty, "\(session.id)")
            #expect(!session.events.isEmpty, "\(session.id)")
            #expect(session.events.map(\.at) == session.events.map(\.at).sorted(), "\(session.id) plays in order")
            #expect(Set(session.tasks.map(\.order)).count == session.tasks.count, "\(session.id) task orders are unique")
        }
        #expect(Set(recording.sessions.map(\.id)).count == recording.sessions.count)
    }

    @Test func playingASessionRevealsItsEventsOverTime() throws {
        let session = try #require(DemoRecording.bundled().sessions.first)
        let player = DemoPlayer(session: session)
        #expect(player.visibleEvents(at: -1).isEmpty)
        #expect(player.visibleEvents(at: 0).count == session.events.filter { $0.at <= 0 }.count)
        #expect(player.visibleEvents(at: player.duration) == session.events)
        let middle = player.duration / 2
        #expect(player.visibleEvents(at: middle) == session.events.filter { $0.at <= middle })
        #expect(player.isFinished(at: player.duration) && !player.isFinished(at: middle))
    }

    @Test func taskStatusFollowsThePlayback() throws {
        let session = try #require(DemoRecording.bundled().sessions.first)
        let player = DemoPlayer(session: session)
        let start = player.tasks(at: -1)
        #expect(start.map(\.status) == session.tasks.map(\.status))
        let end = player.tasks(at: player.duration)
        for event in session.events {
            if let order = event.task, let status = event.status {
                // The last update for each task wins.
                let last = session.events.last { $0.task == order && $0.status != nil }
                #expect(end.first { $0.order == order }?.status == last?.status, "task \(order) after \(status)")
            }
        }
    }

    @Test func aRecordingOfAnotherVersionIsRefused() {
        let json = Data(#"{"v":2,"computer":{"name":"x"},"sessions":[]}"#.utf8)
        #expect(throws: DemoRecording.LoadError.self) { try DemoRecording.decode(json) }
    }
}
