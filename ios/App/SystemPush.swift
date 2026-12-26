import OrdewellKit
import UIKit
import UserNotifications

/// iOS's side of notifications: Apple's question, the device token, and the taps.
@MainActor
final class SystemPush: NSObject, ObservableObject, PushSystem {
    static let shared = SystemPush()

    /// A tapped notice's, until the app is unlocked and has gone there.
    @Published var tapped: PushTarget?
    /// The session whose screen is to show what waits, until it does.
    @Published var waiting: PushTarget?
    /// The session on screen: a notice of it would only repeat what is seen there.
    var front: (room: String, session: SessionRef)?

    private let center = UNUserNotificationCenter.current()
    private var tokens: [CheckedContinuation<Data, Error>] = []
    private var deadline: Task<Void, Never>?

    func permission() async -> PushPermission {
        switch await center.notificationSettings().authorizationStatus {
        case .notDetermined: return .notAsked
        case .denied: return .refused
        default: return .allowed
        }
    }

    func ask() async -> Bool {
        (try? await center.requestAuthorization(options: [.alert, .sound])) ?? false
    }

    func deviceToken() async throws -> Data {
        try await withCheckedThrowingContinuation {
            tokens.append($0)
            UIApplication.shared.registerForRemoteNotifications()
            // iOS says nothing while it cannot reach Apple.
            deadline = deadline ?? Task {
                try? await Task.sleep(for: .seconds(20))
                answer(.failure(URLError(.timedOut)))
            }
        }
    }

    func answer(_ token: Result<Data, Error>) {
        deadline?.cancel()
        deadline = nil
        let waiting = tokens
        tokens = []
        for one in waiting { one.resume(with: token) }
    }

    func forgetDevice() { UIApplication.shared.unregisterForRemoteNotifications() }

    /// Those already shown say what they are about.
    func removeShown() { center.removeAllDeliveredNotifications() }

    private func target(of notification: UNNotification) -> PushTarget? {
        PushReceiver(store: .app).target(of: notification.request.content.userInfo, arrived: notification.date)
    }
}

extension PushStore {
    static let app = PushStore(sharedAccessGroup: Bundle.main.object(forInfoDictionaryKey: "OrdewellSharedKeychainGroup") as? String)
}

extension SystemPush: @preconcurrency UNUserNotificationCenterDelegate {
    func userNotificationCenter(
        _ center: UNUserNotificationCenter, didReceive response: UNNotificationResponse, withCompletionHandler completionHandler: @escaping () -> Void
    ) {
        if response.actionIdentifier == UNNotificationDefaultActionIdentifier { tapped = target(of: response.notification) }
        completionHandler()
    }

    func userNotificationCenter(
        _ center: UNUserNotificationCenter, willPresent notification: UNNotification,
        withCompletionHandler completionHandler: @escaping (UNNotificationPresentationOptions) -> Void
    ) {
        let about = target(of: notification)
        let isSeen = front.map { $0.room == about?.room && $0.session == about?.session } ?? false
        completionHandler(isSeen ? [] : [.banner, .list, .sound])
    }
}

final class AppDelegate: NSObject, UIApplicationDelegate {
    /// Before the launch is over, or the tap that launched the app is lost.
    func application(_ application: UIApplication, didFinishLaunchingWithOptions options: [UIApplication.LaunchOptionsKey: Any]? = nil) -> Bool {
        UNUserNotificationCenter.current().delegate = SystemPush.shared
        return true
    }

    func application(_ application: UIApplication, didRegisterForRemoteNotificationsWithDeviceToken token: Data) {
        SystemPush.shared.answer(.success(token))
    }

    func application(_ application: UIApplication, didFailToRegisterForRemoteNotificationsWithError error: Error) {
        // 3000 is iOS's word for a build signed without the push entitlement.
        let cannot = (error as NSError).domain == NSCocoaErrorDomain && (error as NSError).code == 3000
        SystemPush.shared.answer(.failure(cannot ? PushSystemError.notEntitled : error))
    }
}

/// What this build was made to do, from its own Info.plist and profile (ios/project.yml).
enum PushBuild {
    static var environment: PushEnvironment? {
        #if targetEnvironment(simulator)
        let isSimulator = true
        #else
        let isSimulator = false
        #endif
        let profile = Bundle.main.url(forResource: "embedded", withExtension: "mobileprovision").flatMap { try? Data(contentsOf: $0) }
        return .ofBuild(asks: value("OrdewellPush") == "YES", bundle: Bundle.main.bundleIdentifier, profile: profile, simulator: isSimulator)
    }

    static var endpoint: PushEndpoint { PushEndpoint(url: value("OrdewellPushURL").flatMap(URL.init(string:)) ?? PushMessage.officialURL) }

    private static func value(_ key: String) -> String? { Bundle.main.object(forInfoDictionaryKey: key) as? String }
}
