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
    /// The screen in front: a notice of its session would only repeat what is seen there, while its computer is connected.
    var front: Route?
    /// Whether the computer of a room is connected, asked as a notice comes.
    var isLive: (String) -> Bool = { _ in false }

    private let center = UNUserNotificationCenter.current()
    /// iOS gave another token than the last, unasked: late, or because it changed.
    var tokenCame: (() -> Void)?
    /// The session that began on each computer's New session screen, which stays that screen while it is open.
    var begun: [String: String] = [:]
    private var lastToken: Data?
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
        if case .success(let data) = token {
            let isNew = data != lastToken
            lastToken = data
            if waiting.isEmpty, isNew { tokenCame?() }
        }
        for one in waiting { one.resume(with: token) }
    }

    func forgetDevice() { UIApplication.shared.unregisterForRemoteNotifications() }

    /// Whether a screen is of the session a notice is about.
    func isOpen(_ target: PushTarget, on route: Route) -> Bool {
        session(on: route).map(target.isOf) ?? false
    }

    private func session(on route: Route) -> FrontSession? {
        switch route {
        case .session(let room, let session, _): return FrontSession(room: room, id: session.id, workspace: session.workspace)
        case .newSession(let room): return begun[room].map { FrontSession(room: room, id: $0, workspace: nil) }
        default: return nil
        }
    }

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
        var isSeen = false
        if let front, let about = target(of: notification) { isSeen = about.isSeen(on: session(on: front), live: isLive(about.room)) }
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
