// What keeps a paired computer from notifying this phone although the switch is
// on, in the one sentence that stands under it.
import Foundation

extension PushNotifications {
    public enum Trouble: Equatable, Sendable {
        /// Nothing was said with the computer since it connected, if it is connected at all.
        case waiting
        /// The computer was there, and it did not come to an end.
        case unfinished
        /// The endpoint refused or did not answer, and is asked again then.
        case resting(until: Date)
        /// The endpoint takes a signature within a minute of its own clock.
        case clock
        /// iOS did not give the device token or what the Keychain keeps. Asked again when the app next comes to the front.
        case later
    }

    /// Nil while all is well. `links` is `ComputerLinks.states`.
    public func problem(links: [String: ComputerLink.State]) -> String? {
        Self.problem(troubles, computers: paired, links: links)
    }

    static func problem(_ troubles: [String: Trouble], computers: [PairedComputer], links: [String: ComputerLink.State]) -> String? {
        let troubled = computers.filter { troubles[$0.room] != nil }
        guard !troubled.isEmpty else { return nil }
        func names(_ which: [PairedComputer]) -> String { which.map(\.name).formatted(.list(type: .and)) }
        if troubled.contains(where: { troubles[$0.room] == .clock || links[$0.room] == .retrying(.clock) }) {
            return "This phone’s clock is wrong, so notifications are not working. Turn on Set Automatically in Settings > General > Date & Time."
        }
        if troubled.contains(where: { troubles[$0.room] == .later }) { return "Notifications are not working right now. Open Ordewell again later." }
        let resting = troubled.compactMap { computer -> (computer: PairedComputer, until: Date)? in
            guard case .resting(let until)? = troubles[computer.room] else { return nil }
            return (computer, until)
        }
        if let first = resting.first {
            let from = resting.count == computers.count ? "" : " from \(names(resting.map(\.computer)))"
            return "Notifications\(from) are not working right now. Trying again at \(first.until.formatted(date: .omitted, time: .shortened))."
        }
        let away = troubled.filter { computer in
            guard troubles[computer.room] == .waiting else { return true }
            return ![.connecting, .connected].contains(links[computer.room])
        }
        if away.isEmpty { return "Turning on for \(names(troubled))." }
        return "Open Ordewell while \(names(away)) \(away.count == 1 ? "is" : "are") on to finish turning this on."
    }
}
