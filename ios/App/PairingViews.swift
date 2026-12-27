import OrdewellKit
import SwiftUI

/// A scanned, typed, pasted or opened pairing link. It asks which computer this is
/// before it pairs, wherever the link came from: any web page or message can
/// open one.
struct InviteView: View {
    let uri: String
    /// A typed code stood for it, so what is said of a new one is to type it.
    let typed: Bool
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
                Waiting(String(localized: "Pairing"))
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
                        Text(invite.name.map { String(localized: "Pair with “\($0)”?") } ?? String(localized: "Pair with this computer?"))
                            .font(.title2.weight(.semibold))
                        Text("Continue only if you just opened this code on your own computer.").foregroundStyle(.secondary)
                    }
                    .multilineTextAlignment(.center)
                    .frame(maxWidth: .infinity)
                    .listRowBackground(Color.clear)
                }
                Section {
                    if invite.name == nil {
                        LabeledContent("Computer") {
                            TextField("Name it", text: $typedName).multilineTextAlignment(.trailing)
                        }
                    }
                    LabeledContent("This \(deviceWord)") {
                        TextField("Name", text: $phoneName).multilineTextAlignment(.trailing)
                    }
                    // Named when it is not Ordewell's own: someone set it up, and the person should know whose it is.
                    if invite.relay != PairingInvite.officialRelay { LabeledContent("Relay", value: invite.relayHost) }
                } footer: {
                    if computers.computers.contains(where: { $0.room == invite.room }) {
                        Text("This \(deviceWord) is already paired with it. Pairing again replaces that.")
                    }
                }
            }
            .readableColumn()
            .onGround()
            .safeAreaInset(edge: .bottom) {
                VStack(spacing: 12) {
                    Text("What you send goes to this computer and to the AI services its agents use, under your own accounts.")
                        .font(.footnote).foregroundStyle(.secondary).multilineTextAlignment(.center)
                    Button { pairing = invite } label: { Text("Pair").frame(maxWidth: .infinity) }
                        .mainAction()
                        .disabled(computerName(invite) == nil || PhonePairing.displayName(phoneName) == nil)
                }
                .frame(maxWidth: 480)
                .padding(.horizontal, 20)
                .padding(.vertical, 12)
                .frame(maxWidth: .infinity)
                .onGround()
            }
        case .failure(let failure):
            failed(Self.problem(failure.error))
        }
    }

    private func failed(_ problem: Problem) -> some View {
        Notice(problem.title, symbol: "exclamationmark.circle", text: problem.detail) {
            if problem.canRetry {
                Button("Try again") { self.problem = nil }.mainAction()
                newCode.buttonStyle(.borderless)
            } else {
                newCode.mainAction()
            }
        }
    }

    private var newCode: some View {
        Button(typed ? String(localized: "Type a new code") : String(localized: "Scan a new code")) { path = [typed ? .typeCode : .scan] }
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

    private static func problem(_ error: Error) -> Problem {
        switch error {
        case PairingError.invite(let failure): return problem(failure.error)
        case PairingError.codeUsed:
            return Problem(title: String(localized: "This code no longer works"), detail: String(localized: "It was used, or a newer one replaced it. Show a new code on your computer."), canRetry: false)
        case PairingError.imposter:
            return Problem(
                title: String(localized: "Not the computer it says it is"),
                detail: String(localized: "The code names a computer this \(deviceWord) already knows, with a different key. If it is yours, remove it from this \(deviceWord) first."),
                canRetry: false
            )
        case PairingError.computerOffline:
            return Problem(title: String(localized: "The computer is offline"), detail: String(localized: "Check that it is awake, online and showing the code, then try again."), canRetry: true)
        case PairingError.noAnswer:
            return Problem(
                title: String(localized: "The computer did not answer"),
                detail: String(localized: "It may have refused the code, or already pair with as many phones as it can. Show a new code there and use that."), canRetry: true
            )
        case PairingError.connection(.clock):
            return Problem(title: String(localized: "Check this \(deviceWord)’s clock"), detail: String(localized: "It is more than a minute off, so this \(deviceWord) cannot connect. Turn on Set Automatically in Settings > General > Date & Time."), canRetry: true)
        case PairingError.connection(.rateLimited):
            return Problem(title: String(localized: "Too many tries"), detail: String(localized: "Wait a minute, then try again."), canRetry: true)
        case PairingError.connection(.resting(let until)):
            return Problem(title: String(localized: "The relay is resting"), detail: String(localized: "Try again at \(until.formatted(date: .omitted, time: .shortened))."), canRetry: true)
        case PairingError.connection, PairingError.relay:
            return Problem(title: String(localized: "No connection"), detail: String(localized: "Check this \(deviceWord)’s internet connection, then try again."), canRetry: true)
        case is KeyStoreError:
            return Problem(title: String(localized: "This \(deviceWord)’s keys did not open"), detail: String(localized: "Go back to the list of computers to see what to do."), canRetry: false)
        default:
            return Problem(title: String(localized: "Pairing did not finish"), detail: String(localized: "This \(deviceWord) could not save the computer. Try again with a new code."), canRetry: false)
        }
    }

    private static func problem(_ error: WireError) -> Problem {
        switch error {
        case .expired:
            return Problem(title: String(localized: "This code has expired"), detail: String(localized: "A pairing code lasts five minutes. Show a new one on your computer."), canRetry: false)
        case .expiryTooFar:
            return Problem(title: String(localized: "Check this \(deviceWord)’s clock"), detail: String(localized: "It does not agree with the computer’s. Turn on Set Automatically in Settings > General > Date & Time."), canRetry: false)
        case .unsupportedVersion:
            return Problem(title: String(localized: "This code is from a newer Ordewell"), detail: String(localized: "Update this app, then pair again."), canRetry: false)
        case .badRelayURL:
            return Problem(title: String(localized: "Unknown relay"), detail: String(localized: "The code names a relay this app will not connect to."), canRetry: false)
        default:
            return Problem(
                title: String(localized: "Not a pairing code"),
                detail: String(localized: "In Ordewell on your computer, open Settings > Phones, turn on Remote access, then Pair a phone."), canRetry: false
            )
        }
    }
}
