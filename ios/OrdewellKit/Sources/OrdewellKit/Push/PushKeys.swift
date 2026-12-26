// Who may have sealed a notice to this phone, and what a ciphertext that
// reached it holds (ADR-0088, "Push"). It names no computer, so the phone tries
// each it is paired with. The app and its notification extension read it alike.
import Foundation

/// What the app leaves for its extension beside the Noise private key: public keys, and whether it may say anything.
public struct PushKeys: Codable, Equatable, Sendable {
    public struct Computer: Codable, Equatable, Sendable {
        /// The computer's relay key, which names its room.
        public var room: String
        public var noise: String

        public init(room: String, noise: String) {
            self.room = room
            self.noise = noise
        }
    }

    /// The phone's relay public key.
    public var relay: String
    public var computers: [Computer]
    /// The app is locked with Face ID, so a notice may not say outside it what it is about.
    public var hides: Bool

    public init(relay: String, computers: [Computer], hides: Bool = false) {
        self.relay = relay
        self.computers = computers
        self.hides = hides
    }
}

/// What a ciphertext holds: a notice and the computer it came from, or a reason to show the fixed text.
public enum PushReading: Equatable, Sendable {
    case notice(PushNotice, room: String)
    case fixed(Why)

    public enum Why: String, Sendable {
        /// No paired computer sealed it to this phone.
        case sealed
        /// It opened, and this app does not know what it says.
        case notice
        case seen
        case old
        case early
    }
}

extension PushKeys {
    /// How long a notice is good for after its `ts`, and how far a computer's clock may be ahead.
    static let oldAfter = 2 * 24 * 60 * 60
    static let earlyBefore = 60 * 60

    func read(_ ciphertext: Data, noise: Data, now: Int, seen: Set<String> = []) -> PushReading {
        guard let phone = Base64URL.decode(relay) else { return .fixed(.sealed) }
        for computer in computers {
            guard let room = Base64URL.decode(computer.room), let theirs = Base64URL.decode(computer.noise),
                  let plain = try? PhoneHandshake.openPush(ciphertext, phoneNoise: noise, phoneRelay: phone, room: room, computerNoise: theirs) else { continue }
            guard let text = String(validating: plain, as: UTF8.self), case .success(let notice) = PushNotice.decode(text) else { return .fixed(.notice) }
            if seen.contains(notice.id) { return .fixed(.seen) }
            if now - notice.ts >= Self.oldAfter { return .fixed(.old) }
            if notice.ts - now > Self.earlyBefore { return .fixed(.early) }
            return .notice(notice, room: computer.room)
        }
        return .fixed(.sealed)
    }
}
