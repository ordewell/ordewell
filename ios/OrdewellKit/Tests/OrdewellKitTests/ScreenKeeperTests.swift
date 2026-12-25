@testable import OrdewellKit
import Testing

@MainActor
struct ScreenKeeperTests {
    final class Draft { var text = "" }
    final class Other {}

    @Test func aScreenTakenAwayFindsWhatItHeld() {
        let keeper = ScreenKeeper<String>()
        keeper.held(for: "session") { Draft() }.text = "Half a thought"
        keeper.keep(only: ["computer", "session"])
        #expect(keeper.held(for: "session") { Draft() }.text == "Half a thought")
        // Another screen, or another thing of the same one, is its own.
        #expect(keeper.held(for: "other") { Draft() }.text == "")
        _ = keeper.held(for: "session") { Other() }
        #expect(keeper.held(for: "session") { Draft() }.text == "Half a thought")
    }

    @Test func aScreenThatWasLeftIsLetGo() {
        let keeper = ScreenKeeper<String>()
        weak var draft: Draft?
        draft = keeper.held(for: "session") { Draft() }
        #expect(draft != nil)
        keeper.keep(only: ["computer"])
        #expect(draft == nil)
    }

    final class Page: KeptScreen {
        var closed = 0
        func close() { closed += 1 }
    }

    @Test func aScreenThatWasLeftEndsItsWorkWhoeverStillHoldsIt() {
        let keeper = ScreenKeeper<String>()
        let page = keeper.held(for: "session") { Page() }
        keeper.keep(only: ["computer", "session"])
        #expect(page.closed == 0)
        keeper.keep(only: ["computer"])
        keeper.keep(only: [])
        #expect(page.closed == 1)
    }
}
