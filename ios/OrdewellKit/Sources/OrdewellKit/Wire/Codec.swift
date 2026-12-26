// What every part of the relay wire format (ADR-0088) shares: the refusal
// codes, the limits and strict base64url. A port of
// packages/core/src/remote/relay/codec.ts, held to protocol/vectors/wire.json.
import Foundation

/// Why an input was refused. The codes are the contract: core, the relay and
/// the app give the same one for each invalid vector.
public enum WireError: String, Error, Sendable {
    case malformed
    case empty
    case unsupportedVersion = "unsupported-version"
    case missingField = "missing-field"
    case badField = "bad-field"
    case badKey = "bad-key"
    case unknownType = "unknown-type"
    case notAllowedFromSender = "not-allowed-from-sender"
    case tooLarge = "too-large"
    case duplicate
    case tooManyPhones = "too-many-phones"
    case stale
    case expired
    case expiryTooFar = "expiry-too-far"
    case badRelayURL = "bad-relay-url"
}

public struct WireFailure: Error, Equatable, Sendable, CustomStringConvertible {
    public let error: WireError
    public let detail: String

    public init(_ error: WireError, _ detail: String) {
        self.error = error
        self.detail = detail
    }

    public var description: String { "\(error.rawValue): \(detail)" }
}

public typealias WireResult<T> = Result<T, WireFailure>

func refuse<T>(_ error: WireError, _ detail: String) -> WireResult<T> {
    .failure(WireFailure(error, detail))
}

public enum RelayLimits {
    public static let maxPayloadBytes = 65535
    public static let maxFrameBytes = 1 + 32 + 65535
    /// The largest frame after any deflate: zlib's own bound, for its smallest tables.
    public static let maxCompressedFrameBytes = maxFrameBytes + (maxFrameBytes + 7) / 8 + (maxFrameBytes + 63) / 64 + 11
    public static let maxControlBytes = 4096
    public static let maxPhones = 8
    public static let maxPushCiphertextBytes = 2048
    public static let maxPushNoticeBytes = 1792
    public static let maxPushBodyBytes = 4096
    /// An invite sealed under a typed code: 1,024 bytes and a tag.
    public static let sealedInviteBytes = 1024 + 16
    public static let authWindowSeconds = 60
    public static let pairingTTLSeconds = 300
    public static let maxNameBytes = 64
    public static let maxTitleBytes = 120
    public static let maxBodyBytes = 400
    public static let maxSessionBytes = 128
    public static let maxWorkspaceBytes = 512
}

/// WebSocket close codes the relay uses (ADR-0088).
public enum RelayClose {
    public static let normal = 1000
    public static let goingAway = 1001
    public static let tooBig = 1009
    public static let badFrame = 4000
    public static let replaced = 4001
    public static let revoked = 4003
    public static let rateLimited = 4008
    public static let pairingEnded = 4010
}

/// Strict unpadded base64url: padding, other alphabets and a last character
/// with stray low bits are refused, so every byte string has one spelling.
public enum Base64URL {
    private static let alphabet = Array("ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_".utf8)
    private static let values: [UInt8: UInt32] = {
        var table: [UInt8: UInt32] = [:]
        for (index, char) in alphabet.enumerated() { table[char] = UInt32(index) }
        return table
    }()

    public static func decode(_ text: String) -> Data? {
        let chars = Array(text.utf8)
        if chars.count % 4 == 1 { return nil }
        var out = Data(capacity: chars.count * 3 / 4)
        var bits = 0
        var value: UInt32 = 0
        for char in chars {
            guard let six = values[char] else { return nil }
            value = ((value << 6) | six) & 0xffff
            bits += 6
            if bits >= 8 {
                bits -= 8
                out.append(UInt8((value >> UInt32(bits)) & 0xff))
            }
        }
        if value & ((1 << UInt32(bits)) - 1) != 0 { return nil }
        return out
    }

    public static func encode<D: DataProtocol>(_ data: D) -> String {
        var out: [UInt8] = []
        out.reserveCapacity((data.count * 4 + 2) / 3)
        var bits = 0
        var value: UInt32 = 0
        for byte in data {
            value = ((value << 8) | UInt32(byte)) & 0xffff
            bits += 8
            while bits >= 6 {
                bits -= 6
                out.append(alphabet[Int((value >> UInt32(bits)) & 63)])
            }
        }
        if bits > 0 { out.append(alphabet[Int((value << UInt32(6 - bits)) & 63)]) }
        return String(decoding: out, as: UTF8.self)
    }

    /// True when `text` is base64url of exactly `length` bytes.
    public static func isEncoding(_ text: String, ofLength length: Int) -> Bool {
        decode(text)?.count == length
    }
}

/// A 32-byte public or private key, X25519 or Ed25519, in base64url.
func isKey(_ text: String) -> Bool { Base64URL.isEncoding(text, ofLength: 32) }

/// What `Number.isSafeInteger(value) && value >= 0` accepts.
func isUnixSeconds(_ value: Double) -> Bool {
    value >= 0 && value <= 9_007_199_254_740_991 && value.rounded(.towardZero) == value
}

/// `^(0|[1-9][0-9]*)$`, and a safe integer.
func decimalSeconds(_ text: String) -> Int? {
    let digits = Array(text.utf8)
    guard !digits.isEmpty, digits.allSatisfy({ $0 >= 0x30 && $0 <= 0x39 }) else { return nil }
    if digits.count > 1 && digits[0] == 0x30 { return nil }
    guard let value = Int(text), value <= 9_007_199_254_740_991 else { return nil }
    return value
}

/// A name a person gave a device.
func isDisplayName(_ text: String) -> Bool { isLine(text, maxBytes: RelayLimits.maxNameBytes) }

/// One line, with no control or direction characters.
func isLine(_ text: String, maxBytes: Int) -> Bool {
    if text.isEmpty || text.utf8.count > maxBytes { return false }
    return !text.unicodeScalars.contains { scalar in
        let code = scalar.value
        return code <= 0x1f || (code >= 0x7f && code <= 0x9f) || code == 0x200e || code == 0x200f
            || (code >= 0x202a && code <= 0x202e) || (code >= 0x2066 && code <= 0x2069)
    }
}

/// Every byte of `text` in the ASCII set `allowed`, and its length in `range`.
func isASCII(_ text: String, in range: ClosedRange<Int>, where allowed: (UInt8) -> Bool) -> Bool {
    let bytes = text.utf8
    return range.contains(bytes.count) && bytes.allSatisfy(allowed)
}

func isAlphanumeric(_ byte: UInt8) -> Bool {
    (byte >= 0x30 && byte <= 0x39) || (byte >= 0x41 && byte <= 0x5a) || (byte >= 0x61 && byte <= 0x7a)
}

/// `[A-Za-z0-9_-]`
func isBase64URLChar(_ byte: UInt8) -> Bool {
    isAlphanumeric(byte) || byte == 0x2d || byte == 0x5f
}
