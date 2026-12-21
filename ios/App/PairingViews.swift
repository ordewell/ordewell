import OrdewellKit
import SwiftUI

/// A scanned or pasted pairing link, checked as the computer wrote it
/// (ADR-0088): valid, expired or not a pairing code at all.
struct InviteView: View {
    let uri: String
    @Binding var path: [Route]

    var body: some View {
        TimelineView(.periodic(from: .now, by: 1)) { context in
            content(now: Int(context.date.timeIntervalSince1970))
        }
        .navigationTitle("Pair a computer")
    }

    @ViewBuilder
    private func content(now: Int) -> some View {
        switch PairingInvite.decode(uri.trimmingCharacters(in: .whitespacesAndNewlines), now: now) {
        case .success(let invite):
            List {
                Section {
                    Label("Pairing code read", systemImage: "checkmark.seal")
                        .foregroundStyle(.green)
                    LabeledContent("Relay", value: invite.relayHost)
                    LabeledContent("Expires in", value: Self.remaining(invite.expires - now))
                }
                Section {
                    Text("Pairing finishes once this computer runs a version of Ordewell that supports phones. "
                        + "This version of the app reads and checks the code, but does not pair yet.")
                }
                Section {
                    Button("Try the demo instead") { path = [.demo] }
                }
            }
        case .failure(let failure):
            ContentUnavailableView {
                Label(Self.title(failure.error), systemImage: "qrcode.viewfinder")
            } description: {
                Text(Self.explanation(failure.error))
            } actions: {
                Button("Scan again") { path = [.scan] }
                    .buttonStyle(.borderedProminent)
            }
        }
    }

    static func remaining(_ seconds: Int) -> String {
        String(format: "%d:%02d", max(seconds, 0) / 60, max(seconds, 0) % 60)
    }

    static func title(_ error: WireError) -> String {
        switch error {
        case .expired: return "This code has expired"
        case .unsupportedVersion: return "This code is from a newer Ordewell"
        default: return "Not a pairing code"
        }
    }

    static func explanation(_ error: WireError) -> String {
        switch error {
        case .expired:
            return "A pairing code lasts five minutes. Show a new one on your computer and scan that."
        case .expiryTooFar:
            return "The code expires further ahead than any computer makes one. Check that this phone's clock is right."
        case .unsupportedVersion:
            return "Update this app, then scan the code again."
        case .badRelayURL:
            return "The code names a relay this app will not connect to."
        default:
            return "Scan the code under Settings > Phones in Ordewell on your computer, or run `ordewell pair`."
        }
    }
}
