// What the demo plays in place of a computer, so the app can be tried, and
// reviewed, before anything is paired. The file is packages/ui's
// (src/phone/demo/recording.ts), whose test keeps the two equal and plays it to
// its end in the session page. It holds a daemon's own answers, which only
// `DemoComputer` reads.
import Foundation

public struct DemoRecording: Sendable {
    /// What the app calls the computer.
    public let computer: String
    /// The sessions there are from the start.
    public let sessions: [SessionRef]
    let content: JSONValue

    public enum LoadError: Error, Equatable {
        case missing
        case unreadable
        case unsupportedVersion(Int)
    }

    public static func decode(_ data: Data) throws -> DemoRecording {
        guard case .success(let content) = JSONReader.parse(String(decoding: data, as: UTF8.self)), let version = content["v"]?.number else { throw LoadError.unreadable }
        guard version == 2 else { throw LoadError.unsupportedVersion(Int(version)) }
        guard let computer = content["computer"]?.string else { throw LoadError.unreadable }
        let sessions = (content["sessions"]?.items ?? []).compactMap { row in
            row["id"]?.string.flatMap { id in row["workspace"]?.string.map { SessionRef(id: id, workspace: $0) } }
        }
        guard !sessions.isEmpty else { throw LoadError.unreadable }
        return DemoRecording(computer: computer, sessions: sessions, content: content)
    }

    /// The recording bundled with OrdewellKit.
    public static func bundled() throws -> DemoRecording {
        guard let url = Bundle.module.url(forResource: "demo-recording", withExtension: "json") else { throw LoadError.missing }
        return try decode(Data(contentsOf: url))
    }
}
