// The daemon routes this app asks for, and the only place one becomes a
// request. The file is packages/ui's (src/phone/routes.ts), which its test
// keeps equal to the daemon's own table. The web view names a route by id with
// its parameters, and whatever it names is held to the session on screen here.
import Foundation

/// The session a screen shows, which its web view cannot leave.
public struct SessionRef: Hashable, Sendable {
    public var id: String
    public var workspace: String

    public init(id: String, workspace: String) {
        self.id = id
        self.workspace = workspace
    }
}

public struct SessionRoutes: Decodable, Sendable {
    struct Route: Decodable, Sendable {
        /// `app`: about the session on screen, and the app's own to make: the page asks for what comes of it.
        enum Screen: String, Decodable, Sendable { case list, session, app }
        var method: String
        var path: String
        var query: [String]?
        /// The name in `path` that is the session's id.
        var session: String?
        /// The body must name the session: without it the change would be the computer's default.
        var sessionInBody: Bool?
        var screen: Screen
    }

    public struct Request: Equatable, Sendable {
        public var method: ChannelMethod
        public var path: String
        public var body: Data
    }

    public enum Refusal: Error, Equatable, Sendable {
        case unknownRoute
        case badParameter(String)
        case anotherSession
        case badBody
    }

    var contract: Int
    var since: Int
    var routes: [String: Route]

    public static let bundled: SessionRoutes = {
        // Part of the app: without it there is no app to run.
        let file = Bundle.module.url(forResource: "session-routes", withExtension: "json")!
        // swiftlint:disable:next force_try
        return try! JSONDecoder().decode(SessionRoutes.self, from: Data(contentsOf: file))
    }()

    /// A native screen's own request, for the sessions list.
    func listRequest(_ id: String, workspace: String? = nil) -> Request? {
        guard let route = routes[id], route.screen == .list, let method = ChannelMethod(rawValue: route.method) else { return nil }
        return Request(method: method, path: route.path + (workspace.map { "?workspace=\(Self.escaped($0))" } ?? ""), body: Data())
    }

    /// What the web view asked, as a request for `session` and no other. Its
    /// workspace is the screen's whatever it said, and a session it names in the
    /// path, the query or the body must be the screen's.
    public func request(_ id: String, _ params: [String: String], body: String?, for session: SessionRef) throws -> Request {
        try request(id, params, body: body, for: session, by: .session)
    }

    /// The app's own call about the session on screen, held to it as the page's are.
    func appRequest(_ id: String, _ params: [String: String], for session: SessionRef) throws -> Request {
        try request(id, params, body: nil, for: session, by: .app)
    }

    private func request(_ id: String, _ params: [String: String], body: String?, for session: SessionRef, by screen: Route.Screen) throws -> Request {
        guard let route = routes[id], route.screen == screen, let method = ChannelMethod(rawValue: route.method) else { throw Refusal.unknownRoute }
        var left = params
        left["workspace"] = nil
        var path = ""
        for part in route.path.split(separator: "/") {
            guard part.first == ":" else {
                path += "/\(part)"
                continue
            }
            let name = String(part.dropFirst())
            guard let value = left.removeValue(forKey: name), !value.isEmpty, value != ".", value != "..", value.utf8.count <= 1024 else { throw Refusal.badParameter(name) }
            if name == route.session, value != session.id { throw Refusal.anotherSession }
            path += "/\(Self.escaped(value))"
        }
        var query: [String] = []
        for name in route.query ?? [] {
            if name == "workspace" {
                query.append("workspace=\(Self.escaped(session.workspace))")
            } else if let value = left.removeValue(forKey: name) {
                if name == "sessionId", value != session.id { throw Refusal.anotherSession }
                query.append("\(name)=\(Self.escaped(value))")
            }
        }
        if let extra = left.keys.min() { throw Refusal.badParameter(extra) }
        return Request(method: method, path: path + (query.isEmpty ? "" : "?\(query.joined(separator: "&"))"), body: try Self.checked(body, method, session, named: route.sessionInBody == true))
    }

    /// The session's own socket says where it begins and no more: the page reads the session itself, in parts (ADR-0090).
    public static func streamPath(_ session: SessionRef, child: String?) throws -> String {
        var path = "/ws/session/\(escaped(session.id))"
        if let child {
            guard !child.isEmpty, child != ".", child != "..", child.utf8.count <= 1024 else { throw Refusal.badParameter("child") }
            path += "/child/\(escaped(child))"
        }
        return "\(path)?workspace=\(escaped(session.workspace))\(child == nil ? "&parts=1" : "")"
    }

    private static func checked(_ body: String?, _ method: ChannelMethod, _ session: SessionRef, named: Bool) throws -> Data {
        guard let body else {
            if named { throw Refusal.badBody }
            return Data()
        }
        guard method != .get, case .success(.object(let fields)) = JSONReader.parse(body) else { throw Refusal.badBody }
        if let folder = fields["workspace"], folder != .string(session.workspace) { throw Refusal.anotherSession }
        if named || fields["sessionId"] != nil, fields["sessionId"] != .string(session.id) { throw Refusal.anotherSession }
        return Data(body.utf8)
    }

    /// As JavaScript's `encodeURIComponent` escapes, which is the one spelling the channel takes.
    static func escaped(_ value: String) -> String {
        value.addingPercentEncoding(withAllowedCharacters: unescaped) ?? ""
    }

    private static let unescaped = CharacterSet(charactersIn: "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_.!~*'()")
}
