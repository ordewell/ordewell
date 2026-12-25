// What the open screens hold, for as long as they are open. A locked app takes
// its screens away, and with them what was typed and a start still unanswered;
// kept here, in memory alone, both are there again once it is unlocked.
import Combine
import Foundation

/// What a screen holds that works on by itself, and must stop once the screen
/// is left: whatever else still refers to it may keep it alive.
@MainActor
public protocol KeptScreen: AnyObject {
    func close()
}

@MainActor
public final class ScreenKeeper<Route: Hashable>: ObservableObject {
    private struct Key: Hashable {
        var route: Route
        var type: ObjectIdentifier
    }

    private var held: [Key: AnyObject] = [:]

    public init() {}

    /// The one `Held` of a route on the way to the screen in front; made the first time it is asked for.
    public func held<Held: AnyObject>(for route: Route, _ make: () -> Held) -> Held {
        let key = Key(route: route, type: ObjectIdentifier(Held.self))
        if let held = held[key] as? Held { return held }
        let made = make()
        held[key] = made
        return made
    }

    /// Lets go of every screen that is not on `path` any more.
    public func keep(only path: [Route]) {
        let open = Set(path)
        let left = held.filter { !open.contains($0.key.route) }
        held = held.filter { open.contains($0.key.route) }
        for case let screen as KeptScreen in left.values { screen.close() }
    }
}
