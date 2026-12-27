import OrdewellKit
import SwiftUI

struct SettingsView: View {
    @Binding var path: [Route]
    @Environment(\.openURL) private var openURL
    @EnvironmentObject private var push: PushNotifications
    @EnvironmentObject private var lock: AppLock

    var body: some View {
        Form {
            Section {
                Button("Language in iOS Settings") {
                    if let url = URL(string: UIApplication.openSettingsURLString) { openURL(url) }
                }
            }
            NotificationsSection()
            Section {
                Toggle("Require \(biometryName)", isOn: Binding(
                    get: { lock.isEnabled },
                    set: { enabled in Task { await lock.setEnabled(enabled) } }
                ))
                .disabled(!lock.isAvailable)
            } footer: {
                Text(lock.isAvailable
                    ? String(localized: "Ordewell asks for it when it opens. If you change the faces or fingers on this \(deviceWord), you pair your computers again.")
                    : String(localized: "Set up Face ID or Touch ID on this device to use this."))
            }
            Section {
                Link("Privacy", destination: Website.privacy)
                Link("Support", destination: Website.support)
                Link("Source code", destination: Website.source)
            }
            Section {
                Button("Try the demo") { path.append(.demo) }
                LabeledContent("Version", value: Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String ?? "")
            }
        }
        .readableColumn()
        .onGround()
        .task { push.askAgain() }
        .navigationTitle("Settings")
        .navigationBarTitleDisplayMode(.inline)
    }
}

/// The pages the app links to, all opened outside it.
enum Website {
    static let privacy = URL(string: "https://ordewell.ai/privacy")!
    static let support = URL(string: "https://ordewell.ai/support")!
    static let source = URL(string: "https://github.com/ordewell/ordewell")!
}

private struct NotificationsSection: View {
    @EnvironmentObject private var push: PushNotifications
    @EnvironmentObject private var computers: ComputerStore
    @EnvironmentObject private var links: ComputerLinks
    @EnvironmentObject private var lock: AppLock
    @Environment(\.openURL) private var openURL

    var body: some View {
        Section {
            Toggle("Notifications", isOn: Binding(
                get: { push.setting == .on },
                set: { on in Task { await push.turn(on: on) } }
            ))
            .disabled(push.setting == .impossible)
            if push.setting == .refused {
                Button("Open iOS Settings") { openURL(URL(string: UIApplication.openNotificationSettingsURLString)!) }
            }
        } footer: {
            VStack(alignment: .leading, spacing: 6) {
                if let problem = push.problem(links: links.states) { Text(problem).foregroundStyle(Color.primary) }
                Text(explanation)
            }
        }
    }

    private var explanation: String {
        switch push.setting {
        case .impossible: return String(localized: "This build of Ordewell cannot notify you: see ios/README.md.")
        case .refused: return String(localized: "iOS does not let Ordewell notify you. Allow it in iOS Settings.")
        case .off: return about
        case .on:
            let old = computers.computers.filter { push.tooOld.contains($0.room) }.map(\.name)
            return about + (old.isEmpty ? "" : String(localized: " Update Ordewell on \(old.formatted(.list(type: .and))) to hear from it."))
        }
    }

    private var about: String {
        String(localized: "When a run needs you or has ended. ") + (lock.isEnabled
            ? String(localized: "With Require \(biometryName) on, a notification does not say what it is about.")
            : String(localized: "A notification shows the session’s and the task’s name."))
    }
}

/// In place of the app until Face ID passes.
struct LockView: View {
    @EnvironmentObject private var lock: AppLock

    var body: some View {
        VStack(spacing: 20) {
            Image(systemName: "lock.fill").font(.system(size: 44)).foregroundStyle(.secondary).accessibilityHidden(true)
            Text("Ordewell is locked").font(.title3.weight(.semibold))
            Button("Unlock") { Task { await lock.unlock() } }
                .mainAction()
            if !lock.isAvailable {
                Text("\(biometryName) is off or paused on this \(deviceWord). Lock and unlock it with its passcode, or turn \(biometryName) back on in Settings.")
                    .font(.footnote).foregroundStyle(.secondary).multilineTextAlignment(.center)
                StartOverButton().font(.footnote)
            }
        }
        .padding()
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .onGround()
    }
}

/// What the app switcher shows of a locked app: nothing of what was open.
struct CoverView: View {
    var body: some View {
        Image(systemName: "lock.fill")
            .font(.system(size: 44)).foregroundStyle(.secondary)
            .frame(maxWidth: .infinity, maxHeight: .infinity)
            .onGround()
            .accessibilityHidden(true)
    }
}
