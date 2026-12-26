// Whether this build can be notified, and through which of Apple's two
// services, which its device token belongs to. The profile it was signed with
// says so, and is in the app unless the App Store took it out.
import Foundation

extension PushEnvironment {
    /// The one name the relay sends to (ADR-0088, "What Apple gets").
    static let topic = "ai.ordewell.app"

    /// Nil for a build that cannot be notified. `asks` is ios/project.yml's `ORDEWELL_PUSH`.
    public static func ofBuild(asks: Bool, bundle: String?, profile: Data?, simulator: Bool) -> PushEnvironment? {
        guard asks, bundle == topic else { return nil }
        if simulator { return .sandbox }
        guard let profile else { return .production }
        switch entitlement(in: profile) {
        case "development": return .sandbox
        case "production": return .production
        default: return nil
        }
    }

    private static func entitlement(in profile: Data) -> String? {
        guard let start = profile.range(of: Data("<?xml".utf8)), let end = profile.range(of: Data("</plist>".utf8), in: start.lowerBound..<profile.endIndex),
              let plist = try? PropertyListSerialization.propertyList(from: profile[start.lowerBound..<end.upperBound], format: nil) as? [String: Any] else { return nil }
        return (plist["Entitlements"] as? [String: Any])?["aps-environment"] as? String
    }
}
