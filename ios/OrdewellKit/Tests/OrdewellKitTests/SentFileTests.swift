import Foundation
import Testing
import UniformTypeIdentifiers
@testable import OrdewellKit

@MainActor
@Suite("a file of a message, opened")
struct SentFileTests {
    private static func answer(_ data: Data) -> ComputerChannel.Outcome { .answer(status: 200, body: Data(#"{"data":"\#(data.base64EncodedString())"}"#.utf8)) }

    /// Opens `outcome` as the file whose hash is `sha256`, and answers what is shown once it is there.
    private func opened(_ outcome: ComputerChannel.Outcome, sha256: String = "") async -> OpenedFile {
        let file = OpenedFile(name: "shot.png", sha256: sha256) { outcome }
        _ = await waitUntil { if case .coming = file.state { false } else { true } }
        return file
    }
    private func sentence(_ file: OpenedFile) -> String? {
        if case .failed(let sentence, let again) = file.state { return "\(sentence)\(again ? " (again)" : "")" }
        return nil
    }

    @Test(arguments: [UTType.png, .jpeg])
    func aPictureIsShownWholeAndCanBeHandedOnAsItWasSent(type: UTType) async throws {
        let data = Pictures.made(type, 1200, 700)
        let file = await opened(Self.answer(data), sha256: SentFile.hash(data))
        guard case .picture(let image) = file.state else { return #expect(Bool(false), "\(String(describing: sentence(file)))") }
        #expect(image.width == 1200 && image.height == 700)
        #expect(file.whole?.data == data && file.whole?.type == type && file.whole?.name == "shot.png")
    }

    @Test func aFileThatIsNotWhatWasSentIsNotShown() async {
        let data = Pictures.made(.png, 20, 20)
        #expect(await sentence(opened(Self.answer(data + Data([0])), sha256: SentFile.hash(data))) == "“shot.png” is damaged and cannot be shown.")
        // Whole, and still no picture and no PDF: the kinds are few, and what else iOS can read is not among them.
        for data in [Data("<html>".utf8), Data("%PDF-1.7".utf8), Pictures.made(.gif, 4, 4), Pictures.heic, Data()] {
            let file = await opened(Self.answer(data), sha256: SentFile.hash(data))
            #expect(sentence(file) == "“shot.png” is damaged and cannot be shown." && file.whole == nil)
        }
    }

    @Test(arguments: [
        (404, #"{"error":"\"shot.png\" is missing or damaged on the computer.","code":"attachment_missing"}"#, "\"shot.png\" is missing or damaged on the computer."),
        (404, #"{"error":"Not found"}"#, "Update Ordewell on the computer to open files here."),
        (404, "404 Not Found", "Update Ordewell on the computer to open files here."),
        (403, #"{"error":"A phone may not do this."}"#, "Update Ordewell on the computer to open files here."),
        (500, "", "The computer could not send this file. (again)"),
    ])
    func whatIsWrongIsSaidInOneSentence(status: Int, body: String, said: String) async {
        #expect(await sentence(opened(.answer(status: status, body: Data(body.utf8)))) == said)
    }

    @Test func aFileTheConnectionLostIsAskedForAgain() async {
        let data = Pictures.pdf
        var outcomes: [ComputerChannel.Outcome] = [.unanswered("gone"), Self.answer(data)]
        let file = OpenedFile(name: "spec.pdf", sha256: SentFile.hash(data)) { outcomes.removeFirst() }
        #expect(await waitUntil { sentence(file) == "There is no connection to the computer. (again)" })
        file.read()
        #expect(await waitUntil { file.whole?.type == .pdf })
    }

    @Test func aFileThatWasClosedOnItsWayIsNotKept() async throws {
        let data = Pictures.pdf
        let file = OpenedFile(name: "spec.pdf", sha256: SentFile.hash(data)) {
            try? await Task.sleep(for: .milliseconds(50))
            return Self.answer(data)
        }
        file.close()
        try await Task.sleep(for: .milliseconds(300))
        #expect(file.whole == nil)
        // Something had only covered it: back on screen, it is asked for again.
        file.show()
        #expect(await waitUntil { file.whole?.type == .pdf })
    }
}
