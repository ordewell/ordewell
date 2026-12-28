import OrdewellKit
import SwiftUI

/// What stands between this phone and a computer's sessions, from its link and the channel in it.
enum Connection: Equatable {
    case open
    case connecting
    case offline
    /// The relay, or the way to it, is in the way. Tries again by itself.
    case unreachable
    /// The relay asked to be left alone until then.
    case resting(until: Date)
    case removed
    case updateApp
    case updateComputer

    init(link: ComputerLink.State, channel: ComputerChannel.State) {
        if link == .removed {
            self = .removed
        } else if case .outdated(let side) = channel {
            self = side == .us ? .updateApp : .updateComputer
        } else {
            switch link {
            case .connected: self = channel == .open ? .open : .connecting
            case .idle, .connecting: self = .connecting
            case .computerOffline: self = .offline
            case .retrying(.resting(let until)): self = .resting(until: until)
            case .notAnswering, .retrying: self = .unreachable
            case .removed: self = .removed
            }
        }
    }

    var isOpen: Bool { self == .open }
    /// Nothing changes it but the person: the screen gives way to what to do.
    var isFinal: Bool { self == .removed || self == .updateApp || self == .updateComputer }
}

/// From when what is shown is, after a word on the connection. A day other than today is named: a time alone reads as today's.
private func since(_ seen: Date?) -> String {
    guard let seen else { return "" }
    return " · Updated \(seen.formatted(date: Calendar.current.isDateInToday(seen) ? .omitted : .abbreviated, time: .shortened))"
}

/// The words for a screen that is being brought up to date. They stand in its bar, where they move nothing as they come and go.
func connecting(seen: Date?) -> String { "Connecting\(since(seen))" }

struct ConnectingTitle: View {
    let title: String
    let text: String

    var body: some View {
        VStack(spacing: 1) {
            Text(title).font(.headline).lineLimit(1)
            HStack(spacing: 4) {
                ProgressView().controlSize(.mini).accessibilityHidden(true)
                Text(text).font(.caption2).foregroundStyle(.secondary).lineLimit(1).minimumScaleFactor(0.8)
            }
        }
        .accessibilityElement(children: .combine)
        .accessibilityAddTraits(.isHeader)
    }
}

/// The line over a screen that still shows what the computer last said, once it is not merely connecting.
struct ConnectionBanner: View {
    let connection: Connection
    var seen: Date?

    var body: some View {
        if let text {
            HStack(spacing: 8) {
                Image(systemName: "wifi.slash").accessibilityHidden(true)
                Text(text).fixedSize(horizontal: false, vertical: true)
                Spacer(minLength: 0)
            }
            .font(.subheadline)
            .foregroundStyle(.secondary)
            .padding(.horizontal, 20)
            .padding(.vertical, 8)
            .frame(maxWidth: columnWidth)
            .frame(maxWidth: .infinity)
            .onGround()
            .accessibilityElement(children: .combine)
        }
    }

    private var text: String? {
        switch connection {
        case .open, .connecting, .removed, .updateApp, .updateComputer: return nil
        case .offline: return "Computer offline\(since(seen))"
        case .unreachable: return "No connection\(since(seen))"
        case .resting(let until): return "Relay resting. Tries again at \(until.formatted(date: .omitted, time: .shortened))"
        }
    }
}

/// The whole screen, when there is nothing else to show or nothing left to do here.
struct ConnectionView: View {
    let connection: Connection
    let computer: PairedComputer
    @Binding var path: [Route]
    @EnvironmentObject private var links: ComputerLinks

    var body: some View {
        switch connection {
        case .open, .connecting: Waiting("Connecting to \(computer.name)")
        case .offline:
            Notice("\(computer.name) is offline", symbol: "laptopcomputer.slash", text: "It is asleep, offline or not running Ordewell. This \(deviceWord) connects when it is back.")
        case .unreachable:
            Notice("No connection", symbol: "wifi.slash", text: "Check this \(deviceWord)’s internet connection. It keeps trying.") {
                Button("Try now") { links.retry(computer) }.otherAction()
            }
        case .resting(let until):
            Notice("The relay is resting", symbol: "wifi.slash", text: "This \(deviceWord) tries again at \(until.formatted(date: .omitted, time: .shortened)).") {
                Button("Try now") { links.retry(computer) }.otherAction()
            }
        case .removed:
            Notice("No longer paired", symbol: deviceWord == "iPad" ? "ipad.badge.exclamationmark" : "iphone.slash", text: "This \(deviceWord) was removed on \(computer.name). Pair again to see its sessions.") {
                Button("Pair again") { path.append(.scan) }.mainAction()
                Button("Check again") { links.retry(computer) }.buttonStyle(.borderless)
            }
        case .updateApp:
            Notice("Update this app", symbol: "arrow.down.circle", text: "\(computer.name) runs a newer Ordewell than this app can talk to.")
        case .updateComputer:
            Notice("Update Ordewell on \(computer.name)", symbol: "arrow.down.circle", text: "It runs an older Ordewell than this app can talk to.")
        }
    }
}
