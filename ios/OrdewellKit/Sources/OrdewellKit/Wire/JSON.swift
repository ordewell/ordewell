// The JSON the wire carries, read as JavaScript's JSON.parse reads it, and
// refused as `malformed` when one object names a key twice, at any depth and
// however the key is escaped (ADR-0088): parsers disagree on which one wins.
import Foundation

public enum JSONValue: Equatable, Sendable {
    case null
    case bool(Bool)
    case number(Double)
    case string(String)
    case array([JSONValue])
    case object([String: JSONValue])

    public subscript(key: String) -> JSONValue? {
        if case .object(let members) = self { return members[key] }
        return nil
    }

    public var string: String? {
        if case .string(let value) = self { return value }
        return nil
    }

    public var number: Double? {
        if case .number(let value) = self { return value }
        return nil
    }
}

// MARK: - Reading

enum JSONReader {
    struct Failure: Error {}

    /// Parses one JSON text as RFC 8259 and JSON.parse do, or returns nil.
    /// A key twice in one object is reported as `duplicateKey`.
    static func parse(_ text: String) -> Result<JSONValue, ParseError> {
        var parser = Parser(bytes: Array(text.utf8))
        do {
            parser.skipSpace()
            let value = try parser.value(depth: 0)
            parser.skipSpace()
            guard parser.at == parser.bytes.count else { return .failure(.syntax) }
            return .success(value)
        } catch let error as ParseError {
            return .failure(error)
        } catch {
            return .failure(.syntax)
        }
    }

    enum ParseError: Error, Equatable {
        case syntax
        case duplicateKey(String)
    }

    private struct Parser {
        let bytes: [UInt8]
        var at = 0

        mutating func skipSpace() {
            while at < bytes.count, [0x20, 0x09, 0x0a, 0x0d].contains(bytes[at]) { at += 1 }
        }

        mutating func value(depth: Int) throws -> JSONValue {
            guard depth < 512, at < bytes.count else { throw ParseError.syntax }
            switch bytes[at] {
            case UInt8(ascii: "{"): return try object(depth: depth)
            case UInt8(ascii: "["): return try array(depth: depth)
            case UInt8(ascii: "\""): return .string(try string())
            case UInt8(ascii: "t"): try literal("true"); return .bool(true)
            case UInt8(ascii: "f"): try literal("false"); return .bool(false)
            case UInt8(ascii: "n"): try literal("null"); return .null
            default: return .number(try number())
            }
        }

        mutating func literal(_ word: String) throws {
            let expected = Array(word.utf8)
            guard at + expected.count <= bytes.count, Array(bytes[at..<at + expected.count]) == expected else {
                throw ParseError.syntax
            }
            at += expected.count
        }

        mutating func object(depth: Int) throws -> JSONValue {
            at += 1
            var members: [String: JSONValue] = [:]
            skipSpace()
            if at < bytes.count, bytes[at] == UInt8(ascii: "}") {
                at += 1
                return .object(members)
            }
            while true {
                skipSpace()
                guard at < bytes.count, bytes[at] == UInt8(ascii: "\"") else { throw ParseError.syntax }
                let key = try string()
                skipSpace()
                guard at < bytes.count, bytes[at] == UInt8(ascii: ":") else { throw ParseError.syntax }
                at += 1
                skipSpace()
                let member = try value(depth: depth + 1)
                if members[key] != nil { throw ParseError.duplicateKey(key) }
                members[key] = member
                skipSpace()
                guard at < bytes.count else { throw ParseError.syntax }
                if bytes[at] == UInt8(ascii: ",") { at += 1; continue }
                if bytes[at] == UInt8(ascii: "}") { at += 1; return .object(members) }
                throw ParseError.syntax
            }
        }

        mutating func array(depth: Int) throws -> JSONValue {
            at += 1
            var items: [JSONValue] = []
            skipSpace()
            if at < bytes.count, bytes[at] == UInt8(ascii: "]") {
                at += 1
                return .array(items)
            }
            while true {
                skipSpace()
                items.append(try value(depth: depth + 1))
                skipSpace()
                guard at < bytes.count else { throw ParseError.syntax }
                if bytes[at] == UInt8(ascii: ",") { at += 1; continue }
                if bytes[at] == UInt8(ascii: "]") { at += 1; return .array(items) }
                throw ParseError.syntax
            }
        }

        mutating func number() throws -> Double {
            let start = at
            func digits() -> Int {
                let from = at
                while at < bytes.count, bytes[at] >= 0x30, bytes[at] <= 0x39 { at += 1 }
                return at - from
            }
            if at < bytes.count, bytes[at] == UInt8(ascii: "-") { at += 1 }
            guard at < bytes.count else { throw ParseError.syntax }
            if bytes[at] == 0x30 {
                at += 1
            } else if digits() == 0 {
                throw ParseError.syntax
            }
            if at < bytes.count, bytes[at] == UInt8(ascii: ".") {
                at += 1
                guard digits() > 0 else { throw ParseError.syntax }
            }
            if at < bytes.count, bytes[at] == UInt8(ascii: "e") || bytes[at] == UInt8(ascii: "E") {
                at += 1
                if at < bytes.count, bytes[at] == UInt8(ascii: "+") || bytes[at] == UInt8(ascii: "-") { at += 1 }
                guard digits() > 0 else { throw ParseError.syntax }
            }
            guard let value = Double(String(decoding: bytes[start..<at], as: UTF8.self)) else { throw ParseError.syntax }
            return value
        }

        mutating func string() throws -> String {
            at += 1
            var scalars = String.UnicodeScalarView()
            var run = at
            func flush(_ end: Int) {
                if end > run { scalars.append(contentsOf: String(decoding: bytes[run..<end], as: UTF8.self).unicodeScalars) }
            }
            while true {
                guard at < bytes.count else { throw ParseError.syntax }
                let byte = bytes[at]
                if byte == UInt8(ascii: "\"") {
                    flush(at)
                    at += 1
                    return String(scalars)
                }
                if byte < 0x20 { throw ParseError.syntax }
                if byte != UInt8(ascii: "\\") {
                    at += 1
                    continue
                }
                flush(at)
                at += 1
                guard at < bytes.count else { throw ParseError.syntax }
                let escape = bytes[at]
                at += 1
                switch escape {
                case UInt8(ascii: "\""): scalars.append("\"")
                case UInt8(ascii: "\\"): scalars.append("\\")
                case UInt8(ascii: "/"): scalars.append("/")
                case UInt8(ascii: "b"): scalars.append("\u{08}")
                case UInt8(ascii: "f"): scalars.append("\u{0c}")
                case UInt8(ascii: "n"): scalars.append("\n")
                case UInt8(ascii: "r"): scalars.append("\r")
                case UInt8(ascii: "t"): scalars.append("\t")
                case UInt8(ascii: "u"):
                    let unit = try hex4()
                    if (0xd800...0xdbff).contains(unit), at + 1 < bytes.count,
                       bytes[at] == UInt8(ascii: "\\"), bytes[at + 1] == UInt8(ascii: "u") {
                        let save = at
                        at += 2
                        let low = try hex4()
                        if (0xdc00...0xdfff).contains(low) {
                            scalars.append(Unicode.Scalar(0x10000 + ((unit - 0xd800) << 10) + (low - 0xdc00))!)
                        } else {
                            // A lone high surrogate: JavaScript keeps it, Swift cannot.
                            scalars.append("\u{fffd}")
                            at = save
                        }
                    } else {
                        scalars.append(Unicode.Scalar(unit) ?? "\u{fffd}")
                    }
                default:
                    throw ParseError.syntax
                }
                run = at
            }
        }

        mutating func hex4() throws -> UInt32 {
            guard at + 4 <= bytes.count,
                  let unit = UInt32(String(decoding: bytes[at..<at + 4], as: UTF8.self), radix: 16) else {
                throw ParseError.syntax
            }
            at += 4
            return unit
        }
    }
}

/// Parses a JSON object, as `parseObject` does in core.
func parseObject(_ text: String) -> WireResult<[String: JSONValue]> {
    switch JSONReader.parse(text) {
    case .failure(.syntax): return refuse(.malformed, "not JSON")
    case .failure(.duplicateKey(let key)): return refuse(.malformed, "key \"\(key)\" twice in one object")
    case .success(.object(let members)): return .success(members)
    case .success: return refuse(.malformed, "not a JSON object")
    }
}

// MARK: - Writing

extension JSONValue {
    /// The text JSON.stringify writes for this value, keys sorted.
    public var jsonText: String {
        var out = ""
        write(into: &out)
        return out
    }

    private func write(into out: inout String) {
        switch self {
        case .null: out += "null"
        case .bool(let value): out += value ? "true" : "false"
        case .number(let value):
            if value.rounded(.towardZero) == value, abs(value) < 1e21 {
                out += String(Int64(value))
            } else {
                out += "\(value)"
            }
        case .string(let value): JSONValue.quote(value, into: &out)
        case .array(let items):
            out += "["
            for (index, item) in items.enumerated() {
                if index > 0 { out += "," }
                item.write(into: &out)
            }
            out += "]"
        case .object(let members):
            out += "{"
            for (index, key) in members.keys.sorted().enumerated() {
                if index > 0 { out += "," }
                JSONValue.quote(key, into: &out)
                out += ":"
                members[key]!.write(into: &out)
            }
            out += "}"
        }
    }

    /// Escapes as JSON.stringify does: quote, backslash and C0 controls only.
    private static func quote(_ text: String, into out: inout String) {
        out += "\""
        for scalar in text.unicodeScalars {
            switch scalar {
            case "\"": out += "\\\""
            case "\\": out += "\\\\"
            case "\u{08}": out += "\\b"
            case "\u{0c}": out += "\\f"
            case "\n": out += "\\n"
            case "\r": out += "\\r"
            case "\t": out += "\\t"
            default:
                if scalar.value < 0x20 {
                    out += String(format: "\\u%04x", scalar.value)
                } else {
                    out.unicodeScalars.append(scalar)
                }
            }
        }
        out += "\""
    }
}

// MARK: - Fields

/// Reads one field with a check, as core's `Fields` does: an absent field is
/// `missing-field` unless optional; a present one that fails is `bad-field`,
/// or `bad-key` for a key. The first failure wins, and later reads return nil.
/// Unknown fields are ignored.
struct Fields {
    private let object: [String: JSONValue]
    private(set) var failure: WireFailure?

    init(_ object: [String: JSONValue]) {
        self.object = object
    }

    mutating func get<T>(_ name: String, _ error: WireError = .badField, _ check: (JSONValue) -> T?) -> T? {
        read(name, error, optional: false, check)
    }

    mutating func optional<T>(_ name: String, _ error: WireError = .badField, _ check: (JSONValue) -> T?) -> T? {
        read(name, error, optional: true, check)
    }

    mutating func string(_ name: String, _ error: WireError = .badField, _ test: (String) -> Bool) -> String? {
        get(name, error) { value in value.string.flatMap { test($0) ? $0 : nil } }
    }

    mutating func optionalString(_ name: String, _ test: (String) -> Bool) -> String? {
        optional(name) { value in value.string.flatMap { test($0) ? $0 : nil } }
    }

    mutating func key(_ name: String) -> String? {
        string(name, .badKey, isKey)
    }

    mutating func fail(_ error: WireError, _ detail: String) {
        if failure == nil { failure = WireFailure(error, detail) }
    }

    func result<T>(_ build: () -> T) -> WireResult<T> {
        if let failure { return .failure(failure) }
        return .success(build())
    }

    private mutating func read<T>(_ name: String, _ error: WireError, optional: Bool, _ check: (JSONValue) -> T?) -> T? {
        if failure != nil { return nil }
        guard let value = object[name] else {
            if !optional { fail(.missingField, "no \(name)") }
            return nil
        }
        guard let checked = check(value) else {
            fail(error, "\(name) is not valid")
            return nil
        }
        return checked
    }
}

/// Reads `v` first, so a later version is refused as such and not as bad fields.
func versioned(_ json: String) -> WireResult<Fields> {
    parseObject(json).flatMap { object in
        guard let version = object["v"] else { return refuse(.missingField, "no v") }
        guard version == .number(1) else { return refuse(.unsupportedVersion, "version \(version.jsonText)") }
        return .success(Fields(object))
    }
}

func unixSeconds(_ value: JSONValue) -> Int? {
    guard let number = value.number, isUnixSeconds(number) else { return nil }
    return Int(number)
}

func keyList(_ value: JSONValue) -> [String]? {
    guard case .array(let items) = value else { return nil }
    let keys = items.compactMap { $0.string.flatMap { isKey($0) ? $0 : nil } }
    return keys.count == items.count ? keys : nil
}

func firstDuplicate(_ values: [String]) -> String? {
    var seen = Set<String>()
    for value in values where !seen.insert(value).inserted { return value }
    return nil
}
