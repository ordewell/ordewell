import Testing
@testable import OrdewellKit

@MainActor
@Suite("what a session looked like, in memory alone")
struct SessionMemoryTests {
    private let memory = SessionMemory()
    private func place(_ session: String, _ room: String = "home") -> SessionMemory.Place { .init(room: room, session: session) }
    private func keep(_ size: Int, _ session: String, _ room: String = "home") {
        memory.keep(.init(text: String(repeating: "x", count: size), ask: [:]), for: place(session, room), asked: memory.emptied)
    }

    @Test func itGoesWithTheLockAndWithItsComputer() {
        keep(1, "s1")
        keep(1, "s2", "work")
        memory.keep(only: ["work"])
        #expect(memory[place("s1")] == nil)
        #expect(memory[place("s2", "work")] != nil)
        memory.empty()
        #expect(memory[place("s2", "work")] == nil)
    }

    /// A page that goes only after the lock, or after its computer was forgotten, asks with the newest count.
    @Test func itTakesNothingWhileLockedNorOfAForgottenComputer() {
        memory.lock()
        keep(1, "s1")
        #expect(memory[place("s1")] == nil)
        memory.unlock()
        memory.keep(only: ["work"])
        keep(1, "s1")
        keep(1, "s2", "work")
        #expect(memory[place("s1")] == nil)
        #expect(memory[place("s2", "work")] != nil)
    }

    @Test func itHoldsNoMoreThanItsShareAndLetsTheOldestGo() {
        keep(SessionMemory.mostOfOne + 1, "large")
        #expect(memory[place("large")] == nil)
        for session in ["s1", "s2", "s3"] { keep(SessionMemory.mostOfOne, session) }
        // Left again, so it is no longer the oldest.
        keep(SessionMemory.mostOfOne, "s1")
        keep(1, "s4")
        #expect(["s1", "s2", "s3", "s4"].map { memory[place($0)] != nil } == [true, false, true, true])
    }

    @Test func aPageTooLargeToKeepLeavesNoOlderOneOfItsSession() {
        keep(1, "s1")
        keep(SessionMemory.mostOfOne + 1, "s1")
        #expect(memory[place("s1")] == nil)
    }
}
