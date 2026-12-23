import OrdewellKit
import SwiftUI

/// Starts a session: the folders come from the computer, and the page asks for the rest.
struct NewSessionScreen: View {
    let computer: PairedComputer
    @Binding var path: [Route]
    @EnvironmentObject private var links: ComputerLinks
    @ObservedObject private var channel: ComputerChannel
    @StateObject private var new: NewSession

    init(computer: PairedComputer, channel: ComputerChannel, path: Binding<[Route]>) {
        self.computer = computer
        _path = path
        _channel = ObservedObject(wrappedValue: channel)
        _new = StateObject(wrappedValue: NewSession(channel: channel))
    }

    var body: some View {
        if case .ready(let projects) = new.state, let first = projects.first {
            // Kept through anything the connection does from here on, as an open session is.
            SessionScreen(
                computer: computer, session: SessionRef(id: new.id, workspace: first), title: "New session", projects: projects, channel: channel, path: $path
            )
        } else {
            before.navigationTitle("New session").navigationBarTitleDisplayMode(.inline)
        }
    }

    @ViewBuilder private var before: some View {
        let connection = Connection(link: links.state(of: computer), channel: channel.state)
        if !connection.isOpen {
            ConnectionView(connection: connection, computer: computer, path: $path)
        } else {
            switch new.state {
            case .reading: ProgressView("Reading projects")
            case .refused(let why):
                ContentUnavailableView {
                    Label("Projects could not be read", systemImage: "exclamationmark.triangle")
                } description: {
                    Text(why)
                } actions: {
                    Button("Try again") { Task { await new.read() } }.buttonStyle(.bordered)
                }
            case .ready:
                ContentUnavailableView(
                    "No project yet", systemImage: "folder",
                    description: Text("A phone starts sessions in the folders Ordewell already has one in. Start the first on \(computer.name).")
                )
            }
        }
    }
}
