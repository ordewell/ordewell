// Runs when a notice reaches this phone, before it is shown (ADR-0088,
// "Push"): it opens what the computer sealed and shows that in place of the
// fixed text Apple was given. The phone may be locked, so it reads only what the
// app leaves in the shared Keychain group.
import OrdewellKit
import UserNotifications

final class NotificationService: UNNotificationServiceExtension {
    private let lock = NSLock()
    private var show: ((UNNotificationContent) -> Void)?
    private var payload: [AnyHashable: Any] = [:]

    override func didReceive(_ request: UNNotificationRequest, withContentHandler contentHandler: @escaping (UNNotificationContent) -> Void) {
        lock.withLock {
            show = contentHandler
            payload = request.content.userInfo
        }
        // The group project.yml entitles both to, filled in with the team that signed them.
        let group = Bundle.main.object(forInfoDictionaryKey: "OrdewellSharedKeychainGroup") as? String
        finish(PushReceiver(store: PushStore(sharedAccessGroup: group)).text(of: request.content.userInfo))
    }

    override func serviceExtensionTimeWillExpire() {
        finish(.fixed)
    }

    /// New words on a new notice: whatever else came is the relay's word, and is left out.
    private func finish(_ text: PushText) {
        let (show, payload) = lock.withLock {
            defer { self.show = nil }
            return (self.show, self.payload)
        }
        let content = UNMutableNotificationContent()
        content.title = text.title
        content.body = text.body
        content.sound = .default
        content.userInfo = PushReceiver.sealedPart(of: payload)
        show?(content)
    }
}
