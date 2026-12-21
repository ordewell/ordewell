// The primitives of Noise rev 34's suite `25519_AESGCM_SHA256` (sections
// 12.1, 12.3, 12.4) on CryptoKit, as packages/core/src/remote/noise/crypto.ts
// has them on node:crypto.
import CryptoKit
import Foundation

let dhLength = 32
let hashLength = 32
let tagLength = 16
/// Noise rev 34, section 3: no Noise message is longer.
let maxNoiseMessage = 65535

/// Why a Noise operation was refused. The codes match core's `NoiseErrorCode`
/// where the vectors name them; a message never carries a key or plaintext.
public enum NoiseErrorCode: String, Sendable {
    case decrypt
    case short
    case tooLarge = "too-large"
    case lowOrder = "low-order"
    case badKey = "bad-key"
    case badFrame = "bad-frame"
    case state
    case nonceExhausted = "nonce-exhausted"
    case unsupported
    case wrongPeer = "wrong-peer"
}

public struct NoiseError: Error, Equatable, Sendable, CustomStringConvertible {
    public let code: NoiseErrorCode
    public let detail: String

    init(_ code: NoiseErrorCode, _ detail: String) {
        self.code = code
        self.detail = detail
    }

    public var description: String { "noise \(code.rawValue): \(detail)" }
}

enum NoiseCrypto {
    static func checkKey(_ key: Data, _ what: String) throws {
        guard key.count == dhLength else { throw NoiseError(.badKey, "\(what) is \(key.count) bytes, not \(dhLength)") }
    }

    /// The X25519 public key of a 32-byte private scalar.
    static func publicKey(of privateKey: Data) throws -> Data {
        try checkKey(privateKey, "a private key")
        return try Curve25519.KeyAgreement.PrivateKey(rawRepresentation: privateKey).publicKey.rawRepresentation
    }

    static func generatePrivateKey() -> Data {
        Curve25519.KeyAgreement.PrivateKey().rawRepresentation
    }

    /// X25519, refusing a peer key of small order: the all-zero result is
    /// checked here whatever CryptoKit does, as section 12.1 allows.
    static func dh(_ privateKey: Data, _ publicKey: Data) throws -> Data {
        try checkKey(privateKey, "a private key")
        try checkKey(publicKey, "a peer key")
        let shared: Data
        do {
            let own = try Curve25519.KeyAgreement.PrivateKey(rawRepresentation: privateKey)
            let peer = try Curve25519.KeyAgreement.PublicKey(rawRepresentation: publicKey)
            shared = try own.sharedSecretFromKeyAgreement(with: peer).withUnsafeBytes { Data($0) }
        } catch {
            throw NoiseError(.lowOrder, "the peer key gives no shared secret")
        }
        if shared.allSatisfy({ $0 == 0 }) { throw NoiseError(.lowOrder, "the peer key gives no shared secret") }
        return shared
    }

    /// AESGCM's nonce: 32 bits of zeros, then the counter as 64 bits big-endian.
    private static func nonce(_ counter: UInt64) throws -> AES.GCM.Nonce {
        var bytes = Data(count: 4)
        withUnsafeBytes(of: counter.bigEndian) { bytes.append(contentsOf: $0) }
        return try AES.GCM.Nonce(data: bytes)
    }

    static func encrypt(key: Data, counter: UInt64, ad: Data, plaintext: Data) throws -> Data {
        let box = try AES.GCM.seal(plaintext, using: SymmetricKey(data: key), nonce: nonce(counter), authenticating: ad)
        return box.ciphertext + box.tag
    }

    static func decrypt(key: Data, counter: UInt64, ad: Data, ciphertext: Data) throws -> Data {
        guard ciphertext.count >= tagLength else { throw NoiseError(.short, "a ciphertext shorter than its tag") }
        do {
            let box = try AES.GCM.SealedBox(
                nonce: nonce(counter), ciphertext: ciphertext.prefix(ciphertext.count - tagLength),
                tag: ciphertext.suffix(tagLength)
            )
            return try AES.GCM.open(box, using: SymmetricKey(data: key), authenticating: ad)
        } catch {
            throw NoiseError(.decrypt, "authentication failed")
        }
    }

    static func hash(_ parts: Data...) -> Data {
        var hasher = SHA256()
        for part in parts { hasher.update(data: part) }
        return Data(hasher.finalize())
    }

    private static func hmac(_ key: Data, _ parts: Data...) -> Data {
        var mac = HMAC<SHA256>(key: SymmetricKey(data: key))
        for part in parts { mac.update(data: part) }
        return Data(mac.finalize())
    }

    /// Noise's HKDF (section 4.3), two or three outputs.
    static func hkdf(_ chainingKey: Data, _ input: Data, outputs: Int) -> [Data] {
        let temp = hmac(chainingKey, input)
        let first = hmac(temp, Data([1]))
        let second = hmac(temp, first, Data([2]))
        if outputs == 2 { return [first, second] }
        return [first, second, hmac(temp, second, Data([3]))]
    }

    /// Equal, in time that depends on the length alone.
    static func sameBytes(_ a: Data, _ b: Data) -> Bool {
        guard a.count == b.count else { return false }
        return zip(a, b).reduce(UInt8(0)) { $0 | ($1.0 ^ $1.1) } == 0
    }
}
