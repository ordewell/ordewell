// A notice as it reaches the phone (ADR-0088, "Push"): the words its extension
// puts in place of the fixed text, and what a tap on it opens. Everything beside
// the ciphertext is the relay's word, and is read by neither.
import Foundation

public struct PushText: Equatable, Sendable {
    public var title: String
    public var body: String

    /// For whatever is not to be read: the same words Apple is given.
    public static let fixed = PushText(title: "Ordewell", body: "News from one of your computers.")
}

/// Where a tap leads.
public struct PushTarget: Equatable, Sendable {
    public var room: String
    /// None when the notice names no session with its folder: the computer's list, then.
    public var session: SessionRef?
    public var title: String
    /// Something there waits on the person.
    public var waits: Bool

    /// Whether `front` is of the session the notice is about.
    public func isOf(_ front: FrontSession) -> Bool {
        guard let session, room == front.room, session.id == front.id else { return false }
        return front.workspace == nil || session.workspace == front.workspace
    }

    /// Whether the notice would only repeat what the screen in front shows. One that is not `live`,
    /// its computer's channel not being open, does not show what the notice is about.
    public func isSeen(on front: FrontSession?, live: Bool) -> Bool {
        live && front.map(isOf) ?? false
    }
}

/// The session a screen is of.
public struct FrontSession: Equatable, Sendable {
    public var room: String
    public var id: String
    /// None for one that began on the New session screen, which knows it by its id alone.
    public var workspace: String?

    public init(room: String, id: String, workspace: String?) {
        self.room = room
        self.id = id
        self.workspace = workspace
    }
}

public struct PushReceiver: Sendable {
    private let store: PushStore

    public init(store: PushStore) {
        self.store = store
    }

    /// iOS may run the extension for two notices at once, in one process.
    private static let marking = NSLock()

    /// What to show for a notice that has just come, once it is noted as seen.
    public func text(of payload: [AnyHashable: Any], now: Date = Date()) -> PushText {
        guard let ciphertext = Self.ciphertext(payload), let keys = try? store.keys(), let noise = try? store.noiseKey() else { return .fixed }
        return Self.marking.withLock {
            var marks = store.marks()
            let seconds = Int(now.timeIntervalSince1970)
            switch keys.read(ciphertext, noise: noise, now: seconds, seen: Set(marks.seen.keys)) {
            case .fixed(.sealed):
                marks.unopened += 1
                try? store.write(marks)
                return .fixed
            case .fixed: return .fixed
            case .notice(let notice, _):
                marks.seen = marks.seen.filter { seconds - $0.value < PushKeys.oldAfter }
                marks.seen[notice.id] = notice.ts
                try? store.write(marks)
                return keys.hides ? .fixed : PushText(title: notice.title, body: notice.body)
            }
        }
    }

    /// What a tap opens; nil for a notice that does not. `arrived` is when the
    /// phone got it, since one may be tapped days after.
    public func target(of payload: [AnyHashable: Any], arrived: Date) -> PushTarget? {
        guard let ciphertext = Self.ciphertext(payload), let keys = try? store.keys(), let noise = try? store.noiseKey(),
              case .notice(let notice, let room) = keys.read(ciphertext, noise: noise, now: Int(arrived.timeIntervalSince1970)) else { return nil }
        var session: SessionRef?
        if let id = notice.session, let workspace = notice.workspace { session = SessionRef(id: id, workspace: workspace) }
        return PushTarget(room: room, session: session, title: notice.title, waits: notice.kind != .finished)
    }

    /// All that is kept of what came: the ciphertext, for the tap.
    public static func sealedPart(of payload: [AnyHashable: Any]) -> [AnyHashable: Any] {
        ciphertext(payload).map { ["ordewell": ["v": 1, "ciphertext": Base64URL.encode($0)] as [String: Any]] } ?? [:]
    }

    private static func ciphertext(_ payload: [AnyHashable: Any]) -> Data? {
        guard let ours = payload["ordewell"] as? [String: Any], ours["v"] as? Int == 1, let text = ours["ciphertext"] as? String,
              let bytes = Base64URL.decode(text), bytes.count <= RelayLimits.maxPushCiphertextBytes else { return nil }
        return bytes
    }
}
