import OrdewellKit
import SwiftUI

struct SettingsView: View {
    @Binding var path: [Route]
    @EnvironmentObject private var lock: AppLock

    var body: some View {
        Form {
            Section {
                Toggle("Require Face ID", isOn: Binding(
                    get: { lock.isEnabled },
                    set: { enabled in Task { await lock.setEnabled(enabled) } }
                ))
                .disabled(!lock.isAvailable)
            } footer: {
                Text(lock.isAvailable
                    ? "Ordewell asks for it when it opens. If you change the faces or fingers on this phone, you pair your computers again."
                    : "Set up Face ID or Touch ID on this device to use this.")
            }
            Section {
                Button("Try the demo") { path.append(.demo) }
                LabeledContent("Version", value: Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String ?? "")
            }
        }
        .navigationTitle("Settings")
        .navigationBarTitleDisplayMode(.inline)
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
                Text("Face ID is off or paused on this phone. Lock and unlock the phone with its passcode, or turn Face ID back on in Settings.")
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
