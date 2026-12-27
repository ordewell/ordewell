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

/// The line over a screen that still shows what the computer last said.
struct ConnectionBanner: View {
    let connection: Connection
    var seen: Date?

    var body: some View {
        if let text {
            HStack(spacing: 8) {
                if connection == .connecting { ProgressView().controlSize(.small) } else { Image(systemName: "wifi.slash").accessibilityHidden(true) }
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
        let last = seen.map { String(localized: " · Updated \($0.formatted(date: .omitted, time: .shortened))") } ?? ""
        switch connection {
        case .open, .removed, .updateApp, .updateComputer: return nil
        case .connecting: return String(localized: "Connecting")
        case .offline: return String(localized: "Computer offline\(last)")
        case .unreachable: return String(localized: "No connection\(last)")
        case .resting(let until): return String(localized: "Relay resting. Tries again at \(until.formatted(date: .omitted, time: .shortened))")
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
        case .open, .connecting: Waiting(String(localized: "Connecting to \(computer.name)"))
        case .offline:
            Notice(String(localized: "\(computer.name) is offline"), symbol: "laptopcomputer.slash", text: String(localized: "It is asleep, offline or not running Ordewell. This \(deviceWord) connects when it is back."))
        case .unreachable:
            Notice(String(localized: "No connection"), symbol: "wifi.slash", text: String(localized: "Check this \(deviceWord)’s internet connection. It keeps trying.")) {
                Button("Try now") { links.retry(computer) }.otherAction()
            }
        case .resting(let until):
            Notice(String(localized: "The relay is resting"), symbol: "wifi.slash", text: String(localized: "This \(deviceWord) tries again at \(until.formatted(date: .omitted, time: .shortened)).")) {
                Button("Try now") { links.retry(computer) }.otherAction()
            }
        case .removed:
            Notice(String(localized: "No longer paired"), symbol: deviceWord == "iPad" ? "ipad.badge.exclamationmark" : "iphone.slash", text: String(localized: "This \(deviceWord) was removed on \(computer.name). Pair again to see its sessions.")) {
                Button("Pair again") { path.append(.scan) }.mainAction()
                Button("Check again") { links.retry(computer) }.buttonStyle(.borderless)
            }
        case .updateApp:
            Notice(String(localized: "Update this app"), symbol: "arrow.down.circle", text: String(localized: "\(computer.name) runs a newer Ordewell than this app can talk to."))
        case .updateComputer:
            Notice(String(localized: "Update Ordewell on \(computer.name)"), symbol: "arrow.down.circle", text: String(localized: "It runs an older Ordewell than this app can talk to."))
        }
    }
}
