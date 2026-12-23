import OrdewellKit
import SwiftUI

/// A scanned, pasted or opened pairing link. It asks which computer this is
/// before it pairs, wherever the link came from: any web page or message can
/// open one.
struct InviteView: View {
    let uri: String
    @Binding var path: [Route]
    @EnvironmentObject private var computers: ComputerStore
    @EnvironmentObject private var links: ComputerLinks
    @EnvironmentObject private var lock: AppLock
    @AppStorage("ordewell.phoneName") private var phoneName = UIDevice.current.name
    @State private var typedName = ""
    @State private var pairing: PairingInvite?
    @State private var problem: Problem?

    private struct Problem {
        var title: String
        var detail: String
        /// The same code may still work.
        var canRetry: Bool
    }

    var body: some View {
        Group {
            if pairing != nil {
                ProgressView("Pairing").frame(maxWidth: .infinity, maxHeight: .infinity)
            } else if let problem {
                failed(problem)
            } else {
                TimelineView(.periodic(from: .now, by: 1)) { context in
                    question(now: Int(context.date.timeIntervalSince1970))
                }
            }
        }
        .navigationTitle("Pair a computer")
        .navigationBarTitleDisplayMode(.inline)
        // Ends with the screen: going back cancels the pairing.
        .task(id: pairing) {
            if let pairing { await pair(pairing) }
        }
    }

    @ViewBuilder
    private func question(now: Int) -> some View {
        switch PairingInvite.decode(uri.trimmingCharacters(in: .whitespacesAndNewlines), now: now) {
        case .success(let invite):
            Form {
                Section {
                    VStack(spacing: 12) {
                        Image(systemName: "laptopcomputer").font(.system(size: 44)).foregroundStyle(.tint).accessibilityHidden(true)
                        Text(invite.name.map { "Pair with “\($0)”?" } ?? "Pair with this computer?")
                            .font(.title2.weight(.semibold))
                            .multilineTextAlignment(.center)
                        Text("Continue only if you just opened this code on your own computer.")
                            .font(.subheadline).foregroundStyle(.secondary)
                            .multilineTextAlignment(.center)
                    }
                    .frame(maxWidth: .infinity)
                    .padding(.vertical, 8)
                }
                Section {
                    if invite.name == nil {
                        LabeledContent("Computer") {
                            TextField("Name it", text: $typedName).multilineTextAlignment(.trailing)
                        }
                    }
                    LabeledContent("This phone") {
                        TextField("Name", text: $phoneName).multilineTextAlignment(.trailing)
                    }
                    LabeledContent("Relay", value: invite.relayHost)
                    LabeledContent("Code expires in", value: Self.remaining(invite.expires - now)).monospacedDigit()
                } footer: {
                    if computers.computers.contains(where: { $0.room == invite.room }) {
                        Text("This phone is already paired with it. Pairing again replaces that.")
                    }
                }
                Section {
                    Button { pairing = invite } label: {
                        Text("Pair").fontWeight(.semibold).frame(maxWidth: .infinity)
                    }
                    .listRowSeparator(.hidden)
                    .disabled(computerName(invite) == nil || PhonePairing.displayName(phoneName) == nil)
                    Button("Cancel", role: .cancel) { path = [] }.frame(maxWidth: .infinity)
                }
            }
        case .failure(let failure):
            failed(Self.problem(failure.error))
        }
    }

    private func failed(_ problem: Problem) -> some View {
        ContentUnavailableView {
            Label(problem.title, systemImage: "exclamationmark.circle")
        } description: {
            Text(problem.detail)
        } actions: {
            if problem.canRetry {
                Button("Try again") { self.problem = nil }.buttonStyle(.borderedProminent)
                Button("Scan a new code") { path = [.scan] }
            } else {
                Button("Scan a new code") { path = [.scan] }.buttonStyle(.borderedProminent)
            }
        }
    }

    private func computerName(_ invite: PairingInvite) -> String? {
        invite.name ?? PhonePairing.displayName(typedName)
    }

    private func pair(_ invite: PairingInvite) async {
        guard let name = computerName(invite), let phone = PhonePairing.displayName(phoneName) else { return pairing = nil }
        do {
            try await links.pair(invite, name: name, phoneName: phone, gated: lock.isEnabled)
            // The list says the rest: connecting, then connected.
            path = []
        } catch {
            if Task.isCancelled { return }
            problem = Self.problem(error)
            pairing = nil
        }
    }

    private static func remaining(_ seconds: Int) -> String {
        String(format: "%d:%02d", max(seconds, 0) / 60, max(seconds, 0) % 60)
    }

    private static func problem(_ error: Error) -> Problem {
        switch error {
        case PairingError.invite(let failure): return problem(failure.error)
        case PairingError.codeUsed:
            return Problem(title: "This code no longer works", detail: "It was used, or a newer one replaced it. Show a new code on your computer.", canRetry: false)
        case PairingError.imposter:
            return Problem(
                title: "Not the computer it says it is",
                detail: "The code names a computer this phone already knows, with a different key. If it is yours, remove it from this phone first.",
                canRetry: false
            )
        case PairingError.computerOffline:
            return Problem(title: "The computer is offline", detail: "Check that it is awake, online and showing the code, then try again.", canRetry: true)
        case PairingError.noAnswer:
            return Problem(
                title: "The computer did not answer",
                detail: "It may have refused the code, or already pair with as many phones as it can. Show a new code and scan that.", canRetry: true
            )
        case PairingError.connection(.clock):
            return Problem(title: "Check this phone’s clock", detail: "The relay refuses a phone whose clock is more than a minute off.", canRetry: true)
        case PairingError.connection(.rateLimited):
            return Problem(title: "Too many tries", detail: "Wait a minute, then try again.", canRetry: true)
        case PairingError.connection, PairingError.relay:
            return Problem(title: "The relay cannot be reached", detail: "Check this phone’s internet connection, then try again.", canRetry: true)
        case is KeyStoreError:
            return Problem(title: "This phone’s keys did not open", detail: "Go back to the list of computers to see what to do.", canRetry: false)
        default:
            return Problem(title: "Pairing did not finish", detail: "This phone could not save the computer. Try again with a new code.", canRetry: false)
        }
    }

    private static func problem(_ error: WireError) -> Problem {
        switch error {
        case .expired:
            return Problem(title: "This code has expired", detail: "A pairing code lasts five minutes. Show a new one on your computer.", canRetry: false)
        case .expiryTooFar:
            return Problem(title: "Check this phone’s clock", detail: "The code expires further ahead than any computer makes one.", canRetry: false)
        case .unsupportedVersion:
            return Problem(title: "This code is from a newer Ordewell", detail: "Update this app, then scan the code again.", canRetry: false)
        case .badRelayURL:
            return Problem(title: "Unknown relay", detail: "The code names a relay this app will not connect to.", canRetry: false)
        default:
            return Problem(
                title: "Not a pairing code",
                detail: "Scan the code under Settings > Phones in Ordewell on your computer, or run “ordewell pair”.", canRetry: false
            )
        }
    }
}
