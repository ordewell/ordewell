import Foundation
import Testing
@testable import OrdewellKit

/// What the notification extension does, on a phone that holds the vectors' keys.
@Suite("a notice that arrives, and one that is tapped")
struct PushReceiverTests {
    private let vectors: PushVectors
    private let room: String
    private let keychain = MockKeychain()
    private let store: PushStore
    private let receiver: PushReceiver
    private let fixed = PushText(title: "Ordewell", body: "News from one of your computers.")
    private let noiseItem: KeychainItem

    init() throws {
        vectors = try PushVectors.load()
        let keys = try PushVectors.keys()
        room = keys.computerRelay.public
        store = PushStore(backend: keychain, sharedAccessGroup: "TEAMID.shared")
        receiver = PushReceiver(store: store)
        noiseItem = PhoneKeyStore.noiseItem(sharedAccessGroup: "TEAMID.shared")
        try keychain.write(#require(Base64URL.decode(keys.phoneNoise.private)), as: noiseItem)
        try store.write(PushKeys(relay: keys.phoneRelay.public, computers: [.init(room: room, noise: keys.computerNoise.public)]))
    }

    private var now: Date { Date(timeIntervalSince1970: Double(vectors.notices.now)) }

    /// As Apple hands it to the phone (ADR-0088, "What Apple gets").
    private func payload(_ ciphertext: String) -> [AnyHashable: Any] {
        ["aps": ["alert": ["title": "Win a prize", "body": "Tap here"], "mutable-content": 1], "ordewell": ["v": 1, "ciphertext": ciphertext]]
    }

    private var failure: String { get throws { try #require(vectors.notices.shown.first { $0.name.hasPrefix("a failure") }).ciphertext } }
    private var broken: String { get throws { try #require(vectors.notices.fixed.first { $0.name == "one with a changed byte" }).ciphertext } }

    @Test func itSaysWhatTheComputerSealed() throws {
        #expect(try receiver.text(of: payload(failure), now: now) == PushText(title: "Add push to the relay", body: "#3 Test it: It failed."))
        #expect(store.marks().unopened == 0)
    }

    @Test func aRepeatIsTheFixedTextAndIsStillTappable() throws {
        _ = try receiver.text(of: payload(failure), now: now)
        #expect(try receiver.text(of: payload(failure), now: now) == fixed)
        let target = try #require(try receiver.target(of: payload(failure), arrived: now))
        #expect(target == PushTarget(
            room: room, session: SessionRef(id: "sess-1", workspace: #"C:\Users\ada\relay"#), title: "Add push to the relay", waits: true
        ))
    }

    /// The relay's own words are what came beside it, so they are not left standing.
    @Test func oneThatDoesNotOpenIsTheFixedTextAndIsNoted() throws {
        #expect(try receiver.text(of: payload(broken), now: now) == fixed)
        #expect(store.marks().unopened == 1)
        #expect(try receiver.target(of: payload(broken), arrived: now) == nil)
        for odd in [[:], ["ordewell": "x"], ["ordewell": ["v": 2, "ciphertext": try failure]], ["ordewell": ["v": 1]]] as [[AnyHashable: Any]] {
            #expect(receiver.text(of: odd, now: now) == fixed)
        }
        #expect(store.marks().unopened == 1)
    }

    /// One from before the first unlock, when the Keychain gives nothing, says nothing of the credential; nor does a kind from a newer computer.
    @Test func aPhoneThatCannotReadItsKeysNotesNothing() throws {
        let unknown = try #require(vectors.notices.fixed.first { $0.why == "notice" })
        #expect(receiver.text(of: payload(unknown.ciphertext), now: now) == fixed)
        try keychain.delete(noiseItem)
        #expect(try receiver.text(of: payload(failure), now: now) == fixed)
        #expect(store.marks().unopened == 0)
    }

    @Test func aLockedAppsNoticeSaysNothingAndStillOpensItsSession() throws {
        try store.setHides(true)
        #expect(try receiver.text(of: payload(failure), now: now) == fixed)
        #expect(try receiver.target(of: payload(failure), arrived: now)?.session?.id == "sess-1")
        #expect(store.marks().unopened == 0)
        try store.setHides(false)
        // It was seen meanwhile.
        #expect(try receiver.text(of: payload(failure), now: now) == fixed)
    }

    @Test func aTapDaysLaterOpensWhatWasGoodWhenItCame() throws {
        #expect(try receiver.target(of: payload(failure), arrived: now) != nil)
        #expect(try receiver.target(of: payload(failure), arrived: now.addingTimeInterval(3 * 86400)) == nil)
    }

    @Test func theEndOfARunWaitsForNothingAndOneWithNoFolderOpensTheComputersList() throws {
        let ended = try #require(vectors.notices.shown.first { $0.name == "a run ended" })
        #expect(receiver.target(of: payload(ended.ciphertext), arrived: now) == PushTarget(room: room, session: nil, title: "Ordne die Prüfungen 🧪", waits: false))
    }

    /// Several sessions due at once come as one notice that names none: a line for each, and the computer's list on a tap.
    @Test func oneNoticeOfSeveralSessionsOpensTheComputersList() throws {
        let keys = try PushVectors.keys()
        let notice = PushNotice(
            id: "0NHS09TV1tfY2drb3N3e3w", ts: vectors.notices.now, kind: .needsYou, title: "2 sessions",
            body: "Add push to the relay\nRework the import screen", session: nil
        )
        // As the computer seals it.
        let phoneNoise = try NoiseCrypto.publicKey(of: #require(Base64URL.decode(keys.phoneNoise.private)))
        let sealing = try HandshakeState(
            protocolName: NoiseUse.push.protocolName, initiator: true,
            prologue: noisePrologue(.push, room: #require(Base64URL.decode(room)), bound: #require(Base64URL.decode(keys.phoneRelay.public))),
            staticKey: #require(Base64URL.decode(keys.computerNoise.private)), remoteStatic: phoneNoise
        )
        let sealed = payload(Base64URL.encode(try sealing.writeMessage(Data(notice.encoded().utf8))))
        #expect(receiver.text(of: sealed, now: now) == PushText(title: "2 sessions", body: "Add push to the relay\nRework the import screen"))
        #expect(receiver.target(of: sealed, arrived: now) == PushTarget(room: room, session: nil, title: "2 sessions", waits: true))
    }

    @Test func anIdIsRememberedForAsLongAsItsTimeWouldDo() throws {
        _ = try receiver.text(of: payload(failure), now: now)
        #expect(store.marks().seen == ["0tPU1dbX2Nna29zd3t_g4Q": vectors.notices.now])
        let ahead = try #require(vectors.notices.shown.first { $0.name.hasPrefix("one from a computer whose clock") })
        _ = receiver.text(of: payload(ahead.ciphertext), now: now.addingTimeInterval(2 * 86400))
        #expect(store.marks().seen.keys.sorted() == ["19jZ2tvc3d7f4OHi4-Tl5g"])
    }

    /// The extension runs on a locked phone and shares one group with the app; the credentials are the app's own.
    @Test func eachThingIsKeptWhereTheOneWhoReadsItCan() throws {
        _ = try receiver.text(of: payload(failure), now: now)
        try store.write(PushCredentials())
        for account in ["push-keys", "push-marks"] {
            let item = try #require(keychain.items[account]).item
            #expect(item.accessGroup == "TEAMID.shared" && item.accessibility == .afterFirstUnlockThisDeviceOnly && !item.requiresBiometry, "\(account)")
        }
        let own = try #require(keychain.items["push-credentials"]).item
        #expect(own.accessGroup == nil && own.accessibility == .afterFirstUnlockThisDeviceOnly)
    }
}

@Suite("whether a notice only repeats what is on screen")
struct SeenNoticeTests {
    private let notice = PushTarget(room: "studio", session: SessionRef(id: "s1", workspace: "/work"), title: "Fix it", waits: true)
    private let front = FrontSession(room: "studio", id: "s1", workspace: "/work")

    @Test func aNoticeOfTheSessionInFrontIsShownWhileItsComputerIsNotConnected() {
        #expect(notice.isSeen(on: front, live: true))
        #expect(!notice.isSeen(on: front, live: false))
    }

    @Test func aNoticeOfAnythingElseIsShown() {
        #expect(!notice.isSeen(on: nil, live: true))
        #expect(!notice.isSeen(on: FrontSession(room: "laptop", id: "s1", workspace: "/work"), live: true))
        #expect(!notice.isSeen(on: FrontSession(room: "studio", id: "s2", workspace: "/work"), live: true))
        #expect(!notice.isSeen(on: FrontSession(room: "studio", id: "s1", workspace: "/other"), live: true))
        #expect(!PushTarget(room: "studio", session: nil, title: "2 sessions", waits: true).isSeen(on: front, live: true))
    }

    @Test func aSessionBegunOnTheNewSessionScreenIsKnownByItsId() {
        #expect(notice.isSeen(on: FrontSession(room: "studio", id: "s1", workspace: nil), live: true))
        #expect(!notice.isSeen(on: FrontSession(room: "studio", id: "s2", workspace: nil), live: true))
    }
}
