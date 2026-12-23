// Noise rev 34's CipherState, SymmetricState and HandshakeState (section 5)
// for the patterns ADR-0088 uses (IK, IKpsk1, K) and the two the published
// vectors pair them with (NN, KN). A port of
// packages/core/src/remote/noise/state.ts. Nothing here knows Ordewell's
// prologues or payloads.
import Foundation

public final class CipherState {
    private var key: Data?
    private var nonce: UInt64 = 0

    init(key: Data? = nil) {
        self.key = key
    }

    var hasKey: Bool { key != nil }

    public func encrypt(ad: Data, plaintext: Data) throws -> Data {
        guard let key else { return plaintext }
        // 2^64-1 is reserved for rekey (section 5.1).
        guard nonce < UInt64.max else { throw NoiseError(.nonceExhausted, "no nonce is left for this key") }
        let ciphertext = try NoiseCrypto.encrypt(key: key, counter: nonce, ad: ad, plaintext: plaintext)
        nonce += 1
        return ciphertext
    }

    /// The nonce advances only when the message decrypts.
    public func decrypt(ad: Data, ciphertext: Data) throws -> Data {
        guard let key else { return ciphertext }
        guard nonce < UInt64.max else { throw NoiseError(.nonceExhausted, "no nonce is left for this key") }
        let plaintext = try NoiseCrypto.decrypt(key: key, counter: nonce, ad: ad, ciphertext: ciphertext)
        nonce += 1
        return plaintext
    }

    /// Section 4.2's default REKEY: the first 32 bytes of encrypting 32 zeros
    /// at nonce 2^64-1. The nonce stays.
    public func rekey() throws {
        guard let key else { throw NoiseError(.state, "rekey before a key") }
        // A copy, not a slice: wipe() counts from zero.
        self.key = Data(try NoiseCrypto.encrypt(key: key, counter: UInt64.max, ad: Data(), plaintext: Data(count: 32)).prefix(32))
    }

    func wipe() {
        if let count = key?.count { key?.resetBytes(in: 0..<count) }
        key = nil
    }
}

private final class SymmetricState {
    /// The current CipherState: a new one, nonce zero, at every new key.
    private(set) var cipherState = CipherState()
    var chainingKey: Data
    var h: Data

    init(protocolName: String) {
        let name = Data(protocolName.utf8)
        h = name.count <= hashLength ? name + Data(count: hashLength - name.count) : NoiseCrypto.hash(name)
        chainingKey = h
    }

    func mixKey(_ input: Data) {
        let out = NoiseCrypto.hkdf(chainingKey, input, outputs: 2)
        chainingKey = out[0]
        setKey(out[1])
    }

    func mixHash(_ data: Data) {
        h = NoiseCrypto.hash(h, data)
    }

    func mixKeyAndHash(_ input: Data) {
        let out = NoiseCrypto.hkdf(chainingKey, input, outputs: 3)
        chainingKey = out[0]
        mixHash(out[1])
        setKey(out[2])
    }

    private func setKey(_ key: Data) {
        cipherState.wipe()
        cipherState = CipherState(key: key)
    }

    func encryptAndHash(_ plaintext: Data) throws -> Data {
        let ciphertext = try cipherState.encrypt(ad: h, plaintext: plaintext)
        mixHash(ciphertext)
        return ciphertext
    }

    func decryptAndHash(_ ciphertext: Data) throws -> Data {
        let plaintext = try cipherState.decrypt(ad: h, ciphertext: ciphertext)
        mixHash(ciphertext)
        return plaintext
    }

    func split() -> (CipherState, CipherState) {
        let out = NoiseCrypto.hkdf(chainingKey, Data(), outputs: 2)
        wipe()
        return (CipherState(key: out[0]), CipherState(key: out[1]))
    }

    func wipe() {
        chainingKey.resetBytes(in: 0..<chainingKey.count)
        cipherState.wipe()
    }
}

enum Token {
    case e, s, ee, es, se, ss, psk
}

private struct Pattern {
    /// The pre-messages: which static keys each side knows of the other before the first message.
    var initiatorPre: Bool
    var responderPre: Bool
    var messages: [[Token]]
    var oneWay: Bool
    var psks = 0

    static let base: [String: Pattern] = [
        "NN": Pattern(initiatorPre: false, responderPre: false, messages: [[.e], [.e, .ee]], oneWay: false),
        "KN": Pattern(initiatorPre: true, responderPre: false, messages: [[.e], [.e, .ee, .se]], oneWay: false),
        "IK": Pattern(initiatorPre: false, responderPre: true, messages: [[.e, .es, .s, .ss], [.e, .ee, .se]], oneWay: false),
        "K": Pattern(initiatorPre: true, responderPre: true, messages: [[.e, .es, .ss]], oneWay: true),
    ]

    /// `Noise_<base>[psk<n>[+psk<n>]...]_25519_AESGCM_SHA256`
    static func of(_ protocolName: String) throws -> Pattern {
        let unsupported = NoiseError(.unsupported, "protocol \"\(protocolName)\"")
        let parts = protocolName.split(separator: "_", omittingEmptySubsequences: false)
        guard parts.count == 5, parts[0] == "Noise", parts[2] == "25519", parts[3] == "AESGCM", parts[4] == "SHA256" else {
            throw unsupported
        }
        let handshake = parts[1]
        let baseName = String(handshake.prefix { $0.isUppercase && $0.isASCII })
        guard var pattern = base[baseName] else { throw unsupported }
        let rest = handshake.dropFirst(baseName.count)
        if rest.isEmpty { return pattern }
        for modifier in rest.split(separator: "+", omittingEmptySubsequences: false) {
            guard modifier.hasPrefix("psk"), let at = Int(modifier.dropFirst(3)), modifier.count == 4 else { throw unsupported }
            // psk0 goes first in the first message; pskN last in the Nth (section 9.2).
            if at == 0 {
                pattern.messages[0].insert(.psk, at: 0)
            } else if at <= pattern.messages.count {
                pattern.messages[at - 1].append(.psk)
            } else {
                throw unsupported
            }
            pattern.psks += 1
        }
        return pattern
    }
}

public struct HandshakeResult {
    /// The CipherState this side encrypts with; nil for the responder of a one-way pattern.
    public let send: CipherState?
    /// The CipherState this side decrypts with; nil for the initiator of a one-way pattern.
    public let receive: CipherState?
    public let handshakeHash: Data
    /// The peer's static public key, as the handshake proved or was given it.
    public let remoteStatic: Data?
}

public final class HandshakeState {
    private let symmetric: SymmetricState
    private let pattern: Pattern
    private let initiator: Bool
    private let staticKey: (privateKey: Data, publicKey: Data)?
    private var ephemeral: (privateKey: Data, publicKey: Data)?
    private let fixedEphemeral: Data?
    private(set) var remoteStatic: Data?
    private var remoteEphemeral: Data?
    private var psks: [Data]
    private var index = 0
    private var failed = false
    private var result: HandshakeResult?

    /// `ephemeral` fixes the ephemeral private key, for vectors only: every
    /// real handshake makes a fresh one.
    public init(
        protocolName: String, initiator: Bool, prologue: Data, staticKey: Data? = nil, remoteStatic: Data? = nil,
        psks: [Data] = [], ephemeral: Data? = nil
    ) throws {
        pattern = try Pattern.of(protocolName)
        self.initiator = initiator
        symmetric = SymmetricState(protocolName: protocolName)
        symmetric.mixHash(prologue)
        self.psks = psks
        guard psks.count == pattern.psks, psks.allSatisfy({ $0.count == 32 }) else {
            throw NoiseError(.badKey, "\(protocolName) takes \(pattern.psks) psk of 32 bytes")
        }
        self.staticKey = try staticKey.map { (privateKey: $0, publicKey: try NoiseCrypto.publicKey(of: $0)) }
        fixedEphemeral = ephemeral
        if let remoteStatic {
            try NoiseCrypto.checkKey(remoteStatic, "the peer static key")
            self.remoteStatic = remoteStatic
        }
        let ownPre = initiator ? pattern.initiatorPre : pattern.responderPre
        let peerPre = initiator ? pattern.responderPre : pattern.initiatorPre
        if ownPre && self.staticKey == nil { throw NoiseError(.state, "\(protocolName) needs this side's static key") }
        if peerPre && self.remoteStatic == nil { throw NoiseError(.state, "\(protocolName) needs the peer's static key") }
        let sendsStatic = pattern.messages.enumerated().contains { at, tokens in tokens.contains(.s) && (at % 2 == 0) == initiator }
        if sendsStatic && self.staticKey == nil { throw NoiseError(.state, "\(protocolName) needs this side's static key") }
        // Pre-messages are hashed initiator first (section 5.3).
        let initiatorKey = initiator ? self.staticKey?.publicKey : self.remoteStatic
        let responderKey = initiator ? self.remoteStatic : self.staticKey?.publicKey
        if pattern.initiatorPre, let initiatorKey { symmetric.mixHash(initiatorKey) }
        if pattern.responderPre, let responderKey { symmetric.mixHash(responderKey) }
    }

    /// Whether the next message is this side's to write.
    public var writing: Bool { (index % 2 == 0) == initiator }

    public var isComplete: Bool { result != nil }

    /// The peer's static public key, once given or read.
    public var peerStatic: Data? { remoteStatic }

    private var usesPsk: Bool { pattern.psks > 0 }

    public func writeMessage(_ payload: Data) throws -> Data {
        try checkTurn(write: true)
        return try guarded {
            var message = Data()
            for token in pattern.messages[index] {
                switch token {
                case .e:
                    let privateKey = fixedEphemeral ?? NoiseCrypto.generatePrivateKey()
                    let pair = (privateKey: privateKey, publicKey: try NoiseCrypto.publicKey(of: privateKey))
                    ephemeral = pair
                    message += pair.publicKey
                    symmetric.mixHash(pair.publicKey)
                    if usesPsk { symmetric.mixKey(pair.publicKey) }
                case .s:
                    message += try symmetric.encryptAndHash(try ownStatic().publicKey)
                case .psk:
                    symmetric.mixKeyAndHash(try nextPsk())
                default:
                    symmetric.mixKey(try agree(token))
                }
            }
            message += try symmetric.encryptAndHash(payload)
            guard message.count <= maxNoiseMessage else { throw NoiseError(.tooLarge, "a handshake message of \(message.count) bytes") }
            try advance()
            return message
        }
    }

    public func readMessage(_ message: Data) throws -> Data {
        try checkTurn(write: false)
        return try guarded {
            guard message.count <= maxNoiseMessage else { throw NoiseError(.tooLarge, "a handshake message of \(message.count) bytes") }
            var rest = Data(message)
            func take(_ length: Int) throws -> Data {
                guard rest.count >= length else { throw NoiseError(.short, "handshake message \(index + 1) is truncated") }
                let part = Data(rest.prefix(length))
                rest = Data(rest.dropFirst(length))
                return part
            }
            for token in pattern.messages[index] {
                switch token {
                case .e:
                    let key = try take(dhLength)
                    remoteEphemeral = key
                    symmetric.mixHash(key)
                    if usesPsk { symmetric.mixKey(key) }
                case .s:
                    let sealed = try take(symmetric.cipherState.hasKey ? dhLength + tagLength : dhLength)
                    remoteStatic = try symmetric.decryptAndHash(sealed)
                case .psk:
                    symmetric.mixKeyAndHash(try nextPsk())
                default:
                    symmetric.mixKey(try agree(token))
                }
            }
            if symmetric.cipherState.hasKey && rest.count < tagLength {
                throw NoiseError(.short, "handshake message \(index + 1) is truncated")
            }
            let payload = try symmetric.decryptAndHash(rest)
            try advance()
            return payload
        }
    }

    /// The split CipherStates and the handshake hash, once the last message is written or read.
    public func finish() throws -> HandshakeResult {
        guard let result else { throw NoiseError(.state, "the handshake is not complete") }
        return result
    }

    private func checkTurn(write: Bool) throws {
        if failed { throw NoiseError(.state, "the handshake already failed") }
        if result != nil { throw NoiseError(.state, "the handshake is complete") }
        if writing != write { throw NoiseError(.state, write ? "it is the peer's turn to write" : "it is this side's turn to write") }
    }

    /// A handshake that failed once stays failed: section 5.3 allows no retry.
    private func guarded<T>(_ step: () throws -> T) throws -> T {
        do {
            return try step()
        } catch {
            failed = true
            ephemeral = nil
            symmetric.wipe()
            throw error
        }
    }

    private func agree(_ token: Token) throws -> Data {
        func need(_ key: Data?, _ what: String) throws -> Data {
            guard let key else { throw NoiseError(.state, "no \(what) key") }
            return key
        }
        let ownEphemeral = { try need(self.ephemeral?.privateKey, "own ephemeral") }
        let peerEphemeral = { try need(self.remoteEphemeral, "peer ephemeral") }
        let peerStatic = { try need(self.remoteStatic, "peer static") }
        let own = { try self.ownStatic().privateKey }
        switch token {
        case .ee: return try NoiseCrypto.dh(ownEphemeral(), peerEphemeral())
        case .ss: return try NoiseCrypto.dh(own(), peerStatic())
        // "es" is the initiator's ephemeral with the responder's static; "se" the reverse.
        case .es: return initiator ? try NoiseCrypto.dh(ownEphemeral(), peerStatic()) : try NoiseCrypto.dh(own(), peerEphemeral())
        case .se: return initiator ? try NoiseCrypto.dh(own(), peerEphemeral()) : try NoiseCrypto.dh(ownEphemeral(), peerStatic())
        default: throw NoiseError(.state, "token \(token)")
        }
    }

    private func ownStatic() throws -> (privateKey: Data, publicKey: Data) {
        guard let staticKey else { throw NoiseError(.state, "no static key on this side") }
        return staticKey
    }

    private func nextPsk() throws -> Data {
        guard !psks.isEmpty else { throw NoiseError(.state, "no psk left") }
        return psks.removeFirst()
    }

    private func advance() throws {
        index += 1
        if index < pattern.messages.count { return }
        let handshakeHash = symmetric.h
        let (initiatorSends, responderSends) = symmetric.split()
        result = HandshakeResult(
            send: initiator ? initiatorSends : (pattern.oneWay ? nil : responderSends),
            receive: initiator ? (pattern.oneWay ? nil : responderSends) : initiatorSends,
            handshakeHash: handshakeHash,
            remoteStatic: remoteStatic
        )
        ephemeral = nil
    }
}
