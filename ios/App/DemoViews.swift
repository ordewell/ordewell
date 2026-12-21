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
                        Label(recording.computer.name, systemImage: "laptopcomputer")
                    } footer: {
                        Text("A recorded sample: nothing here runs, and no computer is needed.")
                    }
                    Section("Sessions") {
                        ForEach(recording.sessions) { session in
                            NavigationLink(value: Route.demoSession(session.id)) {
                                VStack(alignment: .leading, spacing: 2) {
                                    Text(session.title).font(.headline)
                                    Text(session.workspace).font(.footnote).foregroundStyle(.secondary)
                                }
                            }
                        }
                    }
                }
            } else {
                ContentUnavailableView("The demo did not load", systemImage: "exclamationmark.triangle")
            }
        }
        .navigationTitle("Demo")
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
            .toolbar {
                ToolbarItem(placement: .primaryAction) {
                    Button("Replay") { started = Date() }
                }
            }
        } else {
            ContentUnavailableView("No such session", systemImage: "questionmark")
        }
    }

    private func content(session: DemoRecording.Session, player: DemoPlayer, elapsed: Double) -> some View {
        List {
            Section("Goal") {
                Text(session.goal)
            }
            Section("Tasks") {
                ForEach(player.tasks(at: elapsed)) { task in
                    HStack {
                        Image(systemName: Self.symbol(task.status))
                            .foregroundStyle(Self.color(task.status))
                        VStack(alignment: .leading) {
                            Text("\(task.order). \(task.title)")
                            Text(task.runner).font(.caption).foregroundStyle(.secondary)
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
        case .awaiting: return .orange
        case .done: return .green
        case .failed: return .red
        }
    }
}

private struct EventRow: View {
    let event: DemoRecording.Event

    var body: some View {
        VStack(alignment: .leading, spacing: 4) {
            Text(label).font(.caption.weight(.semibold)).foregroundStyle(tint)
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
        case .planner: return .purple
        case .task: return .secondary
        case .needsYou: return .orange
        }
    }
}
