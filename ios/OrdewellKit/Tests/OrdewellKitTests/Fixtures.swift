import Foundation
@testable import OrdewellKit

/// The shared vectors in the repository's protocol/ folder (protocol/README.md),
/// read in place so the app is held to the same files as core and the relay.
enum Fixtures {
    static let repoRoot: URL = {
        // .../ios/OrdewellKit/Tests/OrdewellKitTests/Fixtures.swift
        var url = URL(fileURLWithPath: #filePath)
        for _ in 0..<5 { url.deleteLastPathComponent() }
        return url
    }()

    static func data(_ relativePath: String) throws -> Data {
        try Data(contentsOf: repoRoot.appendingPathComponent(relativePath))
    }

    /// Decodes with Foundation's JSONDecoder, not the codec under test.
    static func load<T: Decodable>(_ type: T.Type, _ relativePath: String) throws -> T {
        try JSONDecoder().decode(T.self, from: data(relativePath))
    }
}

/// A JSON value as Foundation reads it, compared with what the codec decodes.
/// Objects compare as values: key order is each implementation's own.
enum Plain: Decodable, Equatable, CustomStringConvertible {
    case null
    case bool(Bool)
    case number(Double)
    case string(String)
    case array([Plain])
    case object([String: Plain])

    init(from decoder: Decoder) throws {
        let container = try decoder.singleValueContainer()
        if container.decodeNil() { self = .null; return }
        if let value = try? container.decode(Bool.self) { self = .bool(value); return }
        if let value = try? container.decode(Double.self) { self = .number(value); return }
        if let value = try? container.decode(String.self) { self = .string(value); return }
        if let value = try? container.decode([Plain].self) { self = .array(value); return }
        self = .object(try container.decode([String: Plain].self))
    }

    init(_ json: JSONValue) {
        switch json {
        case .null: self = .null
        case .bool(let value): self = .bool(value)
        case .number(let value): self = .number(value)
        case .string(let value): self = .string(value)
        case .array(let items): self = .array(items.map(Plain.init))
        case .object(let members): self = .object(members.mapValues(Plain.init))
        }
    }

    var description: String {
        switch self {
        case .null: return "null"
        case .bool(let value): return String(value)
        case .number(let value): return String(value)
        case .string(let value): return "\"\(value)\""
        case .array(let items): return "[\(items.map(\.description).joined(separator: ","))]"
        case .object(let members):
            return "{\(members.sorted { $0.key < $1.key }.map { "\"\($0.key)\":\($0.value)" }.joined(separator: ","))}"
        }
    }
}

/// wire.json's test-only keys, base64url.
struct WireKeys: Decodable {
    struct Pair: Decodable {
        let `private`: String
        let `public`: String
    }
    let computerRelay: Pair
    let phoneRelay: Pair
    let computerNoise: Pair
    let phoneNoise: Pair
}

struct Fill: Decodable {
    let byte: String
    let count: Int
}

func bytes(hex: String, fill: Fill? = nil) -> Data {
    var out = Data(capacity: hex.count / 2 + (fill?.count ?? 0))
    var index = hex.startIndex
    while index < hex.endIndex {
        let next = hex.index(index, offsetBy: 2)
        out.append(UInt8(hex[index..<next], radix: 16)!)
        index = next
    }
    if let fill {
        out.append(Data(repeating: UInt8(fill.byte, radix: 16)!, count: fill.count))
    }
    return out
}

func hex(_ data: Data) -> String {
    data.map { String(format: "%02x", $0) }.joined()
}

/// The refusal code of a result, or "accepted", as the vectors name them.
func refusal<T>(_ result: WireResult<T>) -> String {
    switch result {
    case .success: return "accepted"
    case .failure(let failure): return failure.error.rawValue
    }
}
