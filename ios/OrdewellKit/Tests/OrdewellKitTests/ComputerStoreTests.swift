import Foundation
import Testing
@testable import OrdewellKit

@MainActor
@Suite("the computers list")
struct ComputerStoreTests {
    private func file() -> URL {
        scratchFile("computers-\(UUID().uuidString).json")
    }

    private func computer(_ room: String, _ name: String) -> PairedComputer {
        PairedComputer(
            room: room, noise: "iDGGuAC0HVzwQpaV2ps8xPMo680YSm5IL6V4wQPwbHc", relay: PairingInvite.officialRelay, name: name,
            pairedAt: Date(timeIntervalSince1970: 1_797_500_000)
        )
    }

    private func setMode(_ mode: Int, of url: URL) throws {
        try FileManager.default.setAttributes([.posixPermissions: mode], ofItemAtPath: url.path)
    }

    @Test func itStartsEmptyAndKeepsWhatIsAddedAcrossLaunches() throws {
        let url = file()
        defer { try? FileManager.default.removeItem(at: url) }
        let store = ComputerStore(file: url)
        #expect(store.computers.isEmpty)
        try store.add(computer("ebVWLo_mVPlAeLES6KmLp5AfhTrmlb7X4OORC60ElmQ", "Studio"))
        #expect(ComputerStore(file: url).computers.map(\.name) == ["Studio"])
    }

    @Test func pairingAgainReplacesTheComputerAndRemoveForgetsIt() throws {
        let url = file()
        defer { try? FileManager.default.removeItem(at: url) }
        let store = ComputerStore(file: url)
        let room = "ebVWLo_mVPlAeLES6KmLp5AfhTrmlb7X4OORC60ElmQ"
        try store.add(computer(room, "Studio"))
        try store.add(computer(room, "Studio again"))
        #expect(store.computers.map(\.name) == ["Studio again"])
        try store.remove(room: room)
        #expect(ComputerStore(file: url).computers.isEmpty)
    }

    @Test func anUnreadableFileReadsAsNoComputers() throws {
        let url = file()
        defer { try? FileManager.default.removeItem(at: url) }
        try Data("not json".utf8).write(to: url)
        #expect(ComputerStore(file: url).computers.isEmpty)
    }

    /// The file is protected until the phone's first unlock, and iOS may start the app before it.
    @Test func aListThatCouldNotBeReadYetIsNotWrittenOver() throws {
        let url = file()
        defer { try? FileManager.default.removeItem(at: url) }
        try ComputerStore(file: url).add(computer("ebVWLo_mVPlAeLES6KmLp5AfhTrmlb7X4OORC60ElmQ", "Studio"))
        try setMode(0, of: url)
        let store = ComputerStore(file: url)
        try setMode(0o600, of: url)
        try? store.add(computer("laptop", "Laptop"))
        #expect(ComputerStore(file: url).computers.map(\.name) == ["Studio", "Laptop"])
    }

    @Test func nothingIsSavedWhileTheListCannotBeRead() throws {
        let url = file()
        defer { try? FileManager.default.removeItem(at: url) }
        try ComputerStore(file: url).add(computer("studio", "Studio"))
        try setMode(0, of: url)
        let store = ComputerStore(file: url)
        #expect(throws: (any Error).self) { try store.add(computer("laptop", "Laptop")) }
        #expect(throws: (any Error).self) { try store.remove(room: "studio") }
        #expect(throws: (any Error).self) { try store.setRemoved(room: "studio", at: Date()) }
        #expect(store.computers.isEmpty)
        try setMode(0o600, of: url)
        #expect(ComputerStore(file: url).computers.map(\.name) == ["Studio"])
    }
}
