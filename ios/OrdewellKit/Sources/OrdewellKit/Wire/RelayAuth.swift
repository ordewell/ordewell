// How a phone proves which relay key it holds before the relay lets it into a
// room (ADR-0088, "Connect and push authentication"): the `Ordewell-Relay-Auth`
// header and the string its Ed25519 signature covers. A port of
// packages/core/src/remote/relay/auth.ts.
import CryptoKit
import Foundation

public enum RelayAction: String, Sendable {
    case connect
    case pushRegister = "push.register"
    case pushSend = "push.send"
    case pushUnregister = "push.unregister"
}

public enum RelayRole: String, Sendable {
    case computer
    case phone
}

public struct RelayAuth: Equatable, Sendable {
    public static let header = "Ordewell-Relay-Auth"
    /// The first line of every signed string: what it is and which version.
    public static let context = "ordewell-relay-auth/1"
    public static let connectPath = "/v1/connect"

    public var action: RelayAction
    public var role: RelayRole
    /// The room: the computer's relay public key. Only `connect` names one.
    public var room: String?
    /// The signer's relay public key.
    public var key: String
    /// Unix seconds when it was signed.
    public var ts: Int
    /// 16 random bytes, fresh for each request.
    public var nonce: String
    /// Set by a phone that connects to pair, before it is allowed.
    public var pairing: String?
    /// SHA-256 of the request body, for the push requests.
    public var body: String?
    public var sig: String

    private static let order = ["v", "action", "role", "room", "key", "ts", "nonce", "pairing", "body", "sig"]
    private static let required = ["action", "role", "key", "ts", "nonce", "sig"]
    private static let separator = "; "

    public static func decode(_ header: String) -> WireResult<RelayAuth> {
        var fields: [String: String] = [:]
        var last = -1
        for part in header.components(separatedBy: separator) {
            guard let (name, value) = splitField(part),
                  let rank = order.firstIndex(of: name), rank > last else {
                return refuse(.malformed, "not a field in order: \(part.prefix(32))")
            }
            last = rank
            fields[name] = value
        }
        guard let version = fields["v"] else { return refuse(.malformed, "no v first") }
        guard version == "1" else { return refuse(.unsupportedVersion, "version \(version)") }
        if let absent = required.first(where: { fields[$0] == nil }) { return refuse(.missingField, "no \(absent)") }
        return check(fields)
    }

    /// `^([a-z]+)=([^;\s]+)$`
    private static func splitField(_ part: String) -> (String, String)? {
        guard let equals = part.firstIndex(of: "=") else { return nil }
        let name = part[..<equals]
        let value = part[part.index(after: equals)...]
        guard !name.isEmpty, name.utf8.allSatisfy({ $0 >= 0x61 && $0 <= 0x7a }) else { return nil }
        guard !value.isEmpty, !value.unicodeScalars.contains(where: { $0 == ";" || isJSWhitespace($0) }) else { return nil }
        return (String(name), String(value))
    }

    private static func check(_ fields: [String: String]) -> WireResult<RelayAuth> {
        let room = fields["room"], key = fields["key"]!, nonce = fields["nonce"]!, sig = fields["sig"]!
        let pairing = fields["pairing"], body = fields["body"]
        guard let action = RelayAction(rawValue: fields["action"]!) else { return refuse(.badField, "unknown action") }
        guard let role = RelayRole(rawValue: fields["role"]!) else { return refuse(.badField, "unknown role") }
        guard isKey(key) else { return refuse(.badKey, "key is not a 32-byte key") }
        if let room, !isKey(room) { return refuse(.badKey, "room is not a 32-byte key") }
        guard let ts = decimalSeconds(fields["ts"]!) else { return refuse(.badField, "ts is not unix seconds") }
        guard Base64URL.isEncoding(nonce, ofLength: 16) else { return refuse(.badField, "nonce is not 16 bytes") }
        if let pairing, !Base64URL.isEncoding(pairing, ofLength: 16) { return refuse(.badField, "pairing is not 16 bytes") }
        if let body, !Base64URL.isEncoding(body, ofLength: 32) { return refuse(.badField, "body is not a SHA-256") }
        guard Base64URL.isEncoding(sig, ofLength: 64) else { return refuse(.badField, "sig is not 64 bytes") }

        if action == .connect {
            guard let room else { return refuse(.missingField, "connect names no room") }
            if body != nil { return refuse(.badField, "connect has no body") }
            if role == .computer, key != room { return refuse(.badField, "a computer connects to its own room only") }
            if role == .computer, pairing != nil { return refuse(.badField, "a computer does not pair") }
            if role == .phone, key == room { return refuse(.badField, "a phone key is not a room") }
        } else {
            if room != nil || pairing != nil { return refuse(.badField, "\(action.rawValue) names no room or pairing") }
            if body == nil { return refuse(.missingField, "\(action.rawValue) signs its body") }
            let expected: RelayRole = action == .pushSend ? .computer : .phone
            if role != expected { return refuse(.badField, "\(action.rawValue) comes from a \(expected.rawValue)") }
        }
        return .success(RelayAuth(
            action: action, role: role, room: room, key: key, ts: ts, nonce: nonce, pairing: pairing, body: body, sig: sig
        ))
    }

    /// The header. Throws for a value its own decoder would refuse.
    public func encoded() throws -> String {
        let values: [String: String?] = [
            "v": "1", "action": action.rawValue, "role": role.rawValue, "room": room, "key": key, "ts": String(ts),
            "nonce": nonce, "pairing": pairing, "body": body, "sig": sig,
        ]
        let header = Self.order.compactMap { name in values[name]!.map { "\(name)=\($0)" } }.joined(separator: Self.separator)
        _ = try Self.decode(header).get()
        return header
    }

    /// The exact text (as UTF-8) the client signs and the relay verifies.
    /// `host` is the relay's authority as the client dialled it.
    public func signingString(host: String) -> String {
        [
            Self.context, host, action.rawValue, role.rawValue, room ?? "-", key, String(ts), nonce, pairing ?? "-", body ?? "-",
        ].joined(separator: "\n")
    }

    /// Refuses a header signed more than the window away from `now`, either way.
    public func checkTime(now: Int) -> WireResult<RelayAuth> {
        let skew = abs(now - ts)
        return skew > RelayLimits.authWindowSeconds ? refuse(.stale, "signed \(skew) s away from now") : .success(self)
    }

    /// The header a phone sends to open its WebSocket into `room`, signed now
    /// with a fresh nonce. `pairing` is set only while it pairs.
    public static func signedConnect(
        signer: RelayKey, room: String, pairing: String?, host: String, now: Int, nonce: Data
    ) throws -> String {
        var auth = RelayAuth(
            action: .connect, role: .phone, room: room, key: signer.publicKey, ts: now, nonce: Base64URL.encode(nonce),
            pairing: pairing, body: nil, sig: ""
        )
        auth.sig = Base64URL.encode(try signer.sign(Data(auth.signingString(host: host).utf8)))
        return try auth.encoded()
    }

    /// The header of a phone's request to the push endpoint, over the `body` it sends.
    static func signedPush(_ action: RelayAction, signer: RelayKey, body: Data, host: String, now: Int, nonce: Data) throws -> String {
        var auth = RelayAuth(
            action: action, role: .phone, room: nil, key: signer.publicKey, ts: now, nonce: Base64URL.encode(nonce),
            pairing: nil, body: Base64URL.encode(Data(SHA256.hash(data: body))), sig: ""
        )
        auth.sig = Base64URL.encode(try signer.sign(Data(auth.signingString(host: host).utf8)))
        return try auth.encoded()
    }

    /// The fields as the vectors write them.
    public var jsonValue: JSONValue {
        var members: [String: JSONValue] = [
            "action": .string(action.rawValue), "role": .string(role.rawValue), "key": .string(key),
            "ts": .number(Double(ts)), "nonce": .string(nonce), "sig": .string(sig),
        ]
        if let room { members["room"] = .string(room) }
        if let pairing { members["pairing"] = .string(pairing) }
        if let body { members["body"] = .string(body) }
        return .object(members)
    }
}

/// What JavaScript's `\s` matches.
func isJSWhitespace(_ scalar: Unicode.Scalar) -> Bool {
    switch scalar.value {
    case 0x09...0x0d, 0x20, 0xa0, 0x1680, 0x2000...0x200a, 0x2028, 0x2029, 0x202f, 0x205f, 0x3000, 0xfeff: return true
    default: return false
    }
}

/// An Ed25519 relay key: the routing identity that signs relay requests
/// (ADR-0088, "Keys"). The private half is its 32-byte seed.
public struct RelayKey: Sendable {
    private let key: Curve25519.Signing.PrivateKey

    public init(seed: Data) throws {
        key = try Curve25519.Signing.PrivateKey(rawRepresentation: seed)
    }

    public static func generate() -> RelayKey {
        // swiftlint:disable:next force_try
        try! RelayKey(seed: Curve25519.Signing.PrivateKey().rawRepresentation)
    }

    public var seed: Data { key.rawRepresentation }
    public var publicKeyBytes: Data { key.publicKey.rawRepresentation }
    /// The public key in base64url, as the wire writes it.
    public var publicKey: String { Base64URL.encode(publicKeyBytes) }

    public func sign(_ data: Data) throws -> Data {
        try key.signature(for: data)
    }
}
