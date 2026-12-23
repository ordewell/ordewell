import OrdewellKit
import SwiftUI

/// The paired computers, or, before any, the two ways in: pair one or try the demo.
struct ComputersView: View {
    @EnvironmentObject private var computers: ComputerStore
    @EnvironmentObject private var links: ComputerLinks
    @Binding var path: [Route]

    var body: some View {
        Group {
            if computers.computers.isEmpty && links.keyProblem == nil {
                ContentUnavailableView {
                    Label("No computers yet", systemImage: "laptopcomputer.and.iphone")
                } description: {
                    Text("Pair this phone with a computer running Ordewell.")
                } actions: {
                    Button("Pair a computer") { path.append(.scan) }
                        .buttonStyle(.borderedProminent)
                    Button("Try the demo") { path.append(.demo) }
                        .buttonStyle(.bordered)
                }
            } else {
                List {
                    if let problem = links.keyProblem { KeyProblemSection(problem: problem) }
                    if !computers.computers.isEmpty {
                        Section("Computers") {
                            ForEach(computers.computers) { computer in
                                NavigationLink(value: Route.computer(room: computer.room)) {
                                    row(computer)
                                }
                            }
                        }
                    }
                    Section {
                        Button("Pair a computer") { path.append(.scan) }
                            .disabled(links.keyProblem != nil)
                        Button("Try the demo") { path.append(.demo) }
                    }
                }
            }
        }
        .navigationTitle("Ordewell")
        .toolbar {
            ToolbarItem(placement: .primaryAction) {
                Button {
                    path.append(.settings)
                } label: {
                    Label("Settings", systemImage: "gearshape")
                }
            }
        }
    }

    private func row(_ computer: PairedComputer) -> some View {
        VStack(alignment: .leading, spacing: 3) {
            Text(computer.name).font(.headline)
            if links.keyProblem == nil { StateLabel(state: links.state(of: computer)) }
        }
        .padding(.vertical, 2)
        .accessibilityElement(children: .combine)
    }
}

/// A link's state in a word or two, with a dot that is never the only sign of it.
struct StateLabel: View {
    let state: ComputerLink.State

    var body: some View {
        HStack(spacing: 6) {
            Circle().fill(color).frame(width: 7, height: 7).accessibilityHidden(true)
            Text(text).font(.subheadline).foregroundStyle(.secondary)
        }
    }

    private var text: String {
        switch state {
        case .idle: return "Not connected"
        case .connecting: return "Connecting"
        case .connected: return "Connected"
        case .computerOffline: return "Computer offline"
        case .notAnswering: return "Not answering"
        case .retrying(.clock): return "Check this phone’s clock"
        case .retrying: return "No connection to the relay"
        case .removed: return "Removed by the computer"
        }
    }

    private var color: Color {
        switch state {
        case .connected: return .green
        case .retrying, .notAnswering: return .orange
        case .removed: return .red
        case .idle, .connecting, .computerOffline: return .secondary
        }
    }
}

/// One computer: what its state means, and what can be done about it.
struct ComputerView: View {
    let room: String
    @Binding var path: [Route]
    @EnvironmentObject private var computers: ComputerStore
    @EnvironmentObject private var links: ComputerLinks
    @State private var asksToRemove = false
    @State private var removeFailed = false

    var body: some View {
        if let computer = computers.computers.first(where: { $0.room == room }) {
            let state = links.state(of: computer)
            List {
                Section {
                    StateLabel(state: state)
                    if state == .removed {
                        Button("Pair again") { path.append(.scan) }
                        Button("Check again") { links.retry(computer) }
                    } else if canRetry(state) {
                        Button("Try now") { links.retry(computer) }
                    }
                } footer: {
                    Text(explanation(state))
                }
                Section {
                    LabeledContent("Relay", value: PairingInvite.host(ofRelay: computer.relay))
                    LabeledContent("Paired", value: computer.pairedAt.formatted(date: .abbreviated, time: .shortened))
                }
                Section {
                    Button("Remove from this phone", role: .destructive) { asksToRemove = true }
                        .confirmationDialog("Remove “\(computer.name)” from this phone?", isPresented: $asksToRemove, titleVisibility: .visible) {
                            Button("Remove", role: .destructive) { remove(computer) }
                        } message: {
                            Text("Your computer still lists this phone until you remove it there too.")
                        }
                }
            }
            .navigationTitle(computer.name)
            .navigationBarTitleDisplayMode(.inline)
            .alert("The computer was not removed", isPresented: $removeFailed) {} message: {
                Text("This phone could not save the change. Try again.")
            }
        }
    }

    private func remove(_ computer: PairedComputer) {
        do {
            try links.remove(computer)
            path = []
        } catch {
            removeFailed = true
        }
    }

    private func canRetry(_ state: ComputerLink.State) -> Bool {
        switch state {
        case .retrying, .notAnswering: return true
        default: return false
        }
    }

    private func explanation(_ state: ComputerLink.State) -> String {
        switch state {
        case .idle, .connecting: return ""
        case .connected: return "This phone and the computer are talking, end-to-end encrypted. Sessions come in a later version."
        case .computerOffline: return "The computer is asleep, offline or not running Ordewell. This phone connects when it is back."
        case .notAnswering: return "The relay sees the computer, but it does not answer. This phone keeps trying."
        case .retrying(.clock):
            return "The relay refused this phone’s signature, which happens when its clock is wrong. Turn on Set Automatically in Settings > General > Date & Time."
        case .retrying(.rateLimited): return "This phone connected too often, so the relay asked it to wait a minute."
        case .retrying(.refused(let status)): return "The relay’s address answered, but not as a relay (HTTP \(status)). This phone keeps trying."
        case .retrying: return "The relay cannot be reached. Check this phone’s internet connection. It keeps trying."
        case .removed: return "The computer no longer accepts this phone, so it stopped connecting. Pair again to use it from here."
        }
    }
}

/// Why no computer can be reached: the phone's own keys.
private struct KeyProblemSection: View {
    let problem: ComputerLinks.KeyProblem
    @EnvironmentObject private var links: ComputerLinks

    var body: some View {
        Section {
            Label(title, systemImage: "key.slash").font(.headline)
            Text(detail).font(.subheadline).foregroundStyle(.secondary)
            if problem == .unreadable { Button("Try again") { links.retryKeys() } }
            StartOverButton()
        }
    }

    private var title: String {
        problem == .lost ? "This phone’s keys are gone" : "This phone’s keys did not open"
    }

    private var detail: String {
        problem == .lost
            ? "This happens when Face ID or Touch ID changes while Ordewell requires it, or on a new phone. Start over, then pair your computers again."
            : "The Keychain did not give Ordewell its keys. Try again before you start over."
    }
}

/// Forgets every computer and the phone's keys, after asking.
struct StartOverButton: View {
    @EnvironmentObject private var links: ComputerLinks
    @EnvironmentObject private var lock: AppLock
    @State private var asks = false
    @State private var failed = false

    var body: some View {
        Button("Start over", role: .destructive) { asks = true }
            .confirmationDialog("Forget all computers on this phone?", isPresented: $asks, titleVisibility: .visible) {
                Button("Start over", role: .destructive) {
                    do { try links.startOver(lock: lock) } catch { failed = true }
                }
            } message: {
                Text("This phone makes new keys, and you pair each computer again. Remove the old entry for this phone on each computer.")
            }
            .alert("Could not start over", isPresented: $failed) {} message: {
                Text("The Keychain refused. Try again after restarting this phone.")
            }
    }
}
