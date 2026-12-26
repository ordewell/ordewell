import CryptoKit
import Foundation
import Testing
@testable import OrdewellKit

/// Time that goes by only as the test says, waits ending in the order they are due.
@MainActor
final class DemoClock {
    private var waits: [(at: Int64, order: Int, done: CheckedContinuation<Void, Error>)] = []
    private var count = 0
    private(set) var now: Int64

    init(_ start: Int64) { now = start }

    func sleep(_ seconds: Double) async throws {
        let at = now + Int64((seconds * 1000).rounded())
        count += 1
        let order = count
        try await withCheckedThrowingContinuation { waits.append((at, order, $0)) }
    }

    func advance(_ seconds: Double) async {
        let end = now + Int64((seconds * 1000).rounded())
        await settle()
        while let next = waits.filter({ $0.at <= end }).min(by: { ($0.at, $0.order) < ($1.at, $1.order) }) {
            waits.removeAll { $0.order == next.order }
            now = max(now, next.at)
            next.done.resume()
            await settle()
        }
        now = end
    }

    /// Lets what was set off run up to its next wait.
    private func settle() async {
        for _ in 0..<40 { await Task.yield() }
    }

    func end() {
        for wait in waits { wait.done.resume(throwing: CancellationError()) }
        waits = []
    }
}

@MainActor
@Suite("the demo's computer")
struct DemoComputerTests {
    private struct Trace: Decodable {
        struct Step: Decodable {
            var wait: Double?
            var follow: String?
            var call: String?
            var body: String?
            var answer: String?
            var told: [String]?
        }

        var start: Int64
        var steps: [Step]
    }

    private static func mark(_ kind: String, _ text: String) throws -> String {
        let value = try JSONReader.parse(text).get()
        let hash = SHA256.hash(data: Data(value.jsonText.utf8)).map { String(format: "%02x", $0) }.joined()
        return "\(kind) \(hash.prefix(16))"
    }

    private static func body(_ outcome: ComputerChannel.Outcome) -> (status: Int, text: String)? {
        guard case .answer(let status, let body) = outcome else { return nil }
        return (status, String(decoding: body, as: UTF8.self))
    }

    /// packages/ui plays the demo to its end in the session page over a player of its own, and writes down what that one
    /// answers and tells: this one says the same, so what is proven there holds in the app.
    @Test func itAnswersAndTellsWhatThePageWasPlayedWith() async throws {
        let trace = try Fixtures.load(Trace.self, "ios/OrdewellKit/Tests/demo-trace.json")
        #expect(trace.steps.count > 50)
        let clock = DemoClock(trace.start)
        let computer = DemoComputer(try DemoRecording.bundled(), now: { clock.now }, sleep: { try await clock.sleep($0) })
        var told: [String] = []
        var sockets = 0
        for (at, step) in trace.steps.enumerated() {
            told = []
            var answer: String?
            if let wait = step.wait {
                await clock.advance(wait)
            } else if let path = step.follow {
                let socket = sockets
                sockets += 1
                _ = computer.channel.follow(path) { event in
                    guard case .frame(let data) = event, let text = Optional(String(decoding: data, as: UTF8.self)), let frame = try? JSONReader.parse(text).get() else { return }
                    told.append("\(socket) \((try? Self.mark(frame["type"]?.string ?? "", text)) ?? "")")
                }
            } else if let call = step.call {
                let parts = call.split(separator: " ", maxSplits: 1).map(String.init)
                let method = try #require(ChannelMethod(rawValue: parts[0]))
                let said = try #require(Self.body(await computer.channel.call(method, parts[1], body: Data((step.body ?? "").utf8))))
                answer = try Self.mark(String(said.status), said.text)
            }
            await clock.advance(0)
            #expect(answer == step.answer, "step \(at): \(step.call ?? step.follow ?? "a wait")")
            #expect(told == step.told ?? [], "step \(at): \(step.call ?? step.follow ?? "a wait")")
        }
        computer.end()
        clock.end()
    }

    @Test func theChannelIsOpenFromTheStartAndTellsNoOneAfterTheEnd() async throws {
        let clock = DemoClock(0)
        let computer = DemoComputer(try DemoRecording.bundled(), now: { clock.now }, sleep: { try await clock.sleep($0) })
        #expect(computer.channel.state == .open)
        var frames = 0
        let main = try #require(DemoRecording.bundled().sessions.first)
        let path = try SessionRoutes.streamPath(main, child: nil)
        let token = computer.channel.follow(path) { _ in frames += 1 }
        await clock.advance(5)
        #expect(frames > 3)
        let before = frames
        computer.channel.unfollow(token)
        await clock.advance(5)
        #expect(frames == before)
        _ = computer.channel.follow(path) { _ in frames += 1 }
        let last = frames
        computer.end()
        await clock.advance(60)
        #expect(frames == last)
        clock.end()
    }

    @Test func theAppsOwnListAndNewSessionReadIt() async throws {
        let clock = DemoClock(0)
        let computer = DemoComputer(try DemoRecording.bundled(), now: { clock.now }, sleep: { try await clock.sleep($0) })
        let list = SessionList(channel: computer.channel, sleep: { _ in try await Task.sleep(for: .seconds(60)) })
        list.setShowing(true)
        #expect(await waitUntil { list.sessions.count == 3 })
        #expect(list.problem == nil)
        #expect(list.sessions.first?.status == .running(done: 2, total: 8))
        #expect(list.sessions.contains { $0.status == .resting("Draft") })
        #expect(list.sessions.contains { $0.status == .resting("Settled") })
        list.setShowing(false)
        let new = NewSession(channel: computer.channel)
        #expect(await waitUntil { new.state != .reading })
        #expect(new.state == .ready(["/demo/recipe-box", "/demo/trail-map"]))
        computer.end()
        clock.end()
    }

    @Test func anUploadSaysThatItHasGoneAndAnythingElseIsRefusedInASentence() async throws {
        let computer = DemoComputer(try DemoRecording.bundled())
        var shares: [Double] = []
        let sent = await computer.channel.call(.post, "/api/sessions/demo-recipes/attachments", body: Data(#"{"name":"a.jpg","mime":"image/jpeg","data":"QUJD"}"#.utf8)) { shares.append($0) }
        #expect(Self.body(sent)?.status == 200)
        #expect(shares.last == 1)
        let refused = try #require(Self.body(await computer.channel.call(.post, "/api/plans/demo-recipes/isolation/discard", body: Data("{}".utf8))))
        #expect(refused.status == 409)
        #expect(refused.text.contains("The demo cannot do that."))
        let nonsense = try #require(Self.body(await computer.channel.call(.post, "/nowhere", body: Data("not json".utf8))))
        #expect(nonsense.status == 404)
        computer.end()
    }
}
