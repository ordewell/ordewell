// What keeps a paired computer from notifying this phone although the switch is
// on, in the one sentence that stands under it.
import Foundation

extension PushNotifications {
    public enum Trouble: Equatable, Sendable {
        /// Nothing was said with the computer since it connected, if it is connected at all.
        case waiting
        /// The computer was there, and it did not come to an end.
        case unfinished
        /// The endpoint refused this phone or the computer, or did not answer, and is asked again then.
        case resting(until: Date)
        /// The endpoint takes a signature within a minute of its own clock.
        case clock
        /// The network is away, or iOS did not give the device token or what the Keychain keeps. Asked again when the app next comes to the front.
        case later
    }

    /// Nil while all is well. `links` is `ComputerLinks.states`.
    public func problem(links: [String: ComputerLink.State]) -> String? {
        Self.problem(troubles, computers: paired, links: links)
    }

    static func problem(_ troubles: [String: Trouble], computers: [PairedComputer], links: [String: ComputerLink.State]) -> String? {
        // Where the way to the computer is shut, that is why nothing is said with it.
        let troubles = Dictionary(uniqueKeysWithValues: troubles.map { room, trouble -> (String, Trouble) in
            guard trouble == .waiting, case .retrying(let failure)? = links[room] else { return (room, trouble) }
            switch failure {
            case .clock: return (room, .clock)
            case .resting(let until): return (room, .resting(until: until))
            default: return (room, .later)
            }
        })
        func again(at time: Date) -> String { String(localized: "Trying again at \(time.formatted(date: .omitted, time: .shortened)).") }
        let troubled = computers.filter { troubles[$0.room] != nil }
        guard !troubled.isEmpty else {
            // The relay that takes the notices is shut to this phone, and may be to the computer.
            for computer in computers where computer.relay == PairingInvite.officialRelay {
                if case .retrying(.resting(let until))? = links[computer.room] { return String(localized: "Notifications may not arrive right now. \(again(at: until))") }
            }
            return nil
        }
        func names(_ which: [PairedComputer]) -> String { which.map(\.name).formatted(.list(type: .and)) }
        if troubled.contains(where: { troubles[$0.room] == .clock }) {
            return String(localized: "This device’s clock is wrong, so notifications are not working. Turn on Set Automatically in Settings > General > Date & Time.")
        }
        if troubled.contains(where: { troubles[$0.room] == .later }) { return String(localized: "Notifications are not working right now. Open Ordewell again later.") }
        let resting = troubled.compactMap { computer -> (computer: PairedComputer, until: Date)? in
            guard case .resting(let until)? = troubles[computer.room] else { return nil }
            return (computer, until)
        }
        if let first = resting.first {
            let from = resting.count == computers.count ? "" : String(localized: " from \(names(resting.map(\.computer)))")
            return String(localized: "Notifications\(from) are not working right now. \(again(at: first.until))")
        }
        let away = troubled.filter { computer in
            guard troubles[computer.room] == .waiting else { return true }
            return ![.connecting, .connected].contains(links[computer.room])
        }
        if away.isEmpty { return String(localized: "Turning on for \(names(troubled)).") }
        if away.count == 1 { return String(localized: "Open Ordewell while \(names(away)) is on to finish turning this on.") }
        return String(localized: "Open Ordewell while \(names(away)) are on to finish turning this on.")
    }
}
