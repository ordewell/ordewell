import OrdewellKit
import SwiftUI

struct SettingsView: View {
    @EnvironmentObject private var lock: AppLock

    var body: some View {
        Form {
            Section {
                Toggle("Require Face ID", isOn: Binding(
                    get: { lock.isEnabled },
                    set: { enabled in Task { await lock.setEnabled(enabled) } }
                ))
                .disabled(!lock.isAvailable && !lock.isEnabled)
            } footer: {
                Text(lock.isAvailable
                    ? "Ask for Face ID each time Ordewell opens. A paired phone can drive every session on its computers."
                    : "Set up Face ID or Touch ID on this device to use this.")
            }
            Section("About") {
                LabeledContent("Version", value: Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String ?? "")
            }
        }
        .navigationTitle("Settings")
    }
}

/// Covers the app until Face ID passes.
struct LockView: View {
    @EnvironmentObject private var lock: AppLock

    var body: some View {
        VStack(spacing: 20) {
            Image(systemName: "lock.fill").font(.system(size: 44))
            Text("Ordewell is locked").font(.title3.weight(.semibold))
            Button("Unlock") { Task { await lock.unlock() } }
                .buttonStyle(.borderedProminent)
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .background(.background)
        .task { await lock.unlock() }
    }
}
