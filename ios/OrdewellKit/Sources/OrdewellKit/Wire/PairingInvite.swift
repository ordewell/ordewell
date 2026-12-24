// The pairing QR code (ADR-0088, "Pairing"): a URI the computer shows and the
// phone's camera reads. A port of packages/core/src/remote/relay/pairing.ts.
import Foundation

public struct PairingInvite: Equatable, Sendable {
    public static let prefix = "ordewell://pair?"
    public static let officialRelay = "wss://relay.ordewell.ai"

    /// The relay's WebSocket base URL, canonical; the connect endpoint is under it.
    public var relay: String
    /// The computer's Ed25519 relay public key, which names its room.
    public var room: String
    /// The computer's X25519 Noise static public key.
    public var noise: String
    /// 16 random bytes naming this pending pairing. The relay sees it.
    public var pairing: String
    /// 32 random bytes, the Noise psk. Only the QR code carries it, or an invite sealed under a typed code.
    public var secret: String
    /// Unix seconds; the invite is refused from this second on.
    public var expires: Int
    /// The computer's name, so the app can ask which one it is about to pair with.
    public var name: String?

    private static let params = ["v", "relay", "room", "noise", "id", "secret", "exp", "name"]

    /// Reads a scanned URI at `now` (Unix seconds, the phone's clock).
    public static func decode(_ uri: String, now: Int) -> WireResult<PairingInvite> {
        guard uri.hasPrefix(prefix) else { return refuse(.malformed, "not an ordewell://pair URI") }
        var values: [String: String] = [:]
        var last = -1
        for part in uri.dropFirst(prefix.count).split(separator: "&", omittingEmptySubsequences: false) {
            let equals = part.firstIndex(of: "=")
            let name = equals.map { String(part[..<$0]) } ?? ""
            // In the computer's order, so a repeat or a reordering is refused too: one invite has one URI.
            guard let index = params.firstIndex(of: name), index > last else {
                return refuse(.malformed, "unknown, repeated or reordered parameter \"\(name)\"")
            }
            last = index
            let raw = String(part[part.index(after: equals!)...])
            guard let value = percentDecode(raw) else { return refuse(.malformed, "\(name) is not percent-encoded") }
            guard encodeURIComponent(value) == raw else {
                return refuse(.malformed, "\(name) is not percent-encoded as encodeURIComponent writes it")
            }
            values[name] = value
        }
        let absent = params.first { $0 != "name" && values[$0] == nil }
        if absent == "v" { return refuse(.missingField, "no v") }
        guard values["v"] == "1" else { return refuse(.unsupportedVersion, "version \(values["v"]!)") }
        if let absent { return refuse(.missingField, "no \(absent)") }

        let relay = values["relay"]!, room = values["room"]!, noise = values["noise"]!
        let id = values["id"]!, secret = values["secret"]!
        if let problem = relayURLProblem(relay) { return refuse(.badRelayURL, problem) }
        guard isKey(room) else { return refuse(.badKey, "room is not a 32-byte key") }
        guard isKey(noise) else { return refuse(.badKey, "noise is not a 32-byte key") }
        guard Base64URL.isEncoding(id, ofLength: 16) else { return refuse(.badField, "id is not 16 bytes") }
        guard Base64URL.isEncoding(secret, ofLength: 32) else { return refuse(.badField, "secret is not 32 bytes") }
        guard let expires = decimalSeconds(values["exp"]!) else { return refuse(.badField, "exp is not unix seconds") }
        let name = values["name"]
        if let name, !isDisplayName(name) { return refuse(.badField, "name is not a display name") }
        if now >= expires { return refuse(.expired, "expired \(now - expires) s ago") }
        // A computer makes an invite valid for the TTL. More than that past the
        // phone's clock, allowing for skew, is an invite no computer of ours made.
        if expires - now > RelayLimits.pairingTTLSeconds + RelayLimits.authWindowSeconds {
            return refuse(.expiryTooFar, "expires \(expires - now) s from now")
        }
        return .success(PairingInvite(relay: relay, room: room, noise: noise, pairing: id, secret: secret, expires: expires, name: name))
    }

    /// The URI a computer puts in the QR code.
    public func encoded() throws -> String {
        let uri = "\(Self.prefix)v=1&relay=\(encodeURIComponent(relay))&room=\(room)&noise=\(noise)"
            + "&id=\(pairing)&secret=\(secret)&exp=\(expires)"
            + (name.map { "&name=\(encodeURIComponent($0))" } ?? "")
        _ = try Self.decode(uri, now: expires - 1).get()
        return uri
    }

    /// The authority the phone dials and signs (`relayAuthSigningString`'s host).
    public var relayHost: String { Self.host(ofRelay: relay) }

    /// The WebSocket upgrade endpoint.
    public var connectURL: URL { Self.connectURL(ofRelay: relay) }

    /// The authority of a canonical relay URL: its host, and its port when not the default.
    public static func host(ofRelay relay: String) -> String {
        let rest = relay.drop(while: { $0 != ":" }).dropFirst(3)
        return String(rest.prefix { $0 != "/" })
    }

    /// The connect endpoint under a canonical relay URL.
    public static func connectURL(ofRelay relay: String) -> URL {
        URL(string: relay + RelayAuth.connectPath)!
    }

    public var jsonValue: JSONValue {
        var members: [String: JSONValue] = [
            "relay": .string(relay), "room": .string(room), "noise": .string(noise), "pairing": .string(pairing),
            "secret": .string(secret), "expires": .number(Double(expires)),
        ]
        if let name { members["name"] = .string(name) }
        return .object(members)
    }

    /// Why `url` is not a relay base URL, or nil when it is one: `wss://`
    /// (plain `ws://` to loopback only, for development), a host and an
    /// optional path, with no credentials, query, fragment or trailing slash,
    /// written as the WHATWG URL parser writes it: no IPv6 host but `[::1]`,
    /// and no `%` or empty segment in the path. Core's `relayUrlProblem`
    /// refuses the same, so a computer never shows a code this app refuses.
    public static func relayURLProblem(_ url: String) -> String? {
        let secure: Bool
        let rest: Substring
        if url.hasPrefix("wss://") {
            secure = true
            rest = url.dropFirst(6)
        } else if url.hasPrefix("ws://") {
            secure = false
            rest = url.dropFirst(5)
        } else {
            return "not a WebSocket URL"
        }
        if rest.contains(where: { "@?#\\".contains($0) }) || url.hasSuffix("/") {
            return "has credentials, a query, a fragment or a trailing slash"
        }
        let authority = rest.prefix { $0 != "/" }
        let path = rest.dropFirst(authority.count)
        let host: Substring
        if authority.hasPrefix("[") {
            guard let close = authority.firstIndex(of: "]") else { return "not a URL" }
            host = authority[...close]
        } else {
            host = authority.prefix { $0 != ":" }
        }
        let portText = authority.dropFirst(host.count)
        guard isCanonicalHost(host) else { return "not written canonically" }
        if !portText.isEmpty {
            let digits = portText.dropFirst()
            guard portText.first == ":", let port = Int(digits), String(port) == digits, (1...65535).contains(port) else {
                return "not written canonically"
            }
            if port == (secure ? 443 : 80) { return "not written canonically" }
        }
        if !path.isEmpty {
            for segment in path.dropFirst().split(separator: "/", omittingEmptySubsequences: false) {
                guard !segment.isEmpty, segment != ".", segment != "..",
                      segment.utf8.allSatisfy(isPathByte) else { return "not written canonically" }
            }
        }
        if !secure, !["localhost", "127.0.0.1", "[::1]"].contains(host) {
            return "plain ws:// is for a relay on this computer only"
        }
        return nil
    }

    private static func isCanonicalHost(_ host: Substring) -> Bool {
        if host.hasPrefix("[") { return host == "[::1]" }
        let labels = host.split(separator: ".", omittingEmptySubsequences: false)
        guard !host.isEmpty, labels.allSatisfy({ !$0.isEmpty }) else { return false }
        guard host.utf8.allSatisfy({ ($0 >= 0x61 && $0 <= 0x7a) || ($0 >= 0x30 && $0 <= 0x39) || $0 == 0x2d || $0 == 0x2e }) else {
            return false
        }
        // A host ending in a number is an IPv4 address to the URL parser, which rewrites any other spelling.
        let last = labels.last!
        let numeric = last.utf8.allSatisfy { $0 >= 0x30 && $0 <= 0x39 } || last.hasPrefix("0x")
        guard numeric else { return true }
        return labels.count == 4 && labels.allSatisfy { label in
            guard let octet = Int(label), String(octet) == label else { return false }
            return (0...255).contains(octet)
        }
    }

    /// RFC 3986 pchar, less `%` and `@`.
    private static func isPathByte(_ byte: UInt8) -> Bool {
        isAlphanumeric(byte) || "-._~!$&'()*+,;=:".utf8.contains(byte)
    }
}

/// JavaScript's encodeURIComponent: every UTF-8 byte but
/// `A-Z a-z 0-9 - _ . ! ~ * ' ( )` as `%` and two upper-case hex digits.
func encodeURIComponent(_ text: String) -> String {
    var out = ""
    for byte in text.utf8 {
        if isAlphanumeric(byte) || "-_.!~*'()".utf8.contains(byte) {
            out.unicodeScalars.append(Unicode.Scalar(byte))
        } else {
            out += String(format: "%%%02X", byte)
        }
    }
    return out
}

/// decodeURIComponent: nil for a stray `%` or bytes that are not UTF-8.
func percentDecode(_ text: String) -> String? {
    var bytes: [UInt8] = []
    var input = Array(text.utf8)[...]
    while let byte = input.popFirst() {
        if byte != UInt8(ascii: "%") {
            bytes.append(byte)
            continue
        }
        guard input.count >= 2, let value = UInt8(String(decoding: input.prefix(2), as: UTF8.self), radix: 16) else {
            return nil
        }
        bytes.append(value)
        input = input.dropFirst(2)
    }
    return String(validating: bytes, as: UTF8.self)
}
