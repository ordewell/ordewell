// Why a relay connection failed, and so what to do next: most failures pass
// and are tried again, but a phone its computer removed must stop asking.
import Foundation

public enum RelayFailure: Error, Equatable, Sendable {
    /// The computer removed this phone (or never allowed it): HTTP 403, or a
    /// socket closed with 4003. Trying again cannot help; pairing again can.
    case removed
    /// HTTP 401: the relay takes a signature within a minute of its own clock.
    case clock
    /// HTTP 429, or a socket closed with 4008.
    case rateLimited
    /// Another HTTP answer that is not an upgrade: not a relay, or not this one's version.
    case refused(status: Int)
    /// No network, no relay there, or a socket that dropped.
    case unreachable

    public init(_ error: Error) {
        switch error {
        case RelayConnectionError.refused(let status):
            switch status {
            case 401: self = .clock
            case 403: self = .removed
            case 429: self = .rateLimited
            case 500...: self = .unreachable
            default: self = .refused(status: status)
            }
        case RelayConnectionError.closed(RelayClose.revoked): self = .removed
        case RelayConnectionError.closed(RelayClose.rateLimited): self = .rateLimited
        default: self = .unreachable
        }
    }

    /// The least time to wait before asking again. The relay counts connects by the minute.
    var minimumDelay: Double {
        switch self {
        case .rateLimited: return 60
        case .clock, .refused: return 30
        case .removed, .unreachable: return 0
        }
    }
}
