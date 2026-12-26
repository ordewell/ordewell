// Push (ADR-0088, "Push"): the JSON bodies of the official push endpoint, and
// the notice a computer seals to a phone with Noise K. A port of
// packages/core/src/remote/relay/push.ts.
import Foundation

public enum PushEnvironment: String, Sendable {
    case production
    case sandbox
}

public enum PushMessage: Equatable, Sendable {
    /// Phone to endpoint: its APNs device token, in hex.
    case register(token: String, environment: PushEnvironment)
    /// Endpoint to phone: what a computer needs to push to it. Opaque.
    case credential(String)
    /// Computer to endpoint: a sealed notice for the phone holding this credential.
    case send(credential: String, ciphertext: String, collapse: String?)
    case unregister(credential: String)

    public static let officialURL = URL(string: "https://relay.ordewell.ai")!

    public static func decode(_ json: String) -> WireResult<PushMessage> {
        parseObject(json).flatMap { object in
            var f = Fields(object)
            guard let type = object["type"] else { return refuse(.missingField, "no type") }
            switch type.string {
            case "push.register":
                let token = f.string("token", .badField, isAPNsToken)
                let environment = f.get("environment") { $0.string.flatMap(PushEnvironment.init(rawValue:)) }
                return f.result { .register(token: token!, environment: environment!) }
            case "push.credential":
                let credential = f.string("credential", .badField, isPushCredential)
                return f.result { .credential(credential!) }
            case "push.unregister":
                let credential = f.string("credential", .badField, isPushCredential)
                return f.result { .unregister(credential: credential!) }
            case "push.send":
                let credential = f.string("credential", .badField, isPushCredential)
                let ciphertext = f.string("ciphertext") { (Base64URL.decode($0)?.count ?? 0) > 0 }
                let collapse = f.optionalString("collapse") { isASCII($0, in: 1...64, where: isBase64URLChar) }
                if let ciphertext, (Base64URL.decode(ciphertext)?.count ?? 0) > RelayLimits.maxPushCiphertextBytes {
                    return refuse(.tooLarge, "ciphertext over \(RelayLimits.maxPushCiphertextBytes) bytes")
                }
                return f.result { .send(credential: credential!, ciphertext: ciphertext!, collapse: collapse) }
            default:
                return refuse(.unknownType, "push type \(type.jsonText)")
            }
        }
    }

    public func encoded() throws -> String {
        let json = jsonValue.jsonText
        _ = try Self.decode(json).get()
        return json
    }

    public var jsonValue: JSONValue {
        switch self {
        case .register(let token, let environment):
            return .object(["type": .string("push.register"), "token": .string(token), "environment": .string(environment.rawValue)])
        case .credential(let credential):
            return .object(["type": .string("push.credential"), "credential": .string(credential)])
        case .send(let credential, let ciphertext, let collapse):
            var members: [String: JSONValue] = [
                "type": .string("push.send"), "credential": .string(credential), "ciphertext": .string(ciphertext),
            ]
            if let collapse { members["collapse"] = .string(collapse) }
            return .object(members)
        case .unregister(let credential):
            return .object(["type": .string("push.unregister"), "credential": .string(credential)])
        }
    }
}

/// `^[A-Za-z0-9_-]{16,256}$`
func isPushCredential(_ text: String) -> Bool {
    isASCII(text, in: 16...256, where: isBase64URLChar)
}

/// `^([0-9a-f]{2}){32,100}$`
private func isAPNsToken(_ text: String) -> Bool {
    text.utf8.count.isMultiple(of: 2)
        && isASCII(text, in: 64...200) { ($0 >= 0x30 && $0 <= 0x39) || ($0 >= 0x61 && $0 <= 0x66) }
}

public enum PushKind: String, Sendable, CaseIterable {
    case needsYou = "needs-you"
    case failed
    case blocked
    case finished
}

/// What a computer seals to a phone. One whose id the phone has seen, or whose
/// ts is two days old or an hour ahead, is shown as a fixed text: iOS lets no
/// app hide it unasked.
public struct PushNotice: Equatable, Sendable {
    /// Every notice is padded with spaces to this before it is sealed.
    public static let bytes = RelayLimits.maxPushNoticeBytes

    public var id: String
    public var ts: Int
    public var kind: PushKind
    public var title: String
    public var body: String
    /// The session to open on tap.
    public var session: String?
    /// The folder it is in, which every route of a session asks for. Left out
    /// when it does not fit: a tap then opens the computer's list.
    public var workspace: String?

    public init(id: String, ts: Int, kind: PushKind, title: String, body: String, session: String?, workspace: String? = nil) {
        self.id = id
        self.ts = ts
        self.kind = kind
        self.title = title
        self.body = body
        self.session = session
        self.workspace = workspace
    }

    public static func decode(_ json: String) -> WireResult<PushNotice> {
        // JSON escapes can take the whole past what seals into a push.
        let size = json.utf8.count
        if size > RelayLimits.maxPushNoticeBytes {
            return refuse(.tooLarge, "\(size) bytes, over \(RelayLimits.maxPushNoticeBytes)")
        }
        return versioned(json).flatMap { fields in
            var f = fields
            let id = f.string("id") { Base64URL.isEncoding($0, ofLength: 16) }
            let ts = f.get("ts", .badField, unixSeconds)
            let kind = f.get("kind") { $0.string.flatMap(PushKind.init(rawValue:)) }
            let title = f.string("title") { !$0.isEmpty && $0.utf8.count <= RelayLimits.maxTitleBytes }
            let body = f.string("body") { !$0.isEmpty && $0.utf8.count <= RelayLimits.maxBodyBytes }
            let session = f.optionalString("session") {
                isASCII($0, in: 1...RelayLimits.maxSessionBytes) { $0 >= 0x21 && $0 <= 0x7e }
            }
            let workspace = f.optionalString("workspace") { isLine($0, maxBytes: RelayLimits.maxWorkspaceBytes) }
            return f.result {
                PushNotice(id: id!, ts: ts!, kind: kind!, title: title!, body: body!, session: session, workspace: workspace)
            }
        }
    }

    /// The plaintext, padded with spaces; JSON allows them.
    public func encoded() throws -> String {
        let json = jsonValue.jsonText
        let padded = json + String(repeating: " ", count: max(0, Self.bytes - json.utf8.count))
        _ = try Self.decode(padded).get()
        return padded
    }

    public var jsonValue: JSONValue {
        var members: [String: JSONValue] = [
            "v": .number(1), "id": .string(id), "ts": .number(Double(ts)), "kind": .string(kind.rawValue),
            "title": .string(title), "body": .string(body),
        ]
        if let session { members["session"] = .string(session) }
        if let workspace { members["workspace"] = .string(workspace) }
        return .object(members)
    }
}
