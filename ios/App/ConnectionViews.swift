import OrdewellKit
import SwiftUI

/// What stands between this phone and a computer's sessions, from its link and the channel in it.
enum Connection: Equatable {
    case open
    case connecting
    case offline
    /// The relay, or the way to it, is in the way. Tries again by itself.
    case unreachable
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
            .padding(.horizontal, 16)
            .padding(.vertical, 8)
            .background(.bar)
            .accessibilityElement(children: .combine)
        }
    }

    private var text: String? {
        let last = seen.map { " Last updated \($0.formatted(date: .omitted, time: .shortened))." } ?? ""
        switch connection {
        case .open, .removed, .updateApp, .updateComputer: return nil
        case .connecting: return "Connecting"
        case .offline: return "Computer offline.\(last) This phone connects when it is back."
        case .unreachable: return "No connection.\(last) Trying again."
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
        case .open, .connecting: ProgressView("Connecting to \(computer.name)")
        case .offline:
            ContentUnavailableView(
                "\(computer.name) is offline", systemImage: "laptopcomputer.slash",
                description: Text("It is asleep, offline or not running Ordewell. This phone connects when it is back.")
            )
        case .unreachable:
            ContentUnavailableView {
                Label("No connection", systemImage: "wifi.slash")
            } description: {
                Text("This phone keeps trying.")
            } actions: {
                Button("Try now") { links.retry(computer) }.buttonStyle(.bordered)
            }
        case .removed:
            ContentUnavailableView {
                Label("Removed by \(computer.name)", systemImage: "iphone.slash")
            } description: {
                Text("The computer no longer accepts this phone. Pair again to see its sessions.")
            } actions: {
                Button("Pair again") { path.append(.scan) }.buttonStyle(.borderedProminent)
                Button("Check again") { links.retry(computer) }.buttonStyle(.bordered)
            }
        case .updateApp:
            ContentUnavailableView(
                "Update this app", systemImage: "arrow.down.circle",
                description: Text("\(computer.name) runs a newer Ordewell than this app can speak to.")
            )
        case .updateComputer:
            ContentUnavailableView(
                "Update Ordewell on \(computer.name)", systemImage: "arrow.down.circle",
                description: Text("It runs an older Ordewell than this app can speak to.")
            )
        }
    }
}
