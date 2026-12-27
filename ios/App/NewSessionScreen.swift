import OrdewellKit
import SwiftUI

/// Starts a session: the folders come from the computer, and the page asks for the rest.
struct NewSessionScreen: View {
    let computer: PairedComputer
    @Binding var path: [Route]
    @EnvironmentObject private var links: ComputerLinks
    @ObservedObject private var channel: ComputerChannel
    @StateObject private var new: NewSession
    private let kept: ScreenKeeper<Route>
    private let drafts: SessionDrafts
    private let memory: SessionMemory

    init(computer: PairedComputer, channel: ComputerChannel, kept: ScreenKeeper<Route>, drafts: SessionDrafts, memory: SessionMemory, path: Binding<[Route]>) {
        self.computer = computer
        _path = path
        _channel = ObservedObject(wrappedValue: channel)
        self.kept = kept
        self.drafts = drafts
        self.memory = memory
        // Its id outlives a lock: a start under way when the app locked is still this one's.
        _new = StateObject(wrappedValue: kept.held(for: .newSession(room: computer.room)) { NewSession(channel: channel) })
    }

    var body: some View {
        if case .ready(let projects) = new.state, let first = projects.first {
            // Kept through anything the connection does from here on, as an open session is.
            SessionScreen(
                computer: computer, session: SessionRef(id: new.id, workspace: first), title: String(localized: "New session"), projects: projects, channel: channel,
                route: .newSession(room: computer.room), kept: kept, drafts: drafts, memory: memory, path: $path
            )
        } else {
            before.barTitle(String(localized: "New session"), on: computer)
        }
    }

    @ViewBuilder private var before: some View {
        let connection = Connection(link: links.state(of: computer), channel: channel.state)
        if !connection.isOpen {
            ConnectionView(connection: connection, computer: computer, path: $path)
        } else {
            switch new.state {
            case .reading: Waiting(String(localized: "Reading projects"))
            case .refused(let why):
                Notice(String(localized: "Projects could not be read"), symbol: "exclamationmark.triangle", text: why) {
                    Button("Try again") { Task { await new.read() } }.otherAction()
                }
            case .ready:
                Notice(String(localized: "No project yet"), symbol: "folder", text: String(localized: "Start the first session on \(computer.name). After that, you can start more from here."))
            }
        }
    }
}
