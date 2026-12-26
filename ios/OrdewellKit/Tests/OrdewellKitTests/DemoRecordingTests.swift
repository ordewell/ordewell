import Foundation
import Testing
@testable import OrdewellKit

@Suite("the demo's recording")
struct DemoRecordingTests {
    @Test func theBundledRecordingLoads() throws {
        let recording = try DemoRecording.bundled()
        #expect(!recording.computer.isEmpty)
        #expect(recording.sessions.count >= 2)
        #expect(Set(recording.sessions.map(\.id)).count == recording.sessions.count)
    }

    /// It is shown to a person as their own work would be, and must not say that it is anything it is not.
    @Test func itNeverSaysWhatItMustNot() throws {
        let said = try DemoRecording.bundled().content.jsonText.lowercased()
        for word in ["simulated", "sample", "mock", "scripted", "real run", "http:", "https:"] { #expect(!said.contains(word), "\(word)") }
    }

    @Test func aRecordingOfAnotherVersionIsRefused() {
        #expect(throws: DemoRecording.LoadError.unsupportedVersion(1)) { try DemoRecording.decode(Data(#"{"v":1,"computer":{"name":"x"},"sessions":[]}"#.utf8)) }
        #expect(throws: DemoRecording.LoadError.unreadable) { try DemoRecording.decode(Data("[]".utf8)) }
    }
}
