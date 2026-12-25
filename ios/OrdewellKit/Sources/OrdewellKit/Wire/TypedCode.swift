// The pairing code a person types where there is no camera (ADR-0088, "A typed
// code"): what they typed made into the code, and the code into the address
// the relay holds the sealed invite under and the key that opens it. Held to
// protocol/vectors/code.json, with packages/core/src/remote/noise/typedCode.ts.
import CommonCrypto
import Foundation

public struct TypedCode: Equatable, Sendable {
    public static let length = 12
    /// Crockford's base 32: no I, L, O or U.
    private static let alphabet = Set("0123456789ABCDEFGHJKMNPQRSTVWXYZ")
    private static let lookAlikes: [Character: Character] = ["I": "1", "L": "1", "O": "0", "U": "V"]
    private static let group = 4

    private static let label = "ordewell-code/1"
    /// 0.7 seconds on the oldest iPhone the app runs on, by the ADR's estimate. Another number is another protocol.
    private static let rounds: UInt32 = 1 << 21
    private static let daySeconds = 86_400

    /// Twelve characters of the alphabet.
    public let text: String

    /// Nil until all of it is there, and for more than a code.
    public init?(_ typed: String) {
        text = Self.read(typed)
        guard text.count == Self.length else { return nil }
    }

    /// The characters of a code in `typed`: case, spaces and dashes do not
    /// matter, and a letter no code has is the one it looks like.
    public static func read(_ typed: String) -> String {
        String(typed.unicodeScalars.filter(\.isASCII).compactMap { scalar in
            // ASCII alone, where upper-casing gives one character.
            let character = Character(String(scalar).uppercased())
            let read = lookAlikes[character] ?? character
            return alphabet.contains(read) ? read : nil
        })
    }

    /// `characters` in the groups the computer shows: `K7QF 9MXT 3RDW`.
    static func grouped(_ characters: String) -> String {
        characters.enumerated().map { $0 > 0 && $0.isMultiple(of: group) ? " \($1)" : "\($1)" }.joined()
    }

    /// A field that shows `shown` in groups, after `length` characters at `at`
    /// were replaced with `text`: what it shows now, and where the caret is.
    public static func edited(_ shown: String, at: Int, length: Int, with text: String) -> (shown: String, caret: Int) {
        let before = read(String(shown.prefix(at)))
        let after = read(String(shown.dropFirst(at + length)))
        let typed = read(text)
        // Deleting the space between two groups means the character before it.
        let onlySpace = text.isEmpty && length > 0 && before.count + after.count == read(shown).count
        let kept = onlySpace ? String(before.dropLast()) : before
        let head = kept + typed.prefix(max(0, Self.length - kept.count - after.count))
        return (grouped(head + after), grouped(head).count)
    }

    /// The days whose key a code shown now may have: the one an invite made in
    /// the last five minutes expires on, and in the minutes before midnight UTC the next.
    static func days(now: Int) -> [Int] {
        let first = now / daySeconds
        let last = (now + RelayLimits.pairingTTLSeconds + RelayLimits.authWindowSeconds) / daySeconds
        return Array(first...last)
    }

    /// What the code gives on one day. Slow on purpose: never on the main thread.
    struct Keys {
        let address: Data
        private let key: Data

        fileprivate init(slow: Data) {
            let both = NoiseCrypto.hkdf(Data(label.utf8), slow, outputs: 2)
            address = both[0]
            key = both[1]
        }

        /// The pairing URI in `sealed`; throws for anything this code did not seal.
        func open(_ sealed: Data) throws -> String {
            let padded = try NoiseCrypto.decrypt(key: key, counter: 0, ad: address, ciphertext: sealed)
            guard let end = padded.lastIndex(where: { $0 != UInt8(ascii: " ") }) else { return "" }
            return String(decoding: padded[...end], as: UTF8.self)
        }
    }

    func keys(day: Int) -> Keys {
        let salt = Array("\(Self.label) \(day)".utf8)
        var slow = Data(count: hashLength)
        let status = slow.withUnsafeMutableBytes { out in
            CCKeyDerivationPBKDF(
                CCPBKDFAlgorithm(kCCPBKDF2), text, text.utf8.count, salt, salt.count, CCPseudoRandomAlgorithm(kCCPRFHmacAlgSHA256),
                Self.rounds, out.bindMemory(to: UInt8.self).baseAddress, hashLength
            )
        }
        // It refuses only lengths and algorithms it does not know, and these are fixed.
        precondition(status == kCCSuccess, "PBKDF2 refused its parameters")
        return Keys(slow: slow)
    }

    /// The body that asks the relay for the invite under `address`.
    static func request(address: String) -> Data {
        Data(JSONValue.object(["type": .string("code.take"), "address": .string(address)]).jsonText.utf8)
    }

    /// The sealed invite in the relay's answer.
    static func answer(_ json: String) -> WireResult<Data> {
        parseObject(json).flatMap { object in
            var f = Fields(object)
            guard let type = object["type"] else { return refuse(.missingField, "no type") }
            guard type.string == "code.sealed" else { return refuse(.unknownType, "not a sealed invite") }
            let sealed = f.string("sealed", .badField) { Base64URL.isEncoding($0, ofLength: RelayLimits.sealedInviteBytes) }
            return f.result { Base64URL.decode(sealed!)! }
        }
    }
}
