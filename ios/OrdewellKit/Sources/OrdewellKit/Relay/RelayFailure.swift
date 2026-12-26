// Why a relay connection failed, and so what to do next: most failures pass
// and are tried again, but a phone its computer removed must stop asking, and
// one the relay asked to wait does not ask before that.
import Foundation

public enum RelayFailure: Error, Equatable, Sendable {
    /// The computer removed this phone (or never allowed it): HTTP 403, or a
    /// socket closed with 4003. Trying again cannot help; pairing again can.
    case removed
    /// HTTP 401: the relay takes a signature within a minute of its own clock.
    case clock
    /// HTTP 429, or a socket closed with 4008.
    case rateLimited
    /// The relay is stopped or has used up a limit, and is asked again at this time.
    case resting(until: Date)
    /// Another HTTP answer that is not an upgrade: not a relay, or not this one's version.
    case refused(status: Int)
    /// No network, no relay there, or a socket that dropped.
    case unreachable

    public init(_ error: Error) {
        switch error {
        case RelayConnectionError.refused(let status, let retryAfter):
            switch status {
            case 401: self = .clock
            case 403: self = .removed
            case _ where retryAfter.map { $0 > 0 && (status >= 500 || $0 > Self.eager) } ?? false:
                self = .resting(until: Date(timeIntervalSinceNow: Self.askedWait(error) ?? 0))
            case 429: self = .rateLimited
            case 500...: self = .unreachable
            default: self = .refused(status: status)
            }
        case RelayConnectionError.closed(RelayClose.revoked): self = .removed
        case RelayConnectionError.closed(RelayClose.rateLimited): self = .rateLimited
        default: self = .unreachable
        }
    }

    /// The least time to wait before asking again, where the relay named none.
    var minimumDelay: Double {
        switch self {
        case .clock, .refused: return 30
        case .rateLimited, .resting, .removed, .unreachable: return 0
        }
    }

    /// What the relay asks of one it finds too eager: it counts connects by the minute.
    private static let eager: Double = 60
    /// The longest wait taken at its word, which is the longest the relay asks for.
    private static let longest: Double = 3600

    /// The longest wait there is, spread included.
    static let longestRest = spread(longest, random: 1)

    /// The seconds the relay asked to be left alone for; nil when it did not.
    static func askedWait(_ error: Error) -> Double? {
        switch error {
        case RelayConnectionError.refused(_, let seconds?): return min(max(seconds, 0), longest)
        case RelayConnectionError.refused(status: 429, _), RelayConnectionError.closed(RelayClose.rateLimited): return eager
        default: return nil
        }
    }

    /// A wait the relay asked for, up to a quarter longer and never shorter: it asked many phones at once.
    public static func spread(_ seconds: Double, random: Double = .random(in: 0...1)) -> Double {
        seconds * (1 + random / 4)
    }
}
