// The messages a phone and a computer exchange inside a Noise session
// (ADR-0090): one byte of kind, a 32-bit exchange id, then a body, each in one
// Noise frame. A port of packages/core/src/remote/channel/messages.ts, held to
// protocol/vectors/channel.json.
import Foundation

public enum ChannelLimits {
    /// What one Noise frame carries (`NoiseSession.maxFrameBody`): a message never spans two.
    public static let maxMessageBytes = 65518
    public static let maxPieceBytes = 65518 - headerBytes
    /// The most the computer puts in one piece: a relay that compresses it may still not pass iOS's limit.
    public static let maxAnswerPieceBytes = 56 * 1024
    /// Bytes of one exchange a side may send before the other grants more.
    public static let windowBytes = 256 * 1024
    /// Calls and streams a phone may have open at once.
    public static let maxOpen = 64
    /// Request bodies still being sent, together.
    public static let maxBodyBytes = 32 * 1024 * 1024
    /// One answer's body, or one frame of a stream.
    public static let maxAnswerBytes = 64 * 1024 * 1024
    /// Stream frames waiting behind the one on its way; one more closes the stream as `behind`.
    public static let maxBacklogBytes = 1024 * 1024
    public static let maxPathBytes = 16384
    public static let maxDetailBytes = 512
    public static let maxVersions = 16

    static let headerBytes = 5
    static let maxInteger = 9_007_199_254_740_991
}

/// Which end wrote a message.
public enum ChannelSender: String, Sendable {
    case computer
    case phone
}

/// The methods `DAEMON_ROUTES` uses.
public enum ChannelMethod: String, Sendable {
    case get = "GET"
    case post = "POST"
    case put = "PUT"
    case patch = "PATCH"
    case delete = "DELETE"
}

/// Why an exchange, or with id 0 the channel, ended. The codes are core's
/// `ChannelCloseCode`; one this app does not know is read as `failed`.
public struct ChannelClose: Equatable, Sendable {
    public var code: String
    public var detail: String?
    /// The close code of the daemon's own socket, when that is what ended a stream.
    public var socket: Int?

    public init(code: String, detail: String? = nil, socket: Int? = nil) {
        self.code = code
        self.detail = detail
        self.socket = socket
    }

    public static let cancelled = "cancelled"
    public static let ended = "ended"
    public static let refused = "refused"
    public static let behind = "behind"
    public static let tooLarge = "too-large"
    public static let unavailable = "unavailable"
    public static let failed = "failed"
    public static let protocolBroken = "protocol"
    public static let version = "version"
    public static let contract = "contract"
    public static let goingAway = "going-away"
}

public enum ChannelMessage: Equatable, Sendable {
    case hello(versions: [Int], contract: Int, since: Int)
    case welcome(version: Int, contract: Int, since: Int)
    /// `body` is the request body's length, when one follows.
    case call(id: UInt32, method: ChannelMethod, path: String, body: Int?)
    case stream(id: UInt32, path: String)
    case answer(id: UInt32, status: Int)
    /// A piece of a body or of a stream's frame; `end` is its last.
    case more(id: UInt32, data: Data)
    case end(id: UInt32, data: Data)
    case credit(id: UInt32, bytes: Int)
    case close(id: UInt32, ChannelClose)
    case ping
    case pong

    static let version = 1

    private enum Tag: UInt8 {
        case hello = 0x01, welcome, call, stream, answer, more, end, credit, close, ping, pong

        /// Who may send it; nil for either side.
        var sender: ChannelSender? {
            switch self {
            case .hello, .call, .stream, .ping: return .phone
            case .welcome, .answer, .pong: return .computer
            case .more, .end, .credit, .close: return nil
            }
        }

        func takes(id: UInt32) -> Bool {
            switch self {
            case .hello, .welcome, .ping, .pong: return id == 0
            case .close: return true
            default: return id != 0
            }
        }
    }

    // MARK: - Reading

    public static func decode(_ bytes: Data, from sender: ChannelSender) -> WireResult<ChannelMessage> {
        guard let first = bytes.first else { return refuse(.empty, "no bytes") }
        if bytes.count > ChannelLimits.maxMessageBytes { return refuse(.tooLarge, "\(bytes.count) bytes") }
        guard let tag = Tag(rawValue: first) else { return refuse(.unknownType, "kind \(first)") }
        if bytes.count < ChannelLimits.headerBytes { return refuse(.malformed, "no exchange id") }
        if let only = tag.sender, only != sender { return refuse(.notAllowedFromSender, "the \(sender.rawValue) may not send \(tag)") }
        let id = uint32(bytes.dropFirst().prefix(4))
        guard tag.takes(id: id) else { return refuse(.badField, "\(tag) with id \(id)") }
        let body = Data(bytes.dropFirst(ChannelLimits.headerBytes))
        switch tag {
        case .ping, .pong:
            guard body.isEmpty else { return refuse(.malformed, "\(tag) with a body") }
            return .success(tag == .ping ? .ping : .pong)
        case .more:
            return body.isEmpty ? refuse(.empty, "an empty piece with more to follow") : .success(.more(id: id, data: body))
        case .end:
            return .success(.end(id: id, data: body))
        case .credit:
            guard body.count == 4 else { return refuse(.malformed, "credit of \(body.count) bytes") }
            let granted = uint32(body)
            return granted > 0 ? .success(.credit(id: id, bytes: Int(granted))) : refuse(.badField, "credit of nothing")
        case .hello, .welcome, .call, .stream, .answer, .close:
            return decodeJSON(tag, id, body)
        }
    }

    private static func decodeJSON(_ tag: Tag, _ id: UInt32, _ body: Data) -> WireResult<ChannelMessage> {
        // TextDecoder('utf-8', { fatal: true }) refuses invalid UTF-8 and drops a leading BOM.
        guard var text = String(validating: Array(body), as: UTF8.self) else { return refuse(.malformed, "not UTF-8") }
        if text.unicodeScalars.first == "\u{feff}" { text.unicodeScalars.removeFirst() }
        return parseObject(text).flatMap { object in
            var f = Fields(object)
            switch tag {
            case .hello:
                let versions = f.get("versions") { value -> [Int]? in
                    guard case .array(let items) = value, (1...ChannelLimits.maxVersions).contains(items.count) else { return nil }
                    let numbers = items.compactMap { integer($0, in: 1...ChannelLimits.maxInteger) }
                    return numbers.count == items.count ? numbers : nil
                }
                let range = contractRange(&f)
                return f.result { .hello(versions: versions!, contract: range.contract!, since: range.since!) }
            case .welcome:
                let version = f.get("version") { integer($0, in: 1...ChannelLimits.maxInteger) }
                let range = contractRange(&f)
                return f.result { .welcome(version: version!, contract: range.contract!, since: range.since!) }
            case .call:
                let method = f.get("method") { $0.string.flatMap(ChannelMethod.init(rawValue:)) }
                let path = f.string("path") { isPath($0, under: "/api/") }
                let length = f.optional("body") { integer($0, in: 1...ChannelLimits.maxInteger) }
                if let length {
                    if method == .get { f.fail(.badField, "a GET with a body") }
                    if length > ChannelLimits.maxBodyBytes { f.fail(.tooLarge, "a body of \(length) bytes") }
                }
                return f.result { .call(id: id, method: method!, path: path!, body: length) }
            case .stream:
                let path = f.string("path") { isPath($0, under: "/ws/") }
                return f.result { .stream(id: id, path: path!) }
            case .answer:
                let status = f.get("status") { integer($0, in: 200...599) }
                return f.result { .answer(id: id, status: status!) }
            default:
                let code = f.string("code", .badField, isCloseCode)
                let detail = f.optionalString("detail") { $0.utf8.count <= ChannelLimits.maxDetailBytes }
                let socket = f.optional("socket") { integer($0, in: 1000...4999) }
                return f.result { .close(id: id, ChannelClose(code: code!, detail: detail, socket: socket)) }
            }
        }
    }

    private static func contractRange(_ f: inout Fields) -> (contract: Int?, since: Int?) {
        let contract = f.get("contract") { integer($0, in: 1...ChannelLimits.maxInteger) }
        let since = f.get("since") { integer($0, in: 1...ChannelLimits.maxInteger) }
        if let contract, let since, since > contract { f.fail(.badField, "since is past contract") }
        return (contract, since)
    }

    private static func integer(_ value: JSONValue, in range: ClosedRange<Int>) -> Int? {
        guard let number = value.number, isUnixSeconds(number), range.contains(Int(number)) else { return nil }
        return Int(number)
    }

    /// `^[a-z][a-z-]{0,63}$`
    private static func isCloseCode(_ code: String) -> Bool {
        guard let first = code.utf8.first, first != 0x2d else { return false }
        return isASCII(code, in: 1...64) { (0x61...0x7a).contains($0) || $0 == 0x2d }
    }

    /// A request target the daemon reads as written: `isChannelPath` in core,
    /// which says why no path a URL parser would rewrite is taken.
    static func isPath(_ path: String, under root: String) -> Bool {
        let bytes = Array(path.utf8)
        guard bytes.count <= ChannelLimits.maxPathBytes, bytes.starts(with: root.utf8) else { return false }
        var at = 0
        var query: Int?
        while at < bytes.count {
            let byte = bytes[at]
            if byte == UInt8(ascii: "%") {
                guard at + 2 < bytes.count, let high = hexDigit(bytes[at + 1]), let low = hexDigit(bytes[at + 2]) else { return false }
                // An escape the route has no need of is a second spelling of it.
                let escaped = high << 4 | low
                if query == nil && (isAlphanumeric(escaped) || unreservedPunctuation.contains(escaped)) { return false }
                at += 2
            } else if byte == UInt8(ascii: "?") {
                query = query ?? at
            } else if !isAlphanumeric(byte) && !pathPunctuation.contains(byte) {
                return false
            }
            at += 1
        }
        let segments = bytes[..<(query ?? bytes.count)].split(separator: UInt8(ascii: "/"), omittingEmptySubsequences: false).dropFirst()
        return segments.allSatisfy { !$0.isEmpty && !$0.elementsEqual(".".utf8) && !$0.elementsEqual("..".utf8) }
    }

    // RFC 3986's pchar, beside letters, digits and escapes, and the part of it no client ever escapes in a path.
    private static let pathPunctuation = Set("-._~!$&'()*+,;=:@/".utf8)
    private static let unreservedPunctuation = Set("-._~".utf8)

    private static func hexDigit(_ byte: UInt8) -> UInt8? {
        switch byte {
        case 0x30...0x39: return byte - 0x30
        case 0x41...0x46: return byte - 0x41 + 10
        case 0x61...0x66: return byte - 0x61 + 10
        default: return nil
        }
    }

    private static func uint32<D: DataProtocol>(_ bytes: D) -> UInt32 {
        bytes.reduce(0) { $0 << 8 | UInt32($1) }
    }

    // MARK: - Writing

    /// The message's bytes. Throws a `WireFailure` for one its reader would refuse.
    public func encoded() throws -> Data {
        let (tag, id, body) = parts
        var bytes = Data(capacity: ChannelLimits.headerBytes + body.count)
        bytes.append(tag.rawValue)
        bytes.append(contentsOf: Self.bigEndian(id))
        bytes.append(body)
        _ = try Self.decode(bytes, from: tag.sender ?? .phone).get()
        return bytes
    }

    private var parts: (Tag, UInt32, Data) {
        switch self {
        case .hello(let versions, let contract, let since):
            return (.hello, 0, Self.json(["versions": .array(versions.map(Self.number)), "contract": Self.number(contract), "since": Self.number(since)]))
        case .welcome(let version, let contract, let since):
            return (.welcome, 0, Self.json(["version": Self.number(version), "contract": Self.number(contract), "since": Self.number(since)]))
        case .call(let id, let method, let path, let length):
            var members: [String: JSONValue] = ["method": .string(method.rawValue), "path": .string(path)]
            if let length { members["body"] = Self.number(length) }
            return (.call, id, Self.json(members))
        case .stream(let id, let path): return (.stream, id, Self.json(["path": .string(path)]))
        case .answer(let id, let status): return (.answer, id, Self.json(["status": Self.number(status)]))
        case .more(let id, let data): return (.more, id, data)
        case .end(let id, let data): return (.end, id, data)
        case .credit(let id, let bytes): return (.credit, id, UInt32(exactly: bytes).map(Self.bigEndian) ?? Data())
        case .close(let id, let close):
            var members: [String: JSONValue] = ["code": .string(close.code)]
            if let detail = close.detail { members["detail"] = .string(detail) }
            if let socket = close.socket { members["socket"] = Self.number(socket) }
            return (.close, id, Self.json(members))
        case .ping: return (.ping, 0, Data())
        case .pong: return (.pong, 0, Data())
        }
    }

    private static func number(_ value: Int) -> JSONValue { .number(Double(value)) }

    private static func json(_ members: [String: JSONValue]) -> Data { Data(JSONValue.object(members).jsonText.utf8) }

    private static func bigEndian(_ value: UInt32) -> Data {
        Data([24, 16, 8, 0].map { UInt8(truncatingIfNeeded: value >> UInt32($0)) })
    }
}
