import Foundation
import Testing
@testable import OrdewellKit

@MainActor
@Suite("the computers list")
struct ComputerStoreTests {
    private func file() -> URL {
        FileManager.default.temporaryDirectory.appendingPathComponent("computers-\(UUID().uuidString).json")
    }

    private func computer(_ room: String, _ name: String) -> PairedComputer {
        PairedComputer(
            room: room, noise: "iDGGuAC0HVzwQpaV2ps8xPMo680YSm5IL6V4wQPwbHc", relay: PairingInvite.officialRelay, name: name,
            pairedAt: Date(timeIntervalSince1970: 1_797_500_000)
        )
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
}
