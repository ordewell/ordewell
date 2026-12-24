import OrdewellKit
import SwiftUI

/// The demo's computer and its sessions, from the bundled recording.
struct DemoSessionsView: View {
    @Binding var path: [Route]
    private let recording = try? DemoRecording.bundled()

    var body: some View {
        Group {
            if let recording {
                List {
                    Section {
                        ForEach(recording.sessions) { session in
                            NavigationLink(value: Route.demoSession(session.id)) {
                                VStack(alignment: .leading, spacing: 2) {
                                    Text(session.title)
                                    Text(session.workspace).font(.subheadline).foregroundStyle(.secondary)
                                }
                                .padding(.vertical, 2)
                            }
                        }
                    } footer: {
                        Text("Two recorded samples. Nothing here runs, and no computer is needed.")
                    }
                }
            } else {
                Notice("The demo did not load", symbol: "exclamationmark.triangle", text: "Install the app again to get it back.")
            }
        }
        .navigationTitle("Demo")
        .navigationBarTitleDisplayMode(.inline)
    }
}

/// A placeholder session screen: the goal, the tasks and the conversation,
/// replayed from the recording. The shared web views replace it later.
struct DemoSessionView: View {
    let sessionID: String
    @State private var started = Date()
    private let session: DemoRecording.Session?

    init(sessionID: String) {
        self.sessionID = sessionID
        session = (try? DemoRecording.bundled())?.sessions.first { $0.id == sessionID }
    }

    var body: some View {
        if let session {
            TimelineView(.periodic(from: started, by: 0.5)) { context in
                let player = DemoPlayer(session: session)
                let elapsed = context.date.timeIntervalSince(started)
                content(session: session, player: player, elapsed: elapsed)
            }
            .navigationTitle(session.title)
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .primaryAction) {
                    Button("Replay") { started = Date() }
                }
            }
        } else {
            Notice("No such session", symbol: "questionmark", text: "Go back and choose another.")
        }
    }

    private func content(session: DemoRecording.Session, player: DemoPlayer, elapsed: Double) -> some View {
        List {
            Section("Tasks") {
                ForEach(player.tasks(at: elapsed)) { task in
                    HStack(alignment: .firstTextBaseline, spacing: 12) {
                        Image(systemName: Self.symbol(task.status))
                            .foregroundStyle(Self.color(task.status))
                        VStack(alignment: .leading, spacing: 2) {
                            Text(task.title)
                            Text(task.runner).font(.subheadline).foregroundStyle(.secondary)
                        }
                    }
                    .accessibilityElement(children: .combine)
                    .accessibilityValue(task.status.rawValue)
                }
            }
            Section("Conversation") {
                ForEach(player.visibleEvents(at: elapsed)) { event in
                    EventRow(event: event)
                }
                if !player.isFinished(at: elapsed) {
                    ProgressView().frame(maxWidth: .infinity)
                }
            }
        }
        .animation(.default, value: player.visibleEvents(at: elapsed).count)
    }

    static func symbol(_ status: DemoRecording.TaskStatus) -> String {
        switch status {
        case .todo: return "circle"
        case .running: return "circle.dotted.circle"
        case .awaiting: return "questionmark.circle.fill"
        case .done: return "checkmark.circle.fill"
        case .failed: return "xmark.circle.fill"
        }
    }

    static func color(_ status: DemoRecording.TaskStatus) -> Color {
        switch status {
        case .todo: return .secondary
        case .running: return .blue
        case .awaiting: return .attention
        case .done: return .green
        case .failed: return .red
        }
    }
}

private struct EventRow: View {
    let event: DemoRecording.Event

    var body: some View {
        VStack(alignment: .leading, spacing: 4) {
            Text(label).font(.subheadline.weight(.semibold)).foregroundStyle(tint)
            Text(event.text)
        }
        .padding(.vertical, 2)
    }

    private var label: String {
        switch event.kind {
        case .user: return "You"
        case .planner: return "Planner"
        case .task: return event.task.map { "Task \($0)" } ?? "Task"
        case .needsYou: return "Needs you"
        }
    }

    private var tint: Color {
        switch event.kind {
        case .user: return .primary
        case .planner: return .accentColor
        case .task: return .secondary
        case .needsYou: return .attention
        }
    }
}
