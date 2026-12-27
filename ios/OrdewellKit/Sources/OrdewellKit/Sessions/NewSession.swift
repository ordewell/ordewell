// A session still to be started: the id this phone gives it, once, and the
// folders the computer lets a phone start one in. The computer takes each id
// once, so whatever is tapped or lost on the way, one screen is one session.
import Combine
import Foundation

@MainActor
public final class NewSession: ObservableObject {
    public enum State: Equatable, Sendable {
        case reading
        /// The last used first, as the computer lists them. Empty when it has no session yet.
        case ready([String])
        case refused(String)
    }

    public let id: String
    @Published public private(set) var state: State = .reading

    private let channel: ComputerChannel
    private var watch: AnyCancellable?
    private var reads = 0

    public init(channel: ComputerChannel) {
        self.channel = channel
        id = "session-" + (0..<16).map { _ in String(format: "%02x", UInt8.random(in: .min ... .max)) }.joined()
        // The new value, before the property holds it: the next turn of the main actor reads it.
        watch = channel.$state.removeDuplicates().sink { [weak self] _ in Task { await self?.read() } }
    }

    /// Reads the folders, unless they are known: a screen in use keeps the ones it shows.
    public func read() async {
        if case .ready = state { return }
        guard channel.state == .open, let request = SessionRoutes.bundled.listRequest("workspaces.projects") else { return }
        reads += 1
        let current = reads
        state = .reading
        let outcome = await channel.call(request.method, request.path)
        guard current == reads else { return }
        switch outcome {
        case .answer(let status, let body):
            let json = (try? JSONSerialization.jsonObject(with: body)) as? [String: Any]
            if status == 200, let rows = json?["projects"] as? [[String: Any]] {
                state = .ready(rows.compactMap { $0["path"] as? String })
            } else {
                state = .refused(json?["error"] as? String ?? String(localized: "The computer sent a list this app cannot read."))
            }
        // The link says why, and this is asked again when it is back.
        case .notMade, .unanswered: break
        }
    }
}
