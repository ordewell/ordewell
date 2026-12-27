import OrdewellKit
import SwiftUI

/// The sessions of one paired computer, what waits on the person first.
struct SessionsView: View {
    let computer: PairedComputer
    @Binding var path: [Route]
    @EnvironmentObject private var links: ComputerLinks
    @ObservedObject private var channel: ComputerChannel
    @StateObject private var list: SessionList
    @Environment(\.dynamicTypeSize) private var textSize

    init(computer: PairedComputer, channel: ComputerChannel, path: Binding<[Route]>) {
        self.computer = computer
        _path = path
        _channel = ObservedObject(wrappedValue: channel)
        _list = StateObject(wrappedValue: SessionList(channel: channel))
    }

    var body: some View {
        let connection = Connection(link: links.state(of: computer), channel: channel.state)
        Group {
            if connection.isFinal || (list.sessions.isEmpty && !connection.isOpen) {
                ConnectionView(connection: connection, computer: computer, path: $path)
            } else if list.sessions.isEmpty {
                empty
            } else {
                VStack(spacing: 0) {
                    ConnectionBanner(connection: connection, seen: list.readAt)
                    rows(connection)
                }
                .onGround()
            }
        }
        .barTitle(computer.name, on: computer)
        .toolbar {
            ToolbarItem(placement: .primaryAction) {
                if computer.isDemo {
                    Button { path.append(.demoSettings) } label: { Label("Settings", systemImage: "gearshape") }
                } else {
                    Button { path.append(.computerDetails(room: computer.room)) } label: { Label("About this computer", systemImage: "info.circle") }
                }
            }
        }
        .safeAreaInset(edge: .bottom) {
            // A session starts in a folder that has one already, so with none there is nothing to offer; nor without the connection.
            if !list.sessions.isEmpty, connection.isOpen {
                Button { path.append(.newSession(room: computer.room)) } label: { newLabel }
                    .mainAction()
                    .padding(.bottom, 8)
            }
        }
        .onAppear { list.setShowing(true) }
        .onDisappear { list.setShowing(false) }
    }

    /// At the largest text its words would cover the list; VoiceOver still says them.
    @ViewBuilder private var newLabel: some View {
        let label = Label("New session", systemImage: "square.and.pencil")
        if textSize.isAccessibilitySize { label.labelStyle(.iconOnly) } else { label }
    }

    @ViewBuilder private var empty: some View {
        if let problem = list.problem {
            Notice(String(localized: "No sessions to show"), symbol: "exclamationmark.triangle", text: problem) {
                Button("Try again") { Task { await list.refresh() } }.otherAction()
            }
        } else if list.readAt == nil {
            Waiting(String(localized: "Reading sessions"))
        } else {
            Notice(String(localized: "No sessions yet"), symbol: "text.bubble", text: String(localized: "Start the first one in Ordewell on \(computer.name). After that, you can start more from here."))
        }
    }

    private func rows(_ connection: Connection) -> some View {
        List {
            let waiting = list.sessions.filter(\.status.waitsOnYou)
            if !waiting.isEmpty {
                Section("Needs you") { ForEach(waiting, content: row) }
            }
            Section(waiting.isEmpty ? String(localized: "Sessions") : String(localized: "Other sessions")) {
                ForEach(list.sessions.filter { !$0.status.waitsOnYou }, content: row)
            }
            if let problem = list.problem, connection.isOpen {
                Section { Label(problem, systemImage: "exclamationmark.triangle").font(.subheadline).foregroundStyle(.secondary) }
            }
        }
        .readableColumn()
        .refreshable { await list.refresh() }
    }

    private func row(_ session: SessionSummary) -> some View {
        NavigationLink(value: Route.session(room: computer.room, session.ref, title: session.goal)) {
            VStack(alignment: .leading, spacing: 4) {
                Text(session.goal).lineLimit(textSize.isAccessibilitySize ? nil : 3)
                // Side by side while it fits, one under the other at the largest text sizes.
                ViewThatFits(in: .horizontal) {
                    HStack(spacing: 6) {
                        if session.status.says { StatusText(status: session.status) }
                        Text(session.status.says ? "· \(about(session))" : about(session))
                    }
                    .lineLimit(1)
                    VStack(alignment: .leading, spacing: 2) {
                        if session.status.says { StatusText(status: session.status) }
                        Text(about(session))
                    }
                    .fixedSize(horizontal: false, vertical: true)
                }
                .font(.subheadline)
                .foregroundStyle(.secondary)
            }
            .padding(.vertical, 2)
            .accessibilityElement(children: .combine)
        }
    }

    private func about(_ session: SessionSummary) -> String {
        guard let updated = session.updatedAt else { return session.folder }
        return "\(session.folder) · \(updated.formatted(.relative(presentation: .named)))"
    }
}

/// A session's status as a shape and a word: colour is never the only sign of it.
private struct StatusText: View {
    let status: SessionStatus

    var body: some View {
        HStack(spacing: 4) {
            if let symbol { Image(systemName: symbol).imageScale(.small).accessibilityHidden(true) }
            Text(status.text)
        }
        .foregroundStyle(color)
    }

    /// None at rest: only what is happening, or waits, draws the eye.
    private var symbol: String? {
        switch status {
        case .failed: return "xmark.circle.fill"
        case .needsYou: return "exclamationmark.circle.fill"
        case .running: return "play.circle.fill"
        case .planning: return "ellipsis.circle.fill"
        case .resting: return nil
        }
    }

    private var color: Color {
        switch status {
        case .failed: return .red
        case .needsYou: return .attention
        case .running, .planning: return .blue
        case .resting: return .secondary
        }
    }
}
