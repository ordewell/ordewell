// The phone's end of ADR-0090 over one paired computer's link: calls and
// streams for the app's screens, and the clocks `PhoneChannel` leaves to its
// holder. It outlives each link, so a screen keeps it across sleep and a
// network change; what was under way when a link broke is said to have ended,
// and nothing is ever sent again from here.
import Foundation

/// What answers a channel that no computer is behind: the demo.
@MainActor
protocol ChannelStandIn: AnyObject {
    func call(_ method: ChannelMethod, _ path: String, body: Data) async -> ComputerChannel.Outcome
    func follow(_ path: String, _ token: ComputerChannel.StreamToken, _ listener: @escaping (ComputerChannel.StreamEvent) -> Void)
    func unfollow(_ token: ComputerChannel.StreamToken)
}

@MainActor
public final class ComputerChannel: ObservableObject {
    public enum State: Equatable, Sendable {
        /// The computer is not reachable now.
        case closed
        case opening
        case open
        /// The two speak different daemon contracts: whose software to update.
        case outdated(ChannelEnd.Side)
    }

    public enum Outcome: Equatable, Sendable {
        case answer(status: Int, body: Data)
        /// The computer did not do it: it never left this phone, or was turned away before it was read.
        case notMade(String)
        /// It left this phone, or could not be held back, and no answer came. The computer may have done it, so only a person asks again.
        case unanswered(String)
    }

    public enum StreamEvent: Equatable, Sendable {
        case frame(Data)
        /// The daemon's own close code, or 1006 when the stream broke.
        case closed(code: Int, reason: String)
    }

    public struct StreamToken: Hashable, Sendable {
        fileprivate let id = UUID()
    }

    @Published public private(set) var state: State = .closed

    private let contract: Int
    private let since: Int
    private let sleep: RelayConnection.Sleep
    private let answerDeadline: Double
    private let pingInterval: Double
    private var link: ComputerLink?
    private var standIn: ChannelStandIn?
    private var channel: PhoneChannel?
    /// Counts sessions, so nothing of one is acted on in the next.
    private var generation = 0
    private var pumping = false
    private var clock: Task<Void, Never>?
    /// Messages read, so a wait can tell whether anything came during it.
    private var heard = 0
    private var calls: [UInt32: CheckedContinuation<Outcome, Never>] = [:]
    /// Who hears how much of a call's body has gone.
    private var progress: [UInt32: (Double) -> Void] = [:]
    /// Who hears that more of a call's answer came, and how much had when they last did.
    private var arriving: [UInt32: (had: Int, tell: () -> Void)] = [:]
    /// The calls whose first message was handed to the link.
    private var departed: Set<UInt32> = []
    private var streams: [UInt32: (token: StreamToken, listener: (StreamEvent) -> Void)] = [:]

    init(
        contract: Int = SessionRoutes.bundled.contract, since: Int = SessionRoutes.bundled.since,
        answerDeadline: Double = 10, pingInterval: Double = 20, sleep: @escaping RelayConnection.Sleep = RelayConnection.realSleep
    ) {
        self.contract = contract
        self.since = since
        self.answerDeadline = answerDeadline
        self.pingInterval = pingInterval
        self.sleep = sleep
    }

    /// Open from the start and for good, with no link under it: `standIn` answers everything.
    convenience init(standIn: ChannelStandIn) {
        self.init()
        self.standIn = standIn
        state = .open
    }

    // MARK: - What a screen asks

    /// One daemon route. Answered once: with what the daemon said, or with what is known of a call that got no answer.
    /// A cancelled task gives it up: its answer is not sent, or stops coming, and what the computer already took it still does.
    /// `sent` hears how much of the body has gone, 0 to 1, and `arrives` each time more of an answer comes that is not whole yet.
    public func call(
        _ method: ChannelMethod, _ path: String, body: Data = Data(), sent: ((Double) -> Void)? = nil, arrives: (() -> Void)? = nil
    ) async -> Outcome {
        if let standIn {
            let outcome = await standIn.call(method, path, body: body)
            sent?(1)
            return outcome
        }
        guard let channel, state == .open else { return .notMade(Self.away) }
        let id: UInt32
        do {
            id = try channel.call(method, path, body: body)
        } catch ChannelRefusal.tooLarge {
            return .notMade("That is too large to send from here.")
        } catch {
            return .notMade("Too much is under way. Try again in a moment.")
        }
        let session = generation
        progress[id] = sent
        arriving[id] = arrives.map { (0, $0) }
        defer {
            if session == generation {
                progress[id] = nil
                arriving[id] = nil
            }
        }
        let outcome = await withTaskCancellationHandler {
            await withCheckedContinuation {
                calls[id] = $0
                pump()
            }
        } onCancel: {
            Task { @MainActor [weak self] in self?.giveUp(id, session) }
        }
        // It may be read before the send that carried the last of the body has returned, which then has nobody left to tell.
        if case .answer = outcome { sent?(1) }
        return outcome
    }

    /// `session`: ids start again in each, so one of the last is not this one's to close.
    private func giveUp(_ id: UInt32, _ session: Int) {
        guard session == generation, let call = calls.removeValue(forKey: id) else { return }
        // One still queued goes out all the same: the computer takes no gap in the ids. It does
        // one with no body as it reads it, and never one whose body is not to follow.
        let mayBeDone = departed.remove(id) != nil || channel?.sent(id) == nil
        channel?.close(id, ChannelClose(code: ChannelClose.cancelled))
        pump()
        call.resume(returning: mayBeDone ? .unanswered(Self.givenUp) : .notMade(Self.givenUp))
    }

    /// Follows one of the daemon's sockets until it closes, which is always told, or `unfollow`.
    public func follow(_ path: String, _ listener: @escaping (StreamEvent) -> Void) -> StreamToken {
        let token = StreamToken()
        if let standIn {
            standIn.follow(path, token, listener)
            return token
        }
        guard let channel, state == .open, let id = try? channel.stream(path) else {
            // Told later, as every other close is: the caller has no token yet.
            Task { listener(.closed(code: Self.broken, reason: Self.away)) }
            return token
        }
        streams[id] = (token, listener)
        pump()
        return token
    }

    public func unfollow(_ token: StreamToken) {
        standIn?.unfollow(token)
        guard let id = streams.first(where: { $0.value.token == token })?.key else { return }
        streams[id] = nil
        channel?.close(id, ChannelClose(code: ChannelClose.cancelled))
        pump()
    }

    // MARK: - The link under it

    /// `link` is what this channel runs on now, in the state it just entered.
    func linkChanged(_ link: ComputerLink?, _ linkState: ComputerLink.State) {
        end()
        guard let link, linkState == .connected else {
            // An old app or computer is still old while the link is away: its reason stays until they meet again.
            if case .outdated = state { return }
            state = .closed
            return
        }
        self.link = link
        channel = PhoneChannel(contract: contract, since: since)
        state = .opening
        let current = generation
        link.onMessage = { [weak self] in self?.received($0, current) }
        runClock()
        pump()
    }

    /// Ends every call and stream of the session, each told what is known of it.
    private func end() {
        generation += 1
        pumping = false
        clock?.cancel()
        clock = nil
        link?.onMessage = nil
        link = nil
        channel = nil
        let calls = calls, streams = streams, departed = departed
        self.calls = [:]
        self.streams = [:]
        self.departed = []
        progress = [:]
        arriving = [:]
        for (id, call) in calls { call.resume(returning: departed.contains(id) ? .unanswered(Self.broke) : .notMade(Self.away)) }
        for stream in streams.values { stream.listener(.closed(code: Self.broken, reason: Self.broke)) }
    }

    /// Hands the link one message at a time: what waits in the channel is still sent fairly, and dropped with its exchange.
    private func pump() {
        guard !pumping, let link, let channel else { return }
        pumping = true
        let current = generation
        Task {
            while current == generation, let message = channel.take() {
                if message.first == 0x03 { departed.insert(message.dropFirst().prefix(4).reduce(0) { $0 << 8 | UInt32($1) }) }
                // A link that cannot send is ending, and says so itself.
                guard (try? await link.send(message)) != nil else { break }
                guard current == generation else { return }
                for (id, tell) in progress { if let share = channel.sent(id) { tell(share) } }
            }
            guard current == generation else { return }
            pumping = false
            // Its last word has gone: a fresh session, unless the two cannot speak at all.
            if channel.ended, state == .closed { link.restart() }
        }
    }

    private func received(_ message: Data, _ current: Int) {
        guard current == generation, let channel else { return }
        heard += 1
        for event in channel.receive(message) where current == generation { act(event) }
        for (id, call) in arriving {
            let has = channel.arrived(id)
            guard has > call.had else { continue }
            arriving[id]?.had = has
            call.tell()
        }
        pump()
    }

    private func act(_ event: ChannelEvent) {
        switch event {
        case .open: state = .open
        case .answer(let id, let status, let body):
            departed.remove(id)
            calls.removeValue(forKey: id)?.resume(returning: .answer(status: status, body: body))
        case .frame(let id, let data): streams[id]?.listener(.frame(data))
        case .close(let id, let close):
            departed.remove(id)
            calls.removeValue(forKey: id)?.resume(returning: Self.outcome(close))
            streams.removeValue(forKey: id)?.listener(.closed(code: close.socket ?? Self.broken, reason: close.detail ?? close.code))
        case .end(let end): ended(end)
        case .call, .stream, .pong: break
        }
    }

    private func ended(_ end: ChannelEnd) {
        clock?.cancel()
        // Another session would hear the same: it waits for the computer to come back changed, or for the person.
        let fits = end.code != ChannelClose.contract && end.code != ChannelClose.version
        let calls = calls, streams = streams, departed = departed
        self.calls = [:]
        self.streams = [:]
        self.departed = []
        state = fits ? .closed : .outdated(end.outdated ?? .us)
        for (id, call) in calls { call.resume(returning: departed.contains(id) ? .unanswered(Self.broke) : .notMade(Self.away)) }
        for stream in streams.values { stream.listener(.closed(code: Self.broken, reason: end.code)) }
    }

    /// The greeting's deadline, then a ping whenever nothing else says the computer is still there.
    private func runClock() {
        let current = generation
        clock = Task { [weak self, sleep, answerDeadline, pingInterval] in
            do {
                try await sleep(answerDeadline, .deadline)
                guard let self, current == generation else { return }
                if state == .opening { return silent() }
                while true {
                    try await sleep(pingInterval, .ping)
                    guard current == generation, let channel else { return }
                    let before = heard
                    channel.ping()
                    pump()
                    try await sleep(answerDeadline, .deadline)
                    guard current == generation else { return }
                    if heard == before { return silent() }
                }
            } catch {}
        }
    }

    private func silent() {
        link?.restart()
    }

    private static func outcome(_ close: ChannelClose) -> Outcome {
        switch close.code {
        // The link said so before it asked the daemon anything.
        case ChannelClose.unavailable: return .notMade("The Ordewell that holds this session did not answer. Try again in a moment.")
        case ChannelClose.refused: return .notMade("The computer does not take that from a phone.")
        case ChannelClose.tooLarge: return .unanswered("The computer’s answer is too large to send to a phone. Trying again will not change that: open it on the computer.")
        default: return .unanswered(broke)
        }
    }

    private static let broken = 1006
    private static let away = "The computer is not connected."
    static let broke = "The connection broke before the computer’s whole answer arrived."
    private static let givenUp = "This was given up before the computer answered."
}
