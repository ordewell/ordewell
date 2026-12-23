// When the phone moves between networks, or gets one back. A WebSocket opened
// on the old one can hang for minutes before it fails.
import Foundation
import Network

/// Which path the phone's traffic takes, and whether it has one.
struct NetworkPath: Equatable, Sendable {
    var isUp: Bool
    /// The interfaces in the order the system prefers them, as "en0".
    var interfaces: [String]
}

/// Which path reports are worth a new connection.
struct NetworkChangeFilter {
    private var last: NetworkPath?
    private var lastUp: NetworkPath?

    /// The first report only says where the phone is; losing the network gives
    /// nothing to connect on; the same report twice is no change.
    mutating func isChange(_ path: NetworkPath) -> Bool {
        defer {
            last = path
            if path.isUp { lastUp = path }
        }
        guard let last, path.isUp else { return false }
        return !last.isUp || lastUp != path
    }
}

public enum NetworkChanges {
    /// One element each time there is a new network to connect on, until the task reading it ends.
    public static func stream() -> AsyncStream<Void> {
        AsyncStream { continuation in
            let monitor = NWPathMonitor()
            let filter = Filter()
            monitor.pathUpdateHandler = { path in
                let report = NetworkPath(isUp: path.status == .satisfied, interfaces: path.availableInterfaces.map(\.name))
                if filter.isChange(report) { continuation.yield() }
            }
            continuation.onTermination = { _ in monitor.cancel() }
            monitor.start(queue: DispatchQueue(label: "ai.ordewell.network"))
        }
    }

    /// Used only on the monitor's serial queue.
    private final class Filter: @unchecked Sendable {
        private var filter = NetworkChangeFilter()

        func isChange(_ path: NetworkPath) -> Bool { filter.isChange(path) }
    }
}
