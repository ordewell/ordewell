import OrdewellKit
import SwiftUI

// The demo is the app's own screens over a computer that is a recording
// (`DemoComputer`). Only what would say something untrue there is its own: the
// mark, and the settings.

extension Route {
    /// The demo's computer, opened as a paired one is.
    static let demo = Route.computer(room: DemoComputer.room)
}

extension PairedComputer {
    var isDemo: Bool { room == DemoComputer.room }
}

extension View {
    /// The screen's title, and under it, in the demo, that this is the demo, or that what is shown is being brought up to date.
    func barTitle(_ title: String, on computer: PairedComputer, connecting: String? = nil) -> some View {
        navigationTitle(title).navigationBarTitleDisplayMode(.inline).toolbar {
            if computer.isDemo {
                ToolbarItem(placement: .principal) { DemoTitle(title: title) }
            } else if let connecting {
                ToolbarItem(placement: .principal) { ConnectingTitle(title: title, text: connecting) }
            }
        }
    }
}

private struct DemoTitle: View {
    let title: String

    var body: some View {
        VStack(spacing: 1) {
            Text(title).font(.headline).lineLimit(1)
            Text("Demo")
                .font(.caption2.weight(.semibold))
                .padding(.horizontal, 7).padding(.vertical, 1)
                .background(.quaternary, in: .capsule)
        }
        .accessibilityElement(children: .combine)
        .accessibilityAddTraits(.isHeader)
    }
}

/// The app's settings as the demo has them: there is nothing to notify of, so iOS is asked for nothing.
struct DemoSettingsView: View {
    let computer: PairedComputer
    let startAgain: () -> Void
    @State private var notifies = false

    var body: some View {
        Form {
            Section {
                Toggle("Notifications", isOn: $notifies)
            } footer: {
                Text("When a run needs you or has ended. In the demo this switch does nothing, and iOS is not asked. With a computer of your own, it turns notifications on.")
            }
            Section {
                Button("Start the demo again", action: startAgain)
            } footer: {
                Text("Nothing you do here is kept or sent anywhere.")
            }
        }
        .readableColumn()
        .barTitle("Settings", on: computer)
    }
}
