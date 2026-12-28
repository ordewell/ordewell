import Foundation
import Testing
@testable import OrdewellKit

/// Apple's side of the phone, as a test says it is.
@MainActor
private final class FakeSystem: PushSystem {
    var permitted: PushPermission = .notAsked
    /// What the person answers when iOS asks.
    var answer = true
    var token = Data(repeating: 0xab, count: 32)
    var tokenFailure: Error?
    private(set) var asked = 0
    private(set) var tokens = 0
    private(set) var forgotten = 0

    func permission() async -> PushPermission { permitted }
    func ask() async -> Bool {
        if permitted == .notAsked {
            asked += 1
            permitted = answer ? .allowed : .refused
        }
        return permitted == .allowed
    }
    func deviceToken() async throws -> Data {
        tokens += 1
        if let tokenFailure { throw tokenFailure }
        return token
    }
    func forgetDevice() { forgotten += 1 }
}

/// The push endpoint as ADR-0088 has it answer a phone.
private final class FakeEndpoint: @unchecked Sendable {
    private let lock = NSLock()
    private var made: [String: String] = [:]
    private var log: [String] = []
    private var refusals: [(status: Int, retryAfter: String?, word: String?)] = []
    private var isDown = false
    private var held: [CheckedContinuation<Void, Never>]?

    /// The device token each live credential is for.
    var live: [String: String] { lock.withLock { made } }
    var requests: [String] { lock.withLock { log } }
    func refuseNext(_ status: Int, retryAfter: String? = nil, word: String? = nil) { lock.withLock { refusals.append((status, retryAfter, word)) } }
    var down: Bool {
        get { lock.withLock { isDown } }
        set { lock.withLock { isDown = newValue } }
    }

    /// Requests are made and wait for their answer until `release`.
    func hold() { lock.withLock { held = held ?? [] } }
    var holding: Int { lock.withLock { held?.count ?? 0 } }
    func release() {
        let waiting = lock.withLock {
            defer { held = nil }
            return held ?? []
        }
        for one in waiting { one.resume() }
    }

    func send(_ request: URLRequest) async throws -> (Data, HTTPURLResponse) {
        await withCheckedContinuation { go in
            let waits = lock.withLock { () -> Bool in
                held?.append(go)
                return held != nil
            }
            if !waits { go.resume() }
        }
        return try lock.withLock {
            log.append(request.url!.lastPathComponent)
            if isDown { throw URLError(.notConnectedToInternet) }
            func answer(_ status: Int, _ body: String = "", _ headers: [String: String] = [:]) -> (Data, HTTPURLResponse) {
                (Data(body.utf8), HTTPURLResponse(url: request.url!, statusCode: status, httpVersion: nil, headerFields: headers)!)
            }
            if !refusals.isEmpty {
                let (status, wait, word) = refusals.removeFirst()
                return answer(status, "", ["Retry-After": wait, "Ordewell-Relay-Refusal": word].compactMapValues { $0 })
            }
            switch try PushMessage.decode(String(decoding: request.httpBody!, as: UTF8.self)).get() {
            case .register(let token, _):
                let credential = "pc1_" + Base64URL.encode(Data((0..<32).map { _ in UInt8.random(in: .min ... .max) }))
                made[credential] = token
                return answer(200, try PushMessage.credential(credential).encoded())
            case .unregister(let credential):
                made[credential] = nil
                return answer(204)
            default: return answer(400)
            }
        }
    }
}

/// The daemon's three routes, as protocol/vectors/push.json's `handover` has them answer.
private final class FakeHolder: @unchecked Sendable {
    private let lock = NSLock()
    private var credential: String?
    private var failing: [String: (Int, String)?] = [:]
    private var waiting: Int?

    /// The relay asked it to send this phone nothing for so many seconds.
    var wait: Int? {
        get { lock.withLock { waiting } }
        set { lock.withLock { waiting = newValue } }
    }

    var held: String? {
        get { lock.withLock { credential } }
        set { lock.withLock { credential = newValue } }
    }
    /// Answers every call of a method so, or with nothing at all for nil.
    func fail(_ method: String, _ answer: (Int, String)?) { lock.withLock { failing[method] = .some(answer) } }
    func recover() { lock.withLock { failing = [:] } }

    func answer(_ call: FakeDaemon.Call) -> (status: Int, body: String)? {
        lock.withLock {
            guard call.path == "/api/phones/self/push" else { return (200, "{}") }
            if let failure = failing[call.method.rawValue] { return failure.map { ($0.0, $0.1) } }
            switch call.method {
            case .get: return (200, #"{"held":\#(credential != nil)\#(waiting.map { ",\"wait\":\($0)" } ?? "")}"#)
            case .put:
                let body = try? JSONDecoder().decode([String: String].self, from: Data(call.body.utf8))
                credential = body?["credential"]
                return (200, #"{"ok":true}"#)
            default:
                credential = nil
                return (200, #"{"ok":true}"#)
            }
        }
    }
}

/// What the test moves by hand: no wait passes until it says so.
private final class Clock: @unchecked Sendable {
    private let lock = NSLock()
    private var time = Date(timeIntervalSince1970: 1_797_500_000)
    private var waits: [(until: Date, wake: CheckedContinuation<Void, Never>)] = []
    private var slept: [Double] = []

    var now: Date { lock.withLock { time } }
    var asked: [Double] { lock.withLock { slept } }

    func sleep(_ seconds: Double) async throws {
        await withCheckedContinuation { wake in
            lock.withLock {
                slept.append(seconds)
                waits.append((time.addingTimeInterval(seconds), wake))
            }
        }
        try Task.checkCancellation()
    }

    /// Somebody sets the phone's clock: nobody has waited for that long.
    func set(by seconds: Double) {
        lock.withLock {
            time.addTimeInterval(seconds)
            waits = waits.map { ($0.until.addingTimeInterval(seconds), $0.wake) }
        }
    }

    func pass(_ seconds: Double) {
        let due = lock.withLock {
            time.addTimeInterval(seconds)
            let due = waits.filter { $0.until <= time }
            waits.removeAll { $0.until <= time }
            return due
        }
        for wait in due { wait.wake.resume() }
    }
}

@MainActor
private final class Running {
    var links: [ComputerLinks] = []
    var hides = false
}

@MainActor
@Suite("turning notifications on and off, and each computer's credential")
struct PushNotificationsTests {
    private let computer: FakeComputer
    private let relay: FakeRelay
    private let daemon = FakeDaemon()
    private let holder = FakeHolder()
    private let endpoint = FakeEndpoint()
    private let system = FakeSystem()
    private let keychain = MockKeychain()
    private let keys: PhoneKeyStore
    private let pushStore: PushStore
    private let store: ComputerStore
    private let defaults: UserDefaults
    private let clock = Clock()
    /// Keeps each app that was started alive to the end of the test.
    private let running = Running()

    init() throws {
        computer = try FakeComputer()
        computer.daemon = daemon
        relay = FakeRelay(computer: computer)
        keys = PhoneKeyStore(backend: keychain, sharedAccessGroup: "shared")
        pushStore = PushStore(backend: keychain, sharedAccessGroup: "shared")
        store = ComputerStore(file: scratchFile("push-\(UUID().uuidString)/computers.json"))
        defaults = try #require(UserDefaults(suiteName: "push-\(UUID().uuidString)"))
        let holder = holder
        daemon.answers = { holder.answer($0) }
    }

    /// The app as it starts: a second one stands for the next launch, with all that is kept.
    private func start(environment: PushEnvironment? = .sandbox, hides: Bool = false, calm: Bool = true) async -> (links: ComputerLinks, push: PushNotifications) {
        let endpoint = endpoint, clock = clock, sleeps = Sleeps()
        let push = PushNotifications(
            environment: environment, system: system, store: pushStore, computers: store,
            endpoint: PushEndpoint(now: { clock.now }, send: { try await endpoint.send($0) }),
            defaults: defaults, hides: { [weak running] in hides || running?.hides == true }, sleep: { try await clock.sleep($0) }, now: { clock.now }, spread: { $0 }
        )
        let links = ComputerLinks(store: store, keys: keys, sockets: relay, sleep: { try await sleeps.sleep($0, $1) })
        running.links.append(links)
        links.attach(push)
        links.setActive(true)
        push.calmChanged(calm)
        await push.refresh()
        return (links, push)
    }

    @discardableResult
    private func pair(_ links: ComputerLinks) async throws -> PairedComputer {
        let invite = relay.showCode()
        return try await links.pair(invite, name: invite.name!, phoneName: "iPhone", gated: false)
    }

    /// A phone with notifications on, whose computer has its credential.
    private func notified() async throws -> (links: ComputerLinks, push: PushNotifications, computer: PairedComputer, credential: String) {
        let (links, push) = await start()
        let paired = try await pair(links)
        await push.turn(on: true)
        #expect(await waitUntil { holder.held != nil && idle })
        return (links, push, paired, try #require(holder.held))
    }

    /// Nothing left to hand over or take back.
    private var idle: Bool {
        guard let kept = try? pushStore.credentials() else { return false }
        return kept.retiring.isEmpty && kept.forgetting.isEmpty && kept.computers.values.allSatisfy { $0.next == nil }
    }

    private func reconnect(_ links: ComputerLinks) {
        links.setActive(false)
        links.setActive(true)
    }

    private var asksOfTheComputer: Int { daemon.calls.filter { $0.method == .get && $0.path == "/api/phones/self/push" }.count }

    // MARK: - The question

    @Test func nothingIsAskedNorOpenedUntilThePersonTurnsItOn() async throws {
        let (links, push) = await start()
        let paired = try await pair(links)
        #expect(await waitUntil { links.state(of: paired) == .connected })
        try await Task.sleep(for: .milliseconds(50))
        #expect(push.setting == .off)
        #expect(system.asked == 0 && system.tokens == 0 && endpoint.requests.isEmpty)
        // Not even a channel, for a computer no screen shows.
        #expect(daemon.sessions == 1 && computer.messages.isEmpty)
    }

    @Test func aNoToTheOfferIsTheLastOfIt() async throws {
        let (links, push) = await start()
        #expect(!push.offers)
        let paired = try await pair(links)
        #expect(await waitUntil { push.offers })
        #expect(system.asked == 0)
        push.answerOffer(turnsOn: false)
        #expect(!push.offers)
        try links.remove(paired)
        try await pair(links)
        links.setActive(false)
        let (again, next) = await start()
        #expect(await waitUntil { again.states.values.contains(.connected) })
        try await Task.sleep(for: .milliseconds(50))
        #expect(!push.offers && !next.offers && system.asked == 0)
        // The switch is the way back.
        await next.turn(on: true)
        #expect(next.setting == .on && system.asked == 1)
    }

    @Test func aYesToTheOfferHasIOSAskAndTurnsItOn() async throws {
        let (links, push) = await start()
        try await pair(links)
        #expect(await waitUntil { push.offers })
        push.answerOffer(turnsOn: true)
        #expect(await waitUntil { push.setting == .on && holder.held != nil })
        #expect(!push.offers && system.asked == 1)
    }

    @Test func theOfferWaitsForACalmMomentAndIsMadeAgainIfItWasTakenAway() async throws {
        let (links, push) = await start(calm: false)
        let paired = try await pair(links)
        #expect(await waitUntil { links.state(of: paired) == .connected })
        try await Task.sleep(for: .milliseconds(50))
        #expect(!push.offers)
        push.calmChanged(true)
        #expect(await waitUntil { push.offers })
        // The app locked, or a pairing link opened, before it was answered.
        push.calmChanged(false)
        #expect(!push.offers)
        push.calmChanged(true)
        #expect(await waitUntil { push.offers })
    }

    @Test func nothingIsOfferedWhileNoComputerIsConnected() async throws {
        let (before, _) = await start(environment: nil)
        try await pair(before)
        before.setActive(false)
        let (links, push) = await start(calm: false)
        links.setActive(false)
        push.calmChanged(true)
        try await Task.sleep(for: .milliseconds(50))
        #expect(!push.offers)
        links.setActive(true)
        #expect(await waitUntil { push.offers })
    }

    @Test(arguments: [PushPermission.refused, .allowed])
    func whomIOSAskedBeforeIsOfferedNothing(_ answered: PushPermission) async throws {
        system.permitted = answered
        let (links, push) = await start()
        let paired = try await pair(links)
        #expect(await waitUntil { links.state(of: paired) == .connected })
        try await Task.sleep(for: .milliseconds(50))
        #expect(!push.offers)
    }

    /// The app was updated from a build that could not notify, with its computer already paired.
    @Test func aPhonePairedBeforeItsBuildCouldNotifyIsOffered() async throws {
        let (before, _) = await start(environment: nil)
        try await pair(before)
        before.setActive(false)
        let (_, push) = await start()
        #expect(await waitUntil { push.offers })
        #expect(system.asked == 0)
    }

    @Test func aComputerPairedAgainWhileItIsStillListedIsOffered() async throws {
        let (before, _) = await start(environment: nil)
        let paired = try await pair(before)
        before.setActive(false)
        try store.setRemoved(room: paired.room, at: clock.now)
        let (links, push) = await start()
        try await pair(links)
        #expect(await waitUntil { push.offers })
    }

    @Test func aPhoneThatAlreadyHadAnotherComputerIsOffered() async throws {
        try store.add(PairedComputer(room: "old", noise: "old", relay: PairingInvite.officialRelay, name: "Old", pairedAt: clock.now))
        try store.setRemoved(room: "old", at: clock.now)
        _ = try keys.loadOrCreateIdentity(gated: false, authentication: nil)
        let (links, push) = await start()
        try await pair(links)
        #expect(await waitUntil { push.offers })
    }

    @Test func aBuildThatCannotNotifyOffersNothingAndSaysSo() async throws {
        let (links, push) = await start(environment: nil)
        try await pair(links)
        await push.turn(on: true)
        try await Task.sleep(for: .milliseconds(50))
        #expect(push.setting == .impossible && !push.offers)
        #expect(system.asked == 0 && system.tokens == 0 && endpoint.requests.isEmpty)
    }

    /// The build asks for the permission and its profile has not got it: iOS says so only when asked for a token.
    @Test func aProfileWithoutThePermissionIsFoundOut() async throws {
        system.tokenFailure = PushSystemError.notEntitled
        let (links, push) = await start()
        try await pair(links)
        await push.turn(on: true)
        #expect(await waitUntil { push.setting == .impossible })
        await push.refresh()
        #expect(push.setting == .impossible && system.tokens == 1 && endpoint.requests.isEmpty)
    }

    @Test func aNoToApplesQuestionIsShownAndUndoneInIOSSettings() async throws {
        system.answer = false
        let (links, push) = await start()
        try await pair(links)
        await push.turn(on: true)
        #expect(push.setting == .refused)
        #expect(endpoint.requests.isEmpty)
        system.permitted = .allowed
        await push.refresh()
        #expect(push.setting == .on)
        #expect(await waitUntil { holder.held != nil })
        #expect(system.asked == 1)
    }

    // MARK: - Handing it over

    @Test func eachComputerIsHandedACredentialOfItsOwn() async throws {
        let (_, push, _, credential) = try await notified()
        #expect(push.setting == .on)
        #expect(endpoint.live == [credential: String(repeating: "ab", count: 32)])
        #expect(endpoint.requests == ["register"])
        #expect(try pushStore.credentials().computers[computer.room]?.held?.value == credential)
    }

    @Test func aComputerThatHoldsItIsAskedAndLeftAlone() async throws {
        let (links, _, _, credential) = try await notified()
        let before = asksOfTheComputer
        reconnect(links)
        #expect(await waitUntil { asksOfTheComputer > before })
        try await Task.sleep(for: .milliseconds(50))
        #expect(holder.held == credential && endpoint.requests == ["register"])
    }

    /// Apple said the token was dead, or another daemon's files took the place of this one's.
    @Test func aComputerThatLostItGetsANewOneAndTheOldIsTakenBack() async throws {
        let (links, _, _, old) = try await notified()
        holder.held = nil
        reconnect(links)
        #expect(await waitUntil { holder.held != nil && idle })
        #expect(holder.held != old)
        #expect(endpoint.live.keys.sorted() == [holder.held])
    }

    @Test func anotherDeviceTokenANoticeThatDidNotOpenAndAgeEachMakeANewOne() async throws {
        let (links, push, _, first) = try await notified()
        system.token = Data(repeating: 0xcd, count: 32)
        await push.refresh()
        #expect(await waitUntil { holder.held != first && idle })
        let made = try #require(holder.held)
        #expect(endpoint.live == [made: String(repeating: "cd", count: 32)])

        let second = holder.held
        try pushStore.write(PushMarks(seen: [:], unopened: 1))
        reconnect(links)
        #expect(await waitUntil { holder.held != second && idle })
        let third = holder.held
        clock.pass(60 * 86400 - 1)
        let asks = asksOfTheComputer
        reconnect(links)
        #expect(await waitUntil { asksOfTheComputer > asks })
        try await Task.sleep(for: .milliseconds(50))
        #expect(holder.held == third)
        clock.pass(1)
        reconnect(links)
        #expect(await waitUntil { holder.held != third && idle })
        #expect(endpoint.live.count == 1)
    }

    /// The old one works until the new has arrived, and the new one is not made twice.
    @Test func oneNotKnownToHaveArrivedIsHandedOverAgain() async throws {
        let (links, _, _, old) = try await notified()
        try pushStore.write(PushMarks(seen: [:], unopened: 1))
        holder.fail("PUT", (500, #"{"error":"disk full"}"#))
        reconnect(links)
        #expect(await waitUntil { (try? pushStore.credentials().computers[computer.room]?.next) != nil && endpoint.live.count == 2 })
        #expect(holder.held == old && endpoint.live[old] != nil)
        let made = try #require(try pushStore.credentials().computers[computer.room]?.next?.value)

        holder.recover()
        // Even by the next launch of the app.
        links.setActive(false)
        _ = await start()
        #expect(await waitUntil { holder.held == made && idle })
        #expect(endpoint.live.keys.sorted() == [made])
        #expect(endpoint.requests.filter { $0 == "register" }.count == 2)
    }

    @Test func aDaemonFromBeforeTheseRoutesIsNamed() async throws {
        holder.fail("GET", (403, #"{"error":"no"}"#))
        let (links, push) = await start()
        try await pair(links)
        await push.turn(on: true)
        #expect(await waitUntil { push.tooOld == [computer.room] })
        #expect(endpoint.requests.isEmpty)
        holder.recover()
        reconnect(links)
        #expect(await waitUntil { holder.held != nil })
        #expect(push.tooOld.isEmpty)
    }

    /// A computer that never answers holds up neither another nor what is to be taken back.
    @Test func aCallThatGetsNoAnswerIsGivenUp() async throws {
        let (links, push, _, _) = try await notified()
        let (asked, clocks) = (asksOfTheComputer, clock.asked.count)
        holder.fail("GET", nil)
        reconnect(links)
        #expect(await waitUntil { asksOfTheComputer == asked + 1 && clock.asked.count > clocks })
        await push.turn(on: false)
        try await Task.sleep(for: .milliseconds(50))
        #expect(endpoint.live.count == 1)
        clock.pass(20)
        // On the same connection still.
        #expect(await waitUntil { endpoint.live.isEmpty && holder.held == nil && idle })
    }

    // MARK: - Waiting as asked

    @Test func aRefusalIsWaitedOutForAsLongAsItSays() async throws {
        endpoint.refuseNext(503, retryAfter: "1800")
        let (links, push) = await start()
        try await pair(links)
        await push.turn(on: true)
        #expect(await waitUntil { clock.asked.contains(1800) })
        // Coming back to the app does not end the wait.
        reconnect(links)
        #expect(await waitUntil { asksOfTheComputer == 2 && clock.asked.filter { $0 == 1800 }.count > 1 && clock.asked.last == 1800 })
        #expect(endpoint.requests.count == 1)
        clock.pass(1800)
        #expect(await waitUntil { holder.held != nil })
        #expect(endpoint.requests.count == 2)
    }

    @Test func noAnswerIsWaitedOutLongerEachTimeUpToAnHour() async throws {
        endpoint.down = true
        let (links, push) = await start()
        try await pair(links)
        await push.turn(on: true)
        for (count, wait) in [60.0, 120, 240, 480, 960, 1920, 3600, 3600].enumerated() {
            #expect(await waitUntil { endpoint.requests.count == count + 1 && clock.asked.last == wait }, "\(clock.asked)")
            // At rest now: the clock moved while a call is out would end that too.
            if count == 7 { endpoint.down = false }
            clock.pass(wait)
        }
        #expect(await waitUntil { holder.held != nil })
    }

    // MARK: - What the person is told

    private func said(_ push: PushNotifications, _ links: ComputerLinks) -> String? { push.problem(links: links.states) }
    private func clockTime(in seconds: Double) -> String { clock.now.addingTimeInterval(seconds).formatted(date: .omitted, time: .shortened) }

    @Test func nothingIsSaidWhileAllIsWell() async throws {
        let (links, push, _, _) = try await notified()
        #expect(await waitUntil { push.troubles.isEmpty })
        #expect(said(push, links) == nil)
        // The computer has it, and goes on without this phone.
        relay.setComputerOnline(false)
        #expect(await waitUntil { links.states.values.contains(.computerOffline) })
        #expect(said(push, links) == nil)
        links.setActive(false)
        let (again, next) = await start()
        #expect(await waitUntil { again.states.values.contains(.computerOffline) })
        #expect(next.setting == .on && said(next, again) == nil)
    }

    /// Push off or without Apple's key, the relay stopped, an address's limit and a used-up day.
    @Test(arguments: [(503, "3600", "push-off"), (503, "3600", "stopped"), (429, "60", "address-limit"), (429, "2400", "day-full")])
    func aRefusalIsSaidUntilItIsOver(_ status: Int, _ wait: String, _ word: String) async throws {
        endpoint.refuseNext(status, retryAfter: wait, word: word)
        let (links, push) = await start()
        try await pair(links)
        await push.turn(on: true)
        let again = clockTime(in: Double(wait)!)
        #expect(await waitUntil { said(push, links) == "Notifications are not working right now. Trying again at \(again)." && clock.asked.contains(Double(wait)!) })
        #expect(push.setting == .on && holder.held == nil)
        // The screen is drawn again without being asked to.
        var draws = 0
        let watch = push.objectWillChange.sink { draws += 1 }
        clock.pass(Double(wait)!)
        #expect(await waitUntil { holder.held != nil && said(push, links) == nil })
        #expect(draws > 0)
        watch.cancel()
    }

    @Test func anEndpointThatIsAwayIsSaid() async throws {
        endpoint.down = true
        let (links, push) = await start()
        try await pair(links)
        await push.turn(on: true)
        let again = clockTime(in: 60)
        #expect(await waitUntil { said(push, links) == "Notifications are not working right now. Trying again at \(again)." })
    }

    @Test func aComputerThatIsOffWhenItIsTurnedOnIsNamed() async throws {
        let (links, push) = await start()
        try await pair(links)
        relay.setComputerOnline(false)
        #expect(await waitUntil { links.states.values.contains(.computerOffline) })
        await push.turn(on: true)
        #expect(await waitUntil { said(push, links) == "Open Ordewell while Alex’s Mac Studio is on to finish turning this on." })
        relay.setComputerOnline(true)
        #expect(await waitUntil { holder.held != nil && said(push, links) == nil })
    }

    @Test func aComputerThatDoesNotTakeItIsNamed() async throws {
        holder.fail("PUT", (500, "{}"))
        let (links, push) = await start()
        try await pair(links)
        await push.turn(on: true)
        #expect(await waitUntil { said(push, links) == "Open Ordewell while Alex’s Mac Studio is on to finish turning this on." })
    }

    /// Apple or the relay forgot it, and so did the computer.
    @Test func aLostOneIsSaidUntilAnotherIsHandedOver() async throws {
        let (links, push, _, old) = try await notified()
        holder.held = nil
        endpoint.refuseNext(503, retryAfter: "3600", word: "push-off")
        reconnect(links)
        #expect(await waitUntil { said(push, links)?.hasPrefix("Notifications are not working right now. Trying again at") == true })
        links.setActive(false)
        // The next launch knows it, before the computer is there to be asked.
        relay.setComputerOnline(false)
        let (again, next) = await start()
        #expect(await waitUntil { said(next, again) == "Open Ordewell while Alex’s Mac Studio is on to finish turning this on." })
        relay.setComputerOnline(true)
        clock.pass(3600)
        #expect(await waitUntil { holder.held != nil && holder.held != old && said(next, again) == nil })
    }

    @Test func nothingIsSaidWhileTheOldOneStillWorks() async throws {
        let (links, push, _, old) = try await notified()
        clock.pass(60 * 86400)
        endpoint.refuseNext(429, retryAfter: "3600", word: "day-full")
        reconnect(links)
        #expect(await waitUntil { endpoint.requests == ["register", "register"] && clock.asked.contains(3600) })
        #expect(holder.held == old && said(push, links) == nil)
    }

    @Test func aWrongClockIsNamedAndSettingItRightEndsTheWait() async throws {
        endpoint.refuseNext(401, word: "stale")
        endpoint.refuseNext(401, word: "stale")
        let (links, push) = await start()
        try await pair(links)
        await push.turn(on: true)
        let words = "This device’s clock is wrong, so notifications are not working. Turn on Set Automatically in Settings > General > Date & Time."
        #expect(await waitUntil { said(push, links) == words && clock.asked.contains(60) })
        clock.pass(60)
        #expect(await waitUntil { endpoint.requests.count == 2 && clock.asked.filter { $0 == 60 }.count == 2 })
        #expect(said(push, links) == words)
        // Back from iOS Settings, where it was set right: nobody waits for what is over.
        clock.set(by: -3 * 3600)
        await push.refresh()
        #expect(await waitUntil { holder.held != nil && said(push, links) == nil })
    }

    @Test func aClockPutBackMakesNoWaitLonger() async throws {
        endpoint.refuseNext(503, retryAfter: "120", word: "push-off")
        let (links, push) = await start()
        try await pair(links)
        await push.turn(on: true)
        #expect(await waitUntil { clock.asked.contains(120) })
        clock.set(by: -3 * 3600)
        let waits = clock.asked.count
        await push.refresh()
        reconnect(links)
        #expect(await waitUntil { clock.asked.count > waits && clock.asked.last == 120 })
        clock.pass(120)
        #expect(await waitUntil { holder.held != nil })
    }

    /// The phone's own part is done, and only the computer hears what the relay says to it.
    @Test func aComputerThatIsRefusedTellsThePhone() async throws {
        let (links, push, _, credential) = try await notified()
        holder.wait = 1800
        push.askAgain()
        let again = clockTime(in: 1800)
        #expect(await waitUntil { said(push, links) == "Notifications are not working right now. Trying again at \(again)." })
        #expect(holder.held == credential && endpoint.requests == ["register"])
        // Asked again once it is over, on the same connection.
        #expect(await waitUntil { clock.asked.contains(1800) })
        holder.wait = nil
        let asks = asksOfTheComputer
        clock.pass(1800)
        #expect(await waitUntil { asksOfTheComputer > asks && said(push, links) == nil })
        // Whatever it says, no longer than the longest wait there is.
        holder.wait = 900_000
        push.askAgain()
        #expect(await waitUntil { clock.asked.contains(4500) })
    }

    @Test func aTokenAppleDoesNotGiveIsSaid() async throws {
        system.tokenFailure = URLError(.timedOut)
        let (links, push) = await start()
        try await pair(links)
        await push.turn(on: true)
        #expect(await waitUntil { said(push, links) == "Notifications are not working right now. Open Ordewell again later." })
        system.tokenFailure = nil
        await push.refresh()
        #expect(await waitUntil { holder.held != nil && said(push, links) == nil })
    }

    @Test func severalComputersAreToldApart() throws {
        let key = Base64URL.encode(Data(repeating: 1, count: 32))
        let computers = ["a": "Studio", "b": "Laptop"].map { PairedComputer(room: $0, noise: key, relay: PairingInvite.officialRelay, name: $1, pairedAt: clock.now) }.sorted { $0.room < $1.room }
        let until = clock.now.addingTimeInterval(600)
        func said(_ troubles: [String: PushNotifications.Trouble], _ links: [String: ComputerLink.State] = [:]) -> String? {
            PushNotifications.problem(troubles, computers: computers, links: links)
        }
        #expect(said([:]) == nil)
        #expect(said(["b": .resting(until: until)]) == "Notifications from Laptop are not working right now. Trying again at \(clockTime(in: 600)).")
        #expect(said(["a": .resting(until: until), "b": .resting(until: until)]) == "Notifications are not working right now. Trying again at \(clockTime(in: 600)).")
        #expect(said(["a": .unfinished, "b": .unfinished]) == "Open Ordewell while Studio and Laptop are on to finish turning this on.")
        #expect(said(["a": .waiting, "b": .unfinished], ["a": .connected]) == "Open Ordewell while Laptop is on to finish turning this on.")
        #expect(said(["a": .waiting], ["a": .connecting]) == "Turning on for Studio.")
        // Set up already, over the relay that also takes the notices: it may be shut for the computer too, or for this phone alone.
        #expect(said([:], ["a": .retrying(.resting(until: until))]) == "Notifications may not arrive right now. Trying again at \(clockTime(in: 600)).")
        #expect(PushNotifications.problem([:], computers: [PairedComputer(room: "c", noise: key, relay: "wss://relay.example", name: "Own", pairedAt: clock.now)], links: ["c": .retrying(.resting(until: until))]) == nil)
        #expect(said([:], ["a": .retrying(.unreachable)]) == nil)
        // The way to the computer is what is shut, and not the computer.
        #expect(said(["a": .waiting, "b": .waiting], ["a": .retrying(.resting(until: until)), "b": .retrying(.resting(until: until))]) == "Notifications are not working right now. Trying again at \(clockTime(in: 600)).")
        #expect(said(["a": .waiting], ["a": .retrying(.rateLimited)]) == "Notifications are not working right now. Open Ordewell again later.")
        #expect(said(["a": .waiting], ["a": .retrying(.unreachable)]) == "Notifications are not working right now. Open Ordewell again later.")
        #expect(said(["a": .waiting], ["a": .notAnswering]) == "Open Ordewell while Studio is on to finish turning this on.")
        #expect(said(["a": .waiting], ["a": .retrying(.clock)])?.hasPrefix("This device’s clock is wrong") == true)
    }

    // MARK: - Taking it back

    /// A build made without notifications has nothing to ask the endpoint, which may not even be its own.
    @Test func aBuildThatCannotNotifyAsksTheEndpointNothing() async throws {
        let (links, _, _, credential) = try await notified()
        links.setActive(false)
        let (without, _) = await start(environment: nil)
        // The computer has it no more, so nobody sends with it.
        #expect(await waitUntil { holder.held == nil && (try? pushStore.credentials().forgetting) == [] })
        try await Task.sleep(for: .milliseconds(50))
        #expect(endpoint.requests == ["register"])
        #expect(try pushStore.credentials().retiring == [credential])
        without.setActive(false)
        // One that can takes it back.
        defaults.set(false, forKey: PushNotifications.key)
        _ = await start()
        #expect(await waitUntil { endpoint.live.isEmpty && idle })
    }

    @Test func turnedOffItIsTakenBackHereAndAtTheComputer() async throws {
        let (_, push, _, _) = try await notified()
        await push.turn(on: false)
        #expect(push.setting == .off)
        // At once, with no connection needed: iOS lets nothing more through.
        #expect(system.forgotten == 1)
        #expect(await waitUntil { holder.held == nil && endpoint.live.isEmpty && idle })
        #expect(try pushStore.credentials().isEmpty)
    }

    @Test func turnedOffWithNoConnectionItIsTakenBackLater() async throws {
        let (links, push, _, credential) = try await notified()
        endpoint.down = true
        relay.setComputerOnline(false)
        #expect(await waitUntil { links.states.values.contains(.computerOffline) })
        await push.turn(on: false)
        #expect(await waitUntil { endpoint.requests.last == "unregister" })
        #expect(try pushStore.credentials().retiring == [credential])

        links.setActive(false)
        endpoint.down = false
        relay.setComputerOnline(true)
        let (_, next) = await start()
        #expect(await waitUntil { holder.held == nil && endpoint.live.isEmpty && idle })
        #expect(next.setting == .off)
    }

    @Test func turnedOffWhileOneIsBeingMadeNoComputerIsHandedIt() async throws {
        let (links, push) = await start()
        try await pair(links)
        endpoint.hold()
        await push.turn(on: true)
        #expect(await waitUntil { endpoint.holding == 1 })
        await push.turn(on: false)
        endpoint.release()
        #expect(await waitUntil { endpoint.requests == ["register", "unregister"] && idle })
        #expect(endpoint.live.isEmpty && !daemon.calls.contains { $0.method == .put })
    }

    /// The computer turns a call away unread while it is busy.
    @Test func aBusyComputerIsToldAgain() async throws {
        let (links, push, _, _) = try await notified()
        holder.fail("DELETE", (429, "{}"))
        await push.turn(on: false)
        #expect(await waitUntil { endpoint.live.isEmpty && daemon.calls.last?.method == .delete })
        #expect(try pushStore.credentials().forgetting == [computer.room])
        holder.recover()
        reconnect(links)
        #expect(await waitUntil { holder.held == nil && idle })
    }

    /// One that is not kept could never be taken back.
    @Test func oneThatCannotBeKeptIsNotHandedOver() async throws {
        let (links, push) = await start()
        try await pair(links)
        keychain.refuseWrites(of: ["push-credentials"])
        await push.turn(on: true)
        #expect(await waitUntil { endpoint.requests == ["register"] && clock.asked.contains(60) })
        let (asks, rests) = (asksOfTheComputer, clock.asked.filter { $0 == 60 }.count)
        await push.refresh()
        #expect(await waitUntil { asksOfTheComputer == asks + 1 && clock.asked.filter { $0 == 60 }.count > rests })
        #expect(holder.held == nil)
        keychain.refuseWrites(of: [])
        clock.pass(60)
        #expect(await waitUntil { holder.held != nil && idle })
        #expect(endpoint.requests == ["register"])
    }

    @Test func aForgottenComputersIsTakenBackAndItsKeysGoWithIt() async throws {
        let (links, _, paired, credential) = try await notified()
        #expect(try pushStore.keys()?.computers == [.init(room: paired.room, noise: paired.noise)])
        endpoint.down = true
        try links.remove(paired)
        #expect(await waitUntil { (try? pushStore.credentials().retiring) == [credential] && (try? pushStore.keys()?.computers) == [] })
        // With no computer left to connect to, the next launch still takes it back.
        links.setActive(false)
        endpoint.down = false
        let (again, _) = await start()
        #expect(await waitUntil { endpoint.live.isEmpty && idle })
        #expect(again.keyProblem == nil)
    }

    @Test func aComputerThatRemovedThisPhoneCanNoLongerNotifyIt() async throws {
        let (links, _, paired, _) = try await notified()
        let phone = try #require(try keys.identity()).relayKey.publicKey
        relay.remove(phone)
        #expect(await waitUntil { store.computers.first?.removedAt != nil })
        #expect(await waitUntil { endpoint.live.isEmpty && idle })
        #expect(try pushStore.keys()?.computers == [])
        #expect(links.state(of: paired) == .removed)
    }

    @Test func pairedAgainTheComputerGetsANewOne() async throws {
        let (links, _, _, old) = try await notified()
        // The computer's entry for the phone is new, and holds none.
        holder.held = nil
        try await pair(links)
        #expect(await waitUntil { holder.held != nil && idle })
        #expect(endpoint.live[old] == nil && endpoint.live.count == 1)
    }

    @Test func startingOverTakesEverythingBackBeforeTheKeysGo() async throws {
        let (links, _, _, _) = try await notified()
        try await links.startOver(lock: AppLock(defaults: defaults) { _, _ in })
        #expect(endpoint.live.isEmpty && endpoint.requests == ["register", "unregister"])
        #expect(keychain.items.isEmpty)
        // The next pairing is a new phone's, and is notified as the last was.
        try await pair(links)
        #expect(await waitUntil { holder.held.map { endpoint.live[$0] != nil } ?? false })
    }

    @Test func startingOverTakesBackOneThatIsStillBeingMade() async throws {
        let (links, push) = await start()
        try await pair(links)
        endpoint.hold()
        await push.turn(on: true)
        #expect(await waitUntil { endpoint.holding == 1 })
        let lock = AppLock(defaults: defaults) { _, _ in }
        let over = Task { try await links.startOver(lock: lock) }
        try await Task.sleep(for: .milliseconds(20))
        endpoint.release()
        try await over.value
        #expect(endpoint.requests == ["register", "unregister"] && endpoint.live.isEmpty)
        #expect(holder.held == nil && keychain.items.isEmpty)
    }

    @Test func startingOverDoesNotWaitForAnEndpointThatSaysNothing() async throws {
        let (links, _, _, _) = try await notified()
        endpoint.hold()
        let lock = AppLock(defaults: defaults) { _, _ in }
        let over = Task { try await links.startOver(lock: lock) }
        #expect(await waitUntil { endpoint.holding == 1 && clock.asked.last == 5 })
        clock.pass(5)
        try await over.value
        #expect(keychain.items.isEmpty)
        endpoint.release()
    }

    @Test func startingOverDoesNotWaitForAnEndpointThatIsAway() async throws {
        let (links, _, _, _) = try await notified()
        endpoint.down = true
        try await links.startOver(lock: AppLock(defaults: defaults) { _, _ in })
        #expect(keychain.items.isEmpty && store.computers.isEmpty)
        #expect(system.forgotten == 1)
    }

    /// A deleted app leaves its Keychain behind, and not its settings.
    @Test func whatADeletedAppLeftIsTakenBack() async throws {
        let (links, _, paired, _) = try await notified()
        links.setActive(false)
        // Not by the app that was deleted, whatever it was still at.
        endpoint.down = true
        try store.remove(room: paired.room)
        try await Task.sleep(for: .milliseconds(50))
        endpoint.down = false
        defaults.removeObject(forKey: PushNotifications.key)
        let (_, push) = await start()
        #expect(await waitUntil { endpoint.live.isEmpty && idle })
        #expect(keychain.askedSilently)
        #expect(push.setting == .off)
    }

    // MARK: - What the extension is left

    @Test func anUpdateLeavesTheExtensionTheKeysOfThoseAlreadyPaired() async throws {
        // The app as it was before: paired, and nothing of push anywhere.
        let old = ComputerLinks(store: store, keys: keys, sockets: relay)
        old.setActive(true)
        let paired = try await pair(old)
        old.setActive(false)
        #expect(try pushStore.keys() == nil)
        let identity = try #require(try keys.identity())

        let (links, _) = await start(hides: true)
        #expect(await waitUntil { links.state(of: paired) == .connected })
        #expect(try pushStore.keys() == PushKeys(relay: identity.relayKey.publicKey, computers: [.init(room: paired.room, noise: paired.noise)], hides: true))
        #expect(try keys.identity()?.relayKey.publicKey == identity.relayKey.publicKey)
        #expect(store.computers == [paired])
    }

    @Test func aListThatCannotBeReadYetTakesNoKeyFromTheExtension() async throws {
        let (links, _, paired, _) = try await notified()
        links.setActive(false)
        try FileManager.default.setAttributes([.posixPermissions: 0], ofItemAtPath: store.file.path)
        let late = ComputerStore(file: store.file)
        let push = PushNotifications(environment: .sandbox, system: system, store: pushStore, computers: late, defaults: defaults, hides: { true })
        push.lockChanged()
        #expect(try pushStore.keys()?.computers.map(\.room) == [paired.room])
        #expect(try pushStore.keys()?.hides == true)
        try FileManager.default.setAttributes([.posixPermissions: 0o600], ofItemAtPath: store.file.path)
    }

    @Test func theLockAndWhatNoticesSayChangeTogether() async throws {
        let (_, push, _, _) = try await notified()
        try keys.setConnectionKeyGated(true, notices: pushStore)
        #expect(try pushStore.keys()?.hides == true)
        try keys.setConnectionKeyGated(false, notices: pushStore)
        #expect(try pushStore.keys()?.hides == false)
        running.hides = true
        push.lockChanged()
        #expect(try pushStore.keys()?.hides == true)
        running.hides = false
        push.lockChanged()
        // A lock that did not come on leaves the notices as they were.
        keychain.refuseGatedWrites()
        #expect(throws: (any Error).self) { try keys.setConnectionKeyGated(true, notices: pushStore) }
        #expect(try pushStore.keys()?.hides == false)
    }
}

@Suite("which of Apple's two push services a build's device token is for")
struct PushEnvironmentTests {
    private func profile(_ entitlements: String) -> Data {
        // A profile is a signed message with the property list readable in it.
        Data([0x30, 0x82, 0xff, 0x00]) + Data("""
        <?xml version="1.0" encoding="UTF-8"?>
        <!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
        <plist version="1.0"><dict><key>Name</key><string>x</string><key>Entitlements</key><dict>\(entitlements)</dict></dict></plist>
        """.utf8) + Data([0x00, 0xfe, 0x31])
    }

    @Test func itIsTheOneItsProfileNames() {
        func environment(_ profile: Data?, asks: Bool = true, bundle: String = "ai.ordewell.app", simulator: Bool = false) -> PushEnvironment? {
            .ofBuild(asks: asks, bundle: bundle, profile: profile, simulator: simulator)
        }
        let key = "<key>aps-environment</key>"
        #expect(environment(profile("\(key)<string>development</string>")) == .sandbox)
        #expect(environment(profile("\(key)<string>production</string>")) == .production)
        // The App Store takes the profile out.
        #expect(environment(nil) == .production)
        #expect(environment(nil, simulator: true) == .sandbox)
        // A free team's profile, a build made without the permission, and one Apple knows by a name the relay does not send to.
        #expect(environment(profile("")) == nil)
        #expect(environment(Data("no profile".utf8)) == nil)
        #expect(environment(profile("\(key)<string>development</string>"), asks: false) == nil)
        #expect(environment(nil, asks: false, simulator: true) == nil)
        #expect(environment(profile("\(key)<string>development</string>"), bundle: "com.example.ordewell") == nil)
    }
}
