// A Noise transport session over the relay's DATA frames (ADR-0088, "Noise
// inside DATA"), a port of packages/core/src/remote/noise/session.ts. One
// Noise message per DATA frame, in order; the nonce is implicit, so the first
// frame that fails ends the session and the phone handshakes again.
import Foundation

/// Each decrypted frame starts with one byte of kind.
enum FrameKind {
    /// The last (or only) piece of one application message.
    static let end: UInt8 = 0x01
    /// A piece, never empty, with more of the same message to follow.
    static let more: UInt8 = 0x02
    /// No body: the sender rekeys its sending key right after it, the
    /// receiver its receiving key right after decrypting it.
    static let rekey: UInt8 = 0x03
}

/// One transport frame at a time, as the vectors' checker reads and writes them.
enum TransportFrames {
    /// Encrypts one whole frame (kind byte and body); a REKEY frame rekeys after it.
    static func seal(_ plain: Data, with sender: CipherState) throws -> Data {
        let frame = try sender.encrypt(ad: Data(), plaintext: plain)
        if plain.first == FrameKind.rekey { try sender.rekey() }
        return frame
    }

    /// Decrypts one frame to its kind byte and body; a REKEY frame rekeys after it.
    static func open(_ frame: Data, with receiver: CipherState) throws -> Data {
        guard frame.count <= maxNoiseMessage else { throw NoiseError(.tooLarge, "a frame of \(frame.count) bytes") }
        guard frame.count >= tagLength + 1 else { throw NoiseError(.short, "a frame of \(frame.count) bytes") }
        let plain = try receiver.decrypt(ad: Data(), ciphertext: frame)
        switch plain.first {
        case FrameKind.rekey:
            guard plain.count == 1 else { throw NoiseError(.badFrame, "a REKEY frame with a body") }
            try receiver.rekey()
        case FrameKind.more:
            // No limit on a message's length would ever count these, and no sender makes one.
            guard plain.count > 1 else { throw NoiseError(.badFrame, "a MORE frame with nothing in it") }
        case FrameKind.end:
            break
        default:
            throw NoiseError(.badFrame, "a frame of kind \(plain.first.map(String.init) ?? "none")")
        }
        return plain
    }
}

public final class NoiseSession {
    /// The most application bytes one frame carries.
    public static let maxFrameBody = maxNoiseMessage - tagLength - 1

    public let handshakeHash: Data
    /// The peer's static public key, as the handshake proved it.
    public let remoteStatic: Data?
    private var sender: CipherState?
    private var receiver: CipherState?
    private let rekeyEvery: Int
    private let maxMessageBytes: Int
    private var sentUnderKey = 0
    private var pieces = Data()
    private(set) public var peerConfirmed = false
    private(set) public var isClosed = false

    public init(_ keys: HandshakeResult, rekeyEvery: Int = 1 << 20, maxMessageBytes: Int = 16 * 1024 * 1024) {
        handshakeHash = keys.handshakeHash
        remoteStatic = keys.remoteStatic
        sender = keys.send
        receiver = keys.receive
        self.rekeyEvery = rekeyEvery
        self.maxMessageBytes = maxMessageBytes
    }

    /// The frames that carry `message`, each one DATA payload, in order.
    public func send(_ message: Data) throws -> [Data] {
        var frames: [Data] = []
        var at = message.startIndex
        repeat {
            let end = min(at + Self.maxFrameBody, message.endIndex)
            let body = message[at..<end]
            at = end
            if sentUnderKey >= rekeyEvery { frames.append(try rekey()) }
            frames.append(try seal(at < message.endIndex ? FrameKind.more : FrameKind.end, body))
        } while at < message.endIndex
        return frames
    }

    /// A REKEY frame; this side's sending key changes right after it.
    public func rekey() throws -> Data {
        let frame = try seal(FrameKind.rekey, Data())
        try sendKey().rekey()
        sentUnderKey = 0
        return frame
    }

    /// Reads one frame: the whole application message once its last piece
    /// arrives, else nil. Any refusal closes the session before it throws.
    public func receive(_ frame: Data) throws -> Data? {
        let receiver = try receiveKey()
        do {
            let plain = try TransportFrames.open(frame, with: receiver)
            peerConfirmed = true
            let kind = plain.first!
            if kind == FrameKind.rekey { return nil }
            pieces += plain.dropFirst()
            guard pieces.count <= maxMessageBytes else { throw NoiseError(.tooLarge, "a message past \(maxMessageBytes) bytes") }
            if kind == FrameKind.more { return nil }
            defer { pieces = Data() }
            return pieces
        } catch {
            close()
            throw error
        }
    }

    /// Forgets both keys; every later call is refused.
    public func close() {
        isClosed = true
        sender?.wipe()
        receiver?.wipe()
        sender = nil
        receiver = nil
        pieces = Data()
    }

    private func seal(_ kind: UInt8, _ body: Data) throws -> Data {
        let frame = try sendKey().encrypt(ad: Data(), plaintext: Data([kind]) + body)
        sentUnderKey += 1
        return frame
    }

    private func sendKey() throws -> CipherState {
        if isClosed { throw NoiseError(.state, "the session is closed") }
        guard let sender else { throw NoiseError(.state, "this side only receives") }
        return sender
    }

    private func receiveKey() throws -> CipherState {
        if isClosed { throw NoiseError(.state, "the session is closed") }
        guard let receiver else { throw NoiseError(.state, "this side only sends") }
        return receiver
    }
}
