import OrdewellKit
import SwiftUI

@main
struct OrdewellApp: App {
    @StateObject private var computers = ComputerStore.standard()
    @StateObject private var lock = AppLock()
    @Environment(\.scenePhase) private var scenePhase

    var body: some Scene {
        WindowGroup {
            RootView()
                .environmentObject(computers)
                .environmentObject(lock)
                .onChange(of: scenePhase) { _, phase in
                    // Relay sockets live only while the app is active (RelayConnection.setForeground).
                    if phase == .background { lock.appDidEnterBackground() }
                }
        }
    }
}

/// Where the app is: the computers list, a pairing in progress, or the demo.
enum Route: Hashable {
    case scan
    case invite(String)
    case demo
    case demoSession(String)
    case settings
}

struct RootView: View {
    @EnvironmentObject private var lock: AppLock
    @State private var path: [Route] = []

    var body: some View {
        NavigationStack(path: $path) {
            ComputersView(path: $path)
                .navigationDestination(for: Route.self) { route in
                    switch route {
                    case .scan: ScannerView(path: $path)
                    case .invite(let uri): InviteView(uri: uri, path: $path)
                    case .demo: DemoSessionsView(path: $path)
                    case .demoSession(let id): DemoSessionView(sessionID: id)
                    case .settings: SettingsView()
                    }
                }
        }
        .onOpenURL { url in
            // An ordewell://pair link scanned with the Camera app.
            path = [.invite(url.absoluteString)]
        }
        .overlay {
            if lock.isLocked { LockView() }
        }
    }
}
