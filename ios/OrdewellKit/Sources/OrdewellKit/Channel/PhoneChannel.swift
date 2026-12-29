// One end of a phone's channel (ADR-0090): the calls and streams open on it,
// their order, credit and limits. It is handed each decrypted message and
// asked for the next to send, and holds no socket, timer or key. A port of
// packages/core/src/remote/channel/channel.ts: the vectors play either side,
// so it has the computer's too, which the app's tests use as a fake computer.
import Foundation

public enum ChannelEvent: Equatable, Sendable {
    /// Both sides spoke, and each can drive the other. `contract` and `since` are the peer's.
    case open(contract: Int, since: Int)
    /// To the computer: a whole request. `body` is empty for one that carried none.
    case call(id: UInt32, method: ChannelMethod, path: String, body: Data)
    case stream(id: UInt32, path: String)
    /// To the phone: a whole response, or one whole frame of a stream.
    case answer(id: UInt32, status: Int, body: Data)
    case frame(id: UInt32, data: Data)
    /// The exchange ended with no answer. A stream always ends with one of these or with the channel.
    case close(id: UInt32, ChannelClose)
    case pong
    /// The channel ended, and every exchange with it.
    case end(ChannelEnd)
}

public struct ChannelEnd: Equatable, Sendable {
    public enum Side: String, Sendable {
        case us
        case them
    }
    public var by: Side
    public var code: String
    public var detail: String?
    /// Whose software must be updated when the contracts do not fit.
    public var outdated: Side?

    public init(by: Side, code: String, detail: String? = nil, outdated: Side? = nil) {
        self.by = by
        self.code = code
        self.detail = detail
        self.outdated = outdated
    }
}

/// Why this side would not open an exchange: the computer would have ended the channel for it.
public enum ChannelRefusal: String, Error, Sendable {
    case notOpen = "not-open"
    case busy
    case tooLarge = "too-large"
    case badField = "bad-field"
}

public final class PhoneChannel {
    private enum Phase { case greeting, open, ended }

    /// How a peer broke the protocol, beside the codes a message that does not decode has.
    private enum Violation: String {
        case duplicate
        case outOfTurn = "out-of-turn"
        case unknownExchange = "unknown-exchange"
        case overCredit = "over-credit"
        case tooMany = "too-many"
        case tooLarge = "too-large"
        case badLength = "bad-length"
        case unsupportedVersion = "unsupported-version"
    }

    private final class Exchange {
        let id: UInt32
        /// The call as it was asked, or nil for a stream.
        let request: (method: ChannelMethod, path: String)?
        /// The request body's length, and what of it is not yet read (the computer) or sent (the phone).
        var length = 0
        var unsent = 0
        var status: Int?
        var outgoing: [(bytes: Data, at: Int)] = []
        /// Bytes of `outgoing` not yet sent.
        var waiting = 0
        /// What this side may still send, and what the peer may.
        var credit = ChannelLimits.windowBytes
        var allowed = ChannelLimits.windowBytes
        /// Read since the last grant.
        var owed = 0
        var gathered = Data()
        /// The word that ends a stream, once its last frame has gone.
        var last: ChannelClose?

        init(id: UInt32, request: (method: ChannelMethod, path: String)?) {
            self.id = id
            self.request = request
        }

        func enqueue(_ bytes: Data) {
            outgoing.append((bytes, 0))
            waiting += bytes.count
        }

        var hasPiece: Bool {
            guard let next = outgoing.first else { return last != nil }
            return credit > 0 || next.bytes.isEmpty
        }
    }

    private let party: ChannelSender
    private let contract: Int
    private let since: Int
    private var phase = Phase.greeting
    private var exchanges: [UInt32: Exchange] = [:]
    private var lastId: UInt32 = 0
    /// What goes ahead of any body or frame, in order.
    private var control: [Data] = []
    private var pongDue = false
    /// The exchange whose piece went last: the next piece is another's, if one waits.
    private var servedId: UInt32 = 0

    /// `contract` is the daemon contract this side speaks, `since` the oldest
    /// of the other side's it can work with.
    public init(party: ChannelSender = .phone, contract: Int, since: Int) {
        self.party = party
        self.contract = contract
        self.since = since
        if party == .phone {
            queue(.hello(versions: [ChannelMessage.version], contract: contract, since: since))
        }
    }

    /// Whether the channel is over: once `take` has nothing more, its Noise session is to be closed.
    public var ended: Bool { phase == .ended }

    // MARK: - Sending

    /// The next message to send, or nil while there is none. Take one only when
    /// the socket has room: what waits here is still counted, reordered fairly
    /// and dropped with its exchange, and what a socket buffers is not.
    public func take() -> Data? {
        if !control.isEmpty { return control.removeFirst() }
        if phase == .ended { return nil }
        if pongDue {
            pongDue = false
            return bytes(of: .pong)
        }
        return nextCredit() ?? nextPiece()
    }

    private func nextCredit() -> Data? {
        let due = exchanges.values.filter { $0.owed >= ChannelLimits.windowBytes / 2 }.min { $0.id < $1.id }
        guard let exchange = due else { return nil }
        let granted = exchange.owed
        // Allowed only as it is written, so a link that has no room to send slows its peer.
        exchange.allowed += granted
        exchange.owed = 0
        return bytes(of: .credit(id: exchange.id, bytes: granted))
    }

    private func nextPiece() -> Data? {
        let ready = exchanges.values.filter(\.hasPiece)
        guard let exchange = ready.filter({ $0.id > servedId }).min(by: { $0.id < $1.id }) ?? ready.min(by: { $0.id < $1.id }) else { return nil }
        servedId = exchange.id
        guard let next = exchange.outgoing.first else {
            exchanges[exchange.id] = nil
            return exchange.last.map { bytes(of: .close(id: exchange.id, $0)) }
        }
        let count = min(next.bytes.count - next.at, exchange.credit, party == .computer ? ChannelLimits.maxAnswerPieceBytes : ChannelLimits.maxPieceBytes)
        let start = next.bytes.startIndex + next.at
        let data = Data(next.bytes[start..<start + count])
        exchange.outgoing[0].at += count
        exchange.waiting -= count
        exchange.credit -= count
        let whole = next.at + count == next.bytes.count
        if whole { exchange.outgoing.removeFirst() }
        if party == .phone {
            exchange.unsent -= count
        } else if whole && exchange.request != nil {
            exchanges[exchange.id] = nil
        }
        return bytes(of: whole ? .end(id: exchange.id, data: data) : .more(id: exchange.id, data: data))
    }

    // MARK: - The phone's side

    /// How much of a call's body has gone, 0 to 1; nil once the call is over.
    public func sent(_ id: UInt32) -> Double? {
        exchanges[id].flatMap { $0.length > 0 ? 1 - Double($0.unsent) / Double($0.length) : nil }
    }

    /// How much of a call's answer has come, its status counting for one; 0 before that, and once the call is over.
    func arrived(_ id: UInt32) -> Int {
        exchanges[id].map { $0.status == nil ? 0 : 1 + $0.gathered.count } ?? 0
    }

    /// Asks the daemon for one route. Its `answer` or `close` event carries the id this returns.
    public func call(_ method: ChannelMethod, _ path: String, body: Data = Data()) throws -> UInt32 {
        try mayOpen(bodyBytes: body.count)
        let id = try open(.call(id: lastId + 1, method: method, path: path, body: body.isEmpty ? nil : body.count))
        let exchange = add(id, (method, path))
        if !body.isEmpty {
            exchange.length = body.count
            exchange.unsent = body.count
            exchange.enqueue(body)
        }
        return id
    }

    /// Follows one of the daemon's sockets: a `frame` event for each frame, until its `close`.
    public func stream(_ path: String) throws -> UInt32 {
        try mayOpen(bodyBytes: 0)
        let id = try open(.stream(id: lastId + 1, path: path))
        _ = add(id, nil)
        return id
    }

    /// Asks whether the computer still answers. The caller holds the clock.
    public func ping() {
        if phase == .open { queue(.ping) }
    }

    private func mayOpen(bodyBytes: Int) throws {
        guard party == .phone, phase == .open, lastId < .max else { throw ChannelRefusal.notOpen }
        if bodyBytes > ChannelLimits.maxBodyBytes { throw ChannelRefusal.tooLarge }
        if exchanges.count >= ChannelLimits.maxOpen || bodiesUnderway + bodyBytes > ChannelLimits.maxBodyBytes { throw ChannelRefusal.busy }
    }

    private func open(_ message: ChannelMessage) throws -> UInt32 {
        guard let encoded = try? message.encoded() else { throw ChannelRefusal.badField }
        control.append(encoded)
        lastId += 1
        return lastId
    }

    // MARK: - The computer's side

    /// The daemon's response to a call, whole. Dropped when the phone no longer waits for it.
    public func answer(_ id: UInt32, status: Int, body: Data) {
        guard let exchange = exchanges[id], exchange.request != nil, exchange.unsent == 0, exchange.status == nil else { return }
        if body.count > ChannelLimits.maxAnswerBytes { return close(id, ChannelClose(code: ChannelClose.tooLarge)) }
        queue(.answer(id: id, status: status))
        exchange.status = status
        exchange.enqueue(body)
    }

    /// One frame of the daemon's socket, sent whole and in order. False when
    /// the stream is over, this frame having ended it (`behind`) or not. A
    /// frame is never dropped from a stream that goes on.
    public func frame(_ id: UInt32, _ data: Data) -> Bool {
        guard let exchange = exchanges[id], exchange.request == nil, exchange.last == nil else { return false }
        let tooLarge = data.count > ChannelLimits.maxAnswerBytes
        // Not of the frame on its way: a snapshot over the limit goes whole, and what follows it at once is no sign of a slow phone.
        let behind = exchange.waiting - (exchange.outgoing.first.map { $0.bytes.count - $0.at } ?? 0)
        if tooLarge || behind >= ChannelLimits.maxBacklogBytes {
            close(id, ChannelClose(code: tooLarge ? ChannelClose.tooLarge : ChannelClose.behind))
            return false
        }
        exchange.enqueue(data)
        return true
    }

    // MARK: - Either side

    /// Ends one exchange now, dropping what of it waits to be sent. `ended`, the
    /// daemon's own close of a stream's socket, goes after the frames before it.
    public func close(_ id: UInt32, _ close: ChannelClose) {
        guard let exchange = exchanges[id] else { return }
        var close = close
        close.detail = close.detail.map(Self.fitted)
        if close.code == ChannelClose.ended && exchange.request == nil {
            exchange.last = exchange.last ?? close
            return
        }
        // A code or socket no close may carry is this side's own mistake: the peer still hears that it ended.
        control.append((try? ChannelMessage.close(id: id, close).encoded()) ?? bytes(of: .close(id: id, ChannelClose(code: ChannelClose.failed))))
        exchanges[id] = nil
    }

    /// Ends the channel, telling the peer why.
    public func end(_ code: String, detail: String? = nil) {
        if phase != .ended { finish([.close(id: 0, ChannelClose(code: code, detail: detail.map(Self.fitted)))]) }
    }

    /// Reads one decrypted message and says what it means. Never throws for what a peer sent.
    public func receive(_ bytes: Data) -> [ChannelEvent] {
        if phase == .ended { return [] }
        let message: ChannelMessage
        switch ChannelMessage.decode(bytes, from: party == .phone ? .computer : .phone) {
        case .failure(let failure): return violated(failure.error.rawValue)
        case .success(let value): message = value
        }
        if case .close(0, let close) = message {
            finish([])
            return [.end(ChannelEnd(by: .them, code: close.code, detail: close.detail))]
        }
        let greeting: Bool
        switch message {
        case .hello, .welcome: greeting = true
        default: greeting = false
        }
        if greeting != (phase == .greeting) { return violated(.outOfTurn) }
        switch message {
        case .hello(let versions, let theirs, let theirSince):
            guard versions.contains(ChannelMessage.version) else {
                finish([.close(id: 0, ChannelClose(code: ChannelClose.version))])
                return [.end(ChannelEnd(by: .us, code: ChannelClose.version))]
            }
            return greeted(theirs, theirSince, reply: [.welcome(version: ChannelMessage.version, contract: contract, since: since)])
        case .welcome(let version, let theirs, let theirSince):
            guard version == ChannelMessage.version else { return violated(.unsupportedVersion) }
            return greeted(theirs, theirSince, reply: [])
        case .ping:
            // One pong answers every ping before it, so pings cannot pile up answers.
            pongDue = true
            return []
        case .pong: return [.pong]
        case .call(let id, let method, let path, let length): return opened(id, (method, path), length: length ?? 0)
        case .stream(let id, let path): return opened(id, nil, path: path)
        case .answer(let id, let status):
            return about(id) { exchange in
                guard exchange.request != nil, exchange.unsent == 0, exchange.status == nil else { return violated(.outOfTurn) }
                exchange.status = status
                return []
            }
        case .more(let id, let data): return about(id) { piece($0, data, whole: false) }
        case .end(let id, let data): return about(id) { piece($0, data, whole: true) }
        case .credit(let id, let granted):
            return about(id) { exchange in
                exchange.credit += granted
                // Only bytes that were sent are ever granted again.
                return exchange.credit > ChannelLimits.windowBytes ? violated(.overCredit) : []
            }
        case .close(let id, let close):
            return about(id) { _ in
                exchanges[id] = nil
                return [.close(id: id, close)]
            }
        }
    }

    private func greeted(_ theirs: Int, _ theirSince: Int, reply: [ChannelMessage]) -> [ChannelEvent] {
        let outdated: ChannelEnd.Side? = theirs < since ? .them : contract < theirSince ? .us : nil
        if let outdated {
            // The welcome still goes: from it the phone can say which side to update.
            finish(reply + [.close(id: 0, ChannelClose(code: ChannelClose.contract))])
            return [.end(ChannelEnd(by: .us, code: ChannelClose.contract, outdated: outdated))]
        }
        phase = .open
        reply.forEach(queue)
        return [.open(contract: theirs, since: theirSince)]
    }

    private func opened(_ id: UInt32, _ request: (method: ChannelMethod, path: String)?, path: String = "", length: Int = 0) -> [ChannelEvent] {
        if id <= lastId { return violated(.duplicate) }
        if id != lastId + 1 { return violated(.outOfTurn) }
        if exchanges.count >= ChannelLimits.maxOpen { return violated(.tooMany) }
        if bodiesUnderway + length > ChannelLimits.maxBodyBytes { return violated(.tooLarge) }
        lastId = id
        let exchange = add(id, request)
        exchange.length = length
        exchange.unsent = length
        guard let request else { return [.stream(id: id, path: path)] }
        return length > 0 ? [] : [.call(id: id, method: request.method, path: request.path, body: Data())]
    }

    private func about(_ id: UInt32, _ read: (Exchange) -> [ChannelEvent]) -> [ChannelEvent] {
        if id > lastId { return violated(.unknownExchange) }
        // One this side already closed: the peer had not heard when it sent this.
        return exchanges[id].map(read) ?? []
    }

    private func piece(_ exchange: Exchange, _ data: Data, whole: Bool) -> [ChannelEvent] {
        let fromPhone = party == .computer
        let expected = fromPhone ? exchange.unsent > 0 : exchange.request == nil || exchange.status != nil
        guard expected else { return violated(.outOfTurn) }
        guard data.count <= exchange.allowed else { return violated(.overCredit) }
        exchange.allowed -= data.count
        exchange.owed += data.count
        if fromPhone {
            exchange.unsent -= data.count
            if exchange.unsent < 0 || whole != (exchange.unsent == 0) { return violated(.badLength) }
        } else if exchange.gathered.count + data.count > ChannelLimits.maxAnswerBytes {
            let tooLarge = ChannelClose(code: ChannelClose.tooLarge)
            close(exchange.id, tooLarge)
            return [.close(id: exchange.id, tooLarge)]
        }
        exchange.gathered.append(data)
        guard whole else { return [] }
        let body = exchange.gathered
        exchange.gathered = Data()
        guard let request = exchange.request else { return [.frame(id: exchange.id, data: body)] }
        // The body is over, so its sender needs no more credit.
        exchange.owed = 0
        guard let status = exchange.status else {
            return [.call(id: exchange.id, method: request.method, path: request.path, body: body)]
        }
        exchanges[exchange.id] = nil
        return [.answer(id: exchange.id, status: status, body: body)]
    }

    private func add(_ id: UInt32, _ request: (method: ChannelMethod, path: String)?) -> Exchange {
        let exchange = Exchange(id: id, request: request)
        exchanges[id] = exchange
        return exchange
    }

    /// The announced bodies not yet whole, each at its full length: what the computer may come to hold.
    private var bodiesUnderway: Int {
        exchanges.values.reduce(0) { $0 + ($1.unsent > 0 ? $1.length : 0) }
    }

    private func violated(_ violation: Violation) -> [ChannelEvent] { violated(violation.rawValue) }

    private func violated(_ code: String) -> [ChannelEvent] {
        finish([.close(id: 0, ChannelClose(code: ChannelClose.protocolBroken, detail: code))])
        return [.end(ChannelEnd(by: .us, code: ChannelClose.protocolBroken, detail: code))]
    }

    private func finish(_ words: [ChannelMessage]) {
        phase = .ended
        exchanges = [:]
        control = words.map(bytes(of:))
    }

    private func queue(_ message: ChannelMessage) {
        control.append(bytes(of: message))
    }

    /// A message this class built within the limits, so encoding it cannot fail.
    private func bytes(of message: ChannelMessage) -> Data {
        // swiftlint:disable:next force_try
        try! message.encoded()
    }

    /// `detail` cut between characters to what a close may carry.
    private static func fitted(_ detail: String) -> String {
        if detail.utf8.count <= ChannelLimits.maxDetailBytes { return detail }
        var kept = String.UnicodeScalarView()
        var bytes = 0
        for scalar in detail.unicodeScalars {
            bytes += UTF8.width(scalar)
            if bytes > ChannelLimits.maxDetailBytes { break }
            kept.append(scalar)
        }
        return String(kept)
    }
}
