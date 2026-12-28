// The one switch, and what stands behind it (ADR-0088, "How a computer gets a
// credential"): Apple's question, this phone's device token, and a credential
// for each paired computer, handed over inside its session and taken back once
// it is not wanted. All of it is one worker's: it looks at what is wanted and
// what is kept, does the next thing, and looks again whenever either changed.
import Combine
import Foundation

public enum PushPermission: Sendable {
    case notAsked
    case refused
    case allowed
}

public enum PushSystemError: Error, Sendable {
    /// iOS gives this build no device token: it was signed without the permission.
    case notEntitled
}

/// iOS's side of it: UserNotifications and UIKit in the app, a stand-in in tests.
@MainActor
public protocol PushSystem: AnyObject {
    func permission() async -> PushPermission
    /// Shows Apple's question where it was not answered before.
    func ask() async -> Bool
    func deviceToken() async throws -> Data
    /// iOS lets no notice through any more, until the next `deviceToken`.
    func forgetDevice()
}

@MainActor
public final class PushNotifications: ObservableObject {
    public enum Setting: Equatable, Sendable {
        case off
        case on
        /// Wanted here, and not allowed in iOS's own settings.
        case refused
        /// This build cannot be notified.
        case impossible
    }

    static let key = "ordewell.notifications"
    static let offeredKey = "ordewell.notificationsOffered"

    @Published public private(set) var setting: Setting
    /// The short offer is to be shown.
    @Published public private(set) var offers = false
    /// The rooms of the computers whose Ordewell is too old to notify.
    @Published public private(set) var tooOld: Set<String> = []
    /// The rooms of the computers that cannot notify this phone yet, or now. Empty while the switch is off.
    @Published public private(set) var troubles: [String: Trouble] = [:]

    private let environment: PushEnvironment?
    private let system: PushSystem
    private let store: PushStore
    private let computers: ComputerStore
    private let endpoint: PushEndpoint
    private let defaults: UserDefaults
    private let hides: @MainActor () -> Bool
    private let sleep: @Sendable (Double) async throws -> Void
    private let now: @Sendable () -> Date
    private let spread: @Sendable (Double) -> Double

    /// Whether iOS has been asked what is allowed: until then nothing is taken for turned off.
    private var isKnown = false
    private var isEntitled = true
    /// Nothing else has the person's attention.
    private var isCalm = false
    private var isConnected = false
    private var token: String?
    private var identity: PhoneIdentity?
    private var kept: PushCredentials?
    /// Counts starts over: what the last keys were given is nothing to the next ones.
    private var era = 0
    /// Gives a paired computer's channel, opening it if no screen has.
    private var channel: ((String) -> ComputerChannel?)?
    private var watched: [String: (channel: ComputerChannel, watch: AnyCancellable)] = [:]
    /// The computers that have been seen to since they connected.
    private var seenTo: Set<String> = []
    private var worker: Task<Void, Never>?
    private var isStale = false
    private var restsUntil: Date?
    /// How long that was when it began, whatever the clock did since, and whether the clock is what it is for.
    private var restSeconds = 0.0
    private var restsForClock = false
    /// Until when a computer sends nothing, by its room: the endpoint refused it, which it says when it is asked.
    private var computerRests: [String: Date] = [:]
    /// iOS did not give a token when it was last asked.
    private var lacksToken = false
    private var wake: Task<Void, Never>?
    private var failures = 0
    private var watch: AnyCancellable?

    /// How long a computer, or a last word to the endpoint, is waited for.
    private static let callSeconds = 20.0
    private static let lastWordSeconds = 5.0
    private static let goodFor = 60.0 * 24 * 60 * 60

    /// `environment` is nil for a build that cannot be notified, and `hides` whether the app is locked with Face ID.
    public init(
        environment: PushEnvironment?, system: PushSystem, store: PushStore, computers: ComputerStore, endpoint: PushEndpoint = PushEndpoint(),
        defaults: UserDefaults = .standard, hides: @escaping @MainActor () -> Bool,
        sleep: @escaping @Sendable (Double) async throws -> Void = { try await Task.sleep(for: .seconds($0)) },
        now: @escaping @Sendable () -> Date = { Date() }, spread: @escaping @Sendable (Double) -> Double = { RelayFailure.spread($0) }
    ) {
        self.environment = environment
        self.system = system
        self.store = store
        self.computers = computers
        self.endpoint = endpoint
        self.defaults = defaults
        self.hides = hides
        self.sleep = sleep
        self.now = now
        self.spread = spread
        setting = environment == nil ? .impossible : .off
        // The new value, before the property holds it: the next turn of the main actor reads it.
        watch = computers.$computers.dropFirst().sink { [weak self] _ in Task { self?.computersChanged() } }
    }

    // MARK: - The person

    /// Turned on, Apple's question is asked if it never was.
    public func turn(on: Bool) async {
        guard setting != .impossible else { return }
        defaults.set(on, forKey: Self.key)
        if on { _ = await system.ask() } else { system.forgetDevice() }
        await refresh()
    }

    /// Reads again what iOS allows and gives, which may change whenever the app is not in front.
    public func refresh() async {
        if environment != nil {
            let permission = await system.permission()
            let wanted = defaults.bool(forKey: Self.key)
            setting = !isEntitled ? .impossible : !wanted ? .off : permission == .allowed ? .on : permission == .refused ? .refused : .off
        }
        isKnown = true
        if setting != .on { token = nil }
        // Whoever comes back may have set it right.
        if restsForClock { restsUntil = nil }
        lookAgain()
        guard setting == .on else { return }
        await readToken()
        lookAgain()
    }

    /// Asks every computer that is connected again: the person is looking.
    public func askAgain() {
        seenTo = []
        lookAgain()
    }

    private func readToken() async {
        do {
            let read = try await system.deviceToken().map { String(format: "%02x", $0) }.joined()
            lacksToken = false
            guard setting == .on, read != token else { return }
            token = read
            seenTo = []
        } catch PushSystemError.notEntitled {
            isEntitled = false
            setting = .impossible
        } catch {
            // Apple is out of reach: asked again when the app next comes to the front.
            lacksToken = true
        }
    }

    // MARK: - The offer

    /// Whether an offer would be on top of nothing: not a pairing, Face ID, a question or the demo.
    public func calmChanged(_ isCalm: Bool) {
        self.isCalm = isCalm
        // Taken away with no answer, it is made again at the next calm moment.
        if isCalm { offer() } else { offers = false }
    }

    /// Whether a paired computer is connected.
    func connectedChanged(_ isConnected: Bool) {
        self.isConnected = isConnected
        offer()
    }

    /// Either answer is the last one: after a no, the switch is the way back.
    public func answerOffer(turnsOn: Bool) {
        offers = false
        defaults.set(true, forKey: Self.offeredKey)
        if turnsOn { Task { await turn(on: true) } }
    }

    /// Once to everybody with a computer whom iOS never asked, however long ago it was paired.
    private func offer() {
        var isDue: Bool { isCalm && isConnected && !offers && setting == .off && !defaults.bool(forKey: Self.offeredKey) }
        guard isDue else { return }
        Task {
            guard await system.permission() == .notAsked, isDue else { return }
            offers = true
        }
    }

    // MARK: - What the links have

    func attach(channel: @escaping (String) -> ComputerChannel?) {
        self.channel = channel
    }

    /// The phone's keys, while the app is in front and unlocked.
    func identityChanged(_ identity: PhoneIdentity?) {
        self.identity = identity
        guard identity != nil else {
            wake?.cancel()
            wake = nil
            return
        }
        leaveKeys()
        if setting == .on, token == nil { Task { await readToken(); lookAgain() } }
        lookAgain()
    }

    /// Something is kept that may have to be taken back, which takes the phone's keys even with no computer left.
    var owes: Bool { environment != nil && (kept ?? (try? store.credentials()))?.isEmpty == false }

    /// Before the phone's keys are deleted: nothing signs for these credentials after that.
    func takeBackAll() async {
        let signer = identity?.relayKey
        identity = nil
        era += 1
        system.forgetDevice()
        token = nil
        guard let signer, environment != nil else { return }
        let lastWord = Task {
            // What the worker is in the middle of ends first, and takes back itself what it was just given.
            await worker?.value
            guard let all = kept ?? (try? store.credentials()) else { return }
            for value in all.retiring + all.computers.values.flatMap({ [$0.held, $0.next].compactMap { $0?.value } }) {
                guard !Task.isCancelled, (try? await endpoint.unregister(value, signer: signer)) != nil else { return }
            }
        }
        await withCheckedContinuation { (done: CheckedContinuation<Void, Never>) in
            var waiting: CheckedContinuation<Void, Never>? = done
            func finish() {
                waiting?.resume()
                waiting = nil
            }
            let timer = Task {
                try await sleep(Self.lastWordSeconds)
                lastWord.cancel()
                finish()
            }
            Task {
                await lastWord.value
                timer.cancel()
                finish()
            }
        }
    }

    /// The phone's keys are gone, and with them what all this was for.
    func forgetAll() throws {
        kept = nil
        seenTo = []
        try store.deleteAll()
    }

    // MARK: - What the extension is left

    /// The computers a notice may come from. One that removed this phone is none of them.
    var paired: [PairedComputer] { computers.computers.filter { $0.removedAt == nil } }

    private func computersChanged() {
        leaveKeys()
        lookAgain()
    }

    /// Whether the app is locked with Face ID may have changed.
    public func lockChanged() { leaveKeys() }

    private func leaveKeys() {
        let before = try? store.keys()
        guard let relay = identity?.relayKey.publicKey ?? before?.relay else { return }
        // A list that cannot be read yet names no computer, which is not to say that there is none.
        let known = computers.isUnread ? before?.computers ?? [] : paired.map { .init(room: $0.room, noise: $0.noise) }
        let keys = PushKeys(relay: relay, computers: known, hides: hides())
        if keys != before { try? store.write(keys) }
    }

    // MARK: - The worker

    private func lookAgain() {
        openChannels()
        isStale = true
        tell()
        guard worker == nil else { return }
        worker = Task {
            while isStale {
                isStale = false
                await work()
                tell()
            }
            worker = nil
        }
    }

    /// Only for a computer there is something to say to: a channel costs a ping every so often.
    private func openChannels() {
        for room in watched.keys where !paired.contains(where: { $0.room == room }) { watched[room] = nil }
        guard identity != nil else { return }
        for room in paired.map(\.room) where setting == .on || kept?.forgetting.contains(room) == true {
            // A computer that was forgotten and paired again has another.
            guard let channel = channel?(room), watched[room]?.channel !== channel else { continue }
            seenTo.remove(room)
            watched[room] = (channel, channel.$state.removeDuplicates().sink { [weak self] state in
                Task { self?.channelChanged(room, state) }
            })
        }
    }

    private func channelChanged(_ room: String, _ state: ComputerChannel.State) {
        if state == .open { lookAgain() } else {
            seenTo.remove(room)
            tell()
        }
    }

    /// Says anew which computers cannot notify this phone.
    private func tell() {
        var next: [String: Trouble] = [:]
        if setting == .on {
            let all = kept ?? (try? store.credentials())
            for room in paired.map(\.room) where !tooOld.contains(room) { next[room] = trouble(of: room, all) }
        }
        if next != troubles { troubles = next }
    }

    private func trouble(of room: String, _ all: PushCredentials?) -> Trouble? {
        guard let all else { return .later }
        // The last one works until another has arrived, but not with another device token.
        if let held = all.computers[room]?.held, token == nil || held.token == token {
            return computerRests[room].flatMap { $0 > now() ? .resting(until: $0) : nil }
        }
        if token == nil, lacksToken { return .later }
        if let until = restsUntil, until > now() { return restsForClock ? .clock : .resting(until: until) }
        return seenTo.contains(room) ? .unfinished : .waiting
    }

    /// Goes through all there is to do once, and stops short when something changed meanwhile: it is then called again.
    private func work() async {
        guard isKnown, let identity else { return }
        let current = era
        /// What was waited for may have outlived what it was for.
        var isOver: Bool { isStale || current != era }
        if kept == nil { kept = try? store.credentials() }
        guard kept != nil else { return }
        settle()
        openChannels()
        for room in kept!.forgetting.sorted() where isOpen(room) {
            await tellToForget(room, current)
            if isOver { return }
        }
        if setting == .on, let token, let environment {
            for room in paired.map(\.room) where isOpen(room) && !seenTo.contains(room) {
                await see(to: room, identity, token, environment, current)
                if isOver { return }
            }
        }
        // A build that cannot be notified asks nothing there: it has told its computers, and one that can does the rest.
        while environment != nil, let value = kept?.retiring.first, mayAsk() {
            do {
                try await endpoint.unregister(value, signer: identity.relayKey)
                guard current == era else { return }
                failures = 0
                kept?.retiring.removeAll { $0 == value }
                save()
            } catch {
                guard current == era else { return }
                rest(after: error)
            }
            if isOver { return }
        }
    }

    /// Whatever is held for a computer that is not to notify is one to take back.
    private func settle() {
        let rooms = Set(paired.map(\.room)), wanted = setting == .on ? rooms : []
        guard var next = kept else { return }
        for (room, computer) in next.computers where !wanted.contains(room) {
            next.retiring += [computer.held, computer.next].compactMap { $0?.value }
            next.computers[room] = nil
            next.forgetting.insert(room)
        }
        next.forgetting = next.forgetting.intersection(rooms).subtracting(wanted)
        guard next != kept else { return }
        kept = next
        save()
    }

    private func tellToForget(_ room: String, _ current: Int) async {
        // 403 and 404 are answers too: it holds none, or never could. Any other may be of one that never read it.
        guard case .answer(let status, _) = await call("phones.dropPush", room), [200, 403, 404].contains(status), current == era else { return }
        kept?.forgetting.remove(room)
        save()
    }

    /// Asks a computer that has just connected whether it holds a credential, and sees that it has a good one.
    private func see(to room: String, _ identity: PhoneIdentity, _ token: String, _ environment: PushEnvironment, _ current: Int) async {
        let answer = await call("phones.push", room)
        if isStale || current != era { return }
        guard case .answer(let status, let body) = answer, status == 200, let holds = Self.held(body) else {
            if case .answer(403, _) = answer { tooOld.insert(room) }
            // Asked again when it next connects.
            seenTo.insert(room)
            return
        }
        tooOld.remove(room)
        rests(room, for: Self.wait(body))
        if !holds, let lost = kept?.computers[room]?.held {
            kept?.retiring.append(lost.value)
            kept?.computers[room]?.held = nil
            save()
        }
        let unopened = store.marks().unopened
        func isGood(_ credential: PushCredential?) -> Bool {
            guard let credential else { return false }
            return credential.token == token && credential.environment == environment.rawValue && credential.unopened == unopened
                && now().timeIntervalSince(credential.madeAt) < Self.goodFor
        }
        if let next = kept?.computers[room]?.next, !isGood(next) {
            kept?.retiring.append(next.value)
            kept?.computers[room]?.next = nil
            save()
        }
        if kept?.computers[room]?.next == nil {
            if holds, isGood(kept?.computers[room]?.held) {
                seenTo.insert(room)
                return
            }
            guard mayAsk() else { return }
            do {
                let madeAt = now()
                let value = try await endpoint.register(token: token, environment: environment, signer: identity.relayKey)
                failures = 0
                guard current == era else {
                    try? await endpoint.unregister(value, signer: identity.relayKey)
                    return
                }
                kept?.computers[room, default: .init()].next = PushCredential(
                    value: value, token: token, environment: environment.rawValue, madeAt: madeAt, unopened: unopened
                )
                save()
            } catch {
                return current == era ? rest(after: error) : ()
            }
            if isStale { return }
        }
        await handOver(to: room, current)
    }

    private func handOver(to room: String, _ current: Int) async {
        guard let next = kept?.computers[room]?.next else { return }
        // One the Keychain does not keep could never be taken back, so no computer gets it before it is.
        guard save() else { return mayAsk() ? rest(after: PushEndpoint.Failure.failed) : () }
        let outcome = await call("phones.setPush", room, body: Data(JSONValue.object(["credential": .string(next.value)]).jsonText.utf8))
        guard current == era else { return }
        seenTo.insert(room)
        guard case .answer(let status, _) = outcome, status == 200 || status == 400, kept?.computers[room]?.next == next else { return }
        if status == 200 {
            if let old = kept?.computers[room]?.held { kept?.retiring.append(old.value) }
            kept?.computers[room]?.held = next
        } else {
            kept?.retiring.append(next.value)
        }
        kept?.computers[room]?.next = nil
        save()
    }

    private static func held(_ body: Data) -> Bool? {
        ((try? JSONSerialization.jsonObject(with: body)) as? [String: Any])?["held"] as? Bool
    }

    private static func wait(_ body: Data) -> Double? {
        ((try? JSONSerialization.jsonObject(with: body)) as? [String: Any])?["wait"] as? Double
    }

    /// The computer is asked again when it has waited.
    private func rests(_ room: String, for seconds: Double?) {
        guard let seconds, seconds > 0 else { return computerRests[room] = nil }
        let wait = min(seconds, RelayFailure.longestRest), until = now().addingTimeInterval(wait)
        computerRests[room] = until
        Task { [weak self, sleep] in
            try? await sleep(wait)
            guard let self, computerRests[room] == until else { return }
            computerRests[room] = nil
            seenTo.remove(room)
            lookAgain()
        }
    }

    private func isOpen(_ room: String) -> Bool { watched[room]?.channel.state == .open }

    /// One of the phone's own calls, given up after a while: a computer that says nothing holds up no other.
    private func call(_ route: String, _ room: String, body: Data = Data()) async -> ComputerChannel.Outcome {
        guard let channel = watched[room]?.channel, let request = SessionRoutes.bundled.listRequest(route) else { return .notMade("") }
        let sleep = sleep
        let call = Task { await channel.call(request.method, request.path, body: body) }
        let timer = Task {
            try await sleep(Self.callSeconds)
            call.cancel()
        }
        defer { timer.cancel() }
        return await call.value
    }

    @discardableResult
    private func save() -> Bool {
        guard let kept else { return false }
        return (try? store.write(kept)) != nil
    }

    // MARK: - Waiting, as the computer does

    /// Whether the endpoint may be asked now. If not, the worker is woken when it may.
    private func mayAsk() -> Bool {
        guard let end = restsUntil, end > now() else { return true }
        // A clock that was put back must not keep it for as long as that.
        let wait = min(end.timeIntervalSince(now()), restSeconds)
        restsUntil = now().addingTimeInterval(wait)
        wake?.cancel()
        wake = Task { [weak self, sleep] in
            guard (try? await sleep(wait)) != nil, !Task.isCancelled else { return }
            self?.lookAgain()
        }
        return false
    }

    private func rest(after error: Error) {
        let wait: Double
        restsForClock = error as? PushEndpoint.Failure == .clock
        if case PushEndpoint.Failure.asksToWait(let seconds) = error {
            wait = seconds
        } else if restsForClock {
            wait = 60
        } else {
            wait = min(60 * pow(2, Double(failures)), 3600)
            failures += 1
        }
        restSeconds = spread(wait)
        restsUntil = now().addingTimeInterval(restSeconds)
        _ = mayAsk()
    }
}
