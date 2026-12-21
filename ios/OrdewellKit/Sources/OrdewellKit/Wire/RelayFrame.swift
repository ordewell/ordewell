// The frames inside a relay WebSocket (ADR-0088, "Frames"). Every binary
// message is one frame; its first byte says whose it is. A port of
// packages/core/src/remote/relay/frames.ts.
import Foundation

/// Who put a frame on the socket being read.
public enum RelaySender: String, Sendable {
    case computer
    case phone
    case relay
}

public enum ControlMessage: Equatable, Sendable {
    case allowlist(phones: [String])
    case allow(phone: String)
    case revoke(phone: String)
    case pairingOpen(pairing: String, expires: Int)
    case pairingClose(pairing: String)
    case ready(allowed: [String], online: [String])
    case presence(peer: String, online: Bool)
    case undeliverable(peer: String)
    case error(code: String, detail: String?)

    public var type: String {
        switch self {
        case .allowlist: return "allowlist"
        case .allow: return "allow"
        case .revoke: return "revoke"
        case .pairingOpen: return "pairing.open"
        case .pairingClose: return "pairing.close"
        case .ready: return "ready"
        case .presence: return "presence"
        case .undeliverable: return "undeliverable"
        case .error: return "error"
        }
    }

    /// Which side may send each type. A phone sends none.
    static let senders: [String: RelaySender] = [
        "allowlist": .computer, "allow": .computer, "revoke": .computer, "pairing.open": .computer,
        "pairing.close": .computer, "ready": .relay, "presence": .relay, "undeliverable": .relay, "error": .relay,
    ]

    public var jsonValue: JSONValue {
        var members: [String: JSONValue] = ["type": .string(type)]
        let keys = { (list: [String]) in JSONValue.array(list.map(JSONValue.string)) }
        switch self {
        case .allowlist(let phones): members["phones"] = keys(phones)
        case .allow(let phone), .revoke(let phone): members["phone"] = .string(phone)
        case .pairingOpen(let pairing, let expires):
            members["pairing"] = .string(pairing)
            members["expires"] = .number(Double(expires))
        case .pairingClose(let pairing): members["pairing"] = .string(pairing)
        case .ready(let allowed, let online):
            members["allowed"] = keys(allowed)
            members["online"] = keys(online)
        case .presence(let peer, let online):
            members["peer"] = .string(peer)
            members["online"] = .bool(online)
        case .undeliverable(let peer): members["peer"] = .string(peer)
        case .error(let code, let detail):
            members["code"] = .string(code)
            if let detail { members["detail"] = .string(detail) }
        }
        return .object(members)
    }
}

/// `peer` is the other end's relay key: a phone addresses its computer (the
/// room); the relay rewrites it as it forwards, so a phone reads its room.
public enum RelayFrame: Equatable, Sendable {
    case data(peer: String, payload: Data)
    case control(ControlMessage)

    static let dataTag: UInt8 = 0x01
    static let controlTag: UInt8 = 0x02

    public static func decode(_ bytes: Data, from sender: RelaySender) -> WireResult<RelayFrame> {
        decodeFrame(bytes, sender: sender)
    }

    private static func decodeFrame(_ bytes: Data, sender: RelaySender?) -> WireResult<RelayFrame> {
        guard let tag = bytes.first else { return refuse(.empty, "no bytes") }
        let body = bytes.dropFirst()
        if tag == dataTag { return decodeData(body) }
        if tag == controlTag { return decodeControl(body, sender: sender) }
        return refuse(.unknownType, "frame tag \(tag)")
    }

    private static func decodeData(_ body: Data.SubSequence) -> WireResult<RelayFrame> {
        if body.count < 32 { return refuse(.malformed, "no 32-byte peer") }
        if body.count == 32 { return refuse(.empty, "no payload") }
        if body.count + 1 > RelayLimits.maxFrameBytes { return refuse(.tooLarge, "\(body.count - 32) payload bytes") }
        let peer = Base64URL.encode(body.prefix(32))
        return .success(.data(peer: peer, payload: Data(body.dropFirst(32))))
    }

    private static func decodeControl(_ body: Data.SubSequence, sender: RelaySender?) -> WireResult<RelayFrame> {
        if body.count > RelayLimits.maxControlBytes { return refuse(.tooLarge, "\(body.count) control bytes") }
        // TextDecoder('utf-8', { fatal: true }) refuses invalid UTF-8 and drops a leading BOM.
        guard var text = String(validating: Array(body), as: UTF8.self) else { return refuse(.malformed, "not UTF-8") }
        if text.unicodeScalars.first == "\u{feff}" { text.unicodeScalars.removeFirst() }
        return parseObject(text).flatMap { object in
            guard let type = object["type"] else { return refuse(.missingField, "no type") }
            guard let name = type.string, let allowed = ControlMessage.senders[name] else {
                return refuse(.unknownType, "control type \(type.jsonText)")
            }
            if let sender, allowed != sender { return refuse(.notAllowedFromSender, "\(sender.rawValue) may not send \(name)") }
            return readControl(name, Fields(object)).map(RelayFrame.control)
        }
    }

    private static func readControl(_ type: String, _ fields: Fields) -> WireResult<ControlMessage> {
        var f = fields
        switch type {
        case "allowlist":
            let phones = phoneList(&f, "phones")
            return f.result { .allowlist(phones: phones) }
        case "allow", "revoke":
            let phone = f.key("phone")
            return f.result { type == "allow" ? .allow(phone: phone!) : .revoke(phone: phone!) }
        case "pairing.open":
            let pairing = f.string("pairing") { Base64URL.isEncoding($0, ofLength: 16) }
            let expires = f.get("expires", .badField, unixSeconds)
            return f.result { .pairingOpen(pairing: pairing!, expires: expires!) }
        case "pairing.close":
            let pairing = f.string("pairing") { Base64URL.isEncoding($0, ofLength: 16) }
            return f.result { .pairingClose(pairing: pairing!) }
        case "ready":
            let allowed = phoneList(&f, "allowed")
            let online = phoneList(&f, "online")
            return f.result { .ready(allowed: allowed, online: online) }
        case "presence":
            let peer = f.key("peer")
            let online = f.get("online") { value -> Bool? in if case .bool(let b) = value { return b } else { return nil } }
            return f.result { .presence(peer: peer!, online: online!) }
        case "undeliverable":
            let peer = f.key("peer")
            return f.result { .undeliverable(peer: peer!) }
        default:
            let code = f.string("code", .badField, isErrorCode)
            let detail = f.optionalString("detail") { $0.utf16.count <= 200 }
            return f.result { .error(code: code!, detail: detail) }
        }
    }

    /// A list of phone keys: no repeats, and no more than a room holds.
    private static func phoneList(_ f: inout Fields, _ name: String) -> [String] {
        guard let keys = f.get(name, .badKey, keyList) else { return [] }
        if firstDuplicate(keys) != nil { f.fail(.duplicate, "\(name) lists a phone twice") }
        if keys.count > RelayLimits.maxPhones { f.fail(.tooManyPhones, "\(name) lists \(keys.count) phones") }
        return keys
    }

    /// `^[a-z][a-z-]{0,63}$`
    private static func isErrorCode(_ code: String) -> Bool {
        let bytes = Array(code.utf8)
        guard (1...64).contains(bytes.count), (0x61...0x7a).contains(bytes[0]) else { return false }
        return bytes.allSatisfy { (0x61...0x7a).contains($0) || $0 == 0x2d }
    }

    /// The frame's bytes. Throws for a frame no side may send.
    public func encoded() throws -> Data {
        var bytes: Data
        switch self {
        case .data(let peer, let payload):
            guard let key = Base64URL.decode(peer), key.count == 32 else {
                throw WireFailure(.badKey, "peer is not a 32-byte key")
            }
            bytes = Data([Self.dataTag]) + key + payload
        case .control(let message):
            bytes = Data([Self.controlTag]) + Data(message.jsonValue.jsonText.utf8)
        }
        _ = try Self.decodeFrame(bytes, sender: nil).get()
        return bytes
    }
}
