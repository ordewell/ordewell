import OrdewellKit
import SwiftUI
import WebKit

/// One session, in the shared view that ships inside the app: one the computer has, or one still to be started there.
struct SessionScreen: View {
    let computer: PairedComputer
    private let session: SessionRef
    private let route: Route
    @Binding var path: [Route]
    @EnvironmentObject private var links: ComputerLinks
    @EnvironmentObject private var system: SystemPush
    @Environment(\.openURL) private var openURL
    @ObservedObject private var channel: ComputerChannel
    @StateObject private var page: PageHolder
    /// When the connection was last there, while this screen was.
    @State private var seen: Date?

    init(computer: PairedComputer, session: SessionRef, title: String, projects: [String]? = nil, channel: ComputerChannel, route: Route, kept: ScreenKeeper<Route>, drafts: SessionDrafts, memory: SessionMemory, path: Binding<[Route]>) {
        self.computer = computer
        self.session = session
        self.route = route
        _path = path
        _channel = ObservedObject(wrappedValue: channel)
        _page = StateObject(wrappedValue: kept.held(for: route) { PageHolder(session: session, room: computer.room, title: title, projects: projects, channel: channel, drafts: drafts, memory: memory) })
    }

    var body: some View {
        let connection = Connection(link: links.state(of: computer), channel: channel.state)
        Group {
            if connection.isFinal {
                ConnectionView(connection: connection, computer: computer, path: $path)
            } else if let web = page.web {
                VStack(spacing: 0) {
                    ConnectionBanner(connection: connection, seen: seen)
                    // The page is clear until it has something to show, so there is one wait and no flash.
                    SessionPageView(web: web).opacity(page.isShown ? 1 : 0).overlay { if !page.isShown { ProgressView() } }
                }
                .onGround()
            } else {
                Notice("The session screen is missing", symbol: "exclamationmark.triangle", text: "This build was made without it: see ios/README.md.")
            }
        }
        .barTitle(page.inner?.title ?? page.title, on: computer, connecting: connection == .connecting ? connecting(seen: seen) : nil)
        .onChange(of: connection.isOpen) { was, _ in if was { seen = Date() } }
        // One way back at a time: from a task or the settings to the session, and from there to the list.
        .navigationBarBackButtonHidden(page.inner != nil && !connection.isFinal)
        .toolbar {
            if page.inner != nil, !connection.isFinal {
                ToolbarItem(placement: .topBarLeading) {
                    Button { page.web?.goBack() } label: { Label("Back", systemImage: "chevron.backward") }
                }
            }
            if page.web != nil, page.inner == nil, !page.isStarting, !connection.isFinal {
                ToolbarItem(placement: .primaryAction) {
                    Button { page.web?.showSettings() } label: { Label("Session settings", systemImage: "slider.horizontal.3") }
                        .disabled(!page.isShown)
                }
            }
        }
        .sheet(item: $page.file) { FileViewer(file: $0) }
        // What is over the screen would stay over the lock.
        .onDisappear {
            page.picker.close()
            page.file = nil
        }
        // The action alone: this view holds the page, and the page would hold it, long after both have left the screen.
        .onAppear {
            page.web?.openLink = { [openURL] in openURL($0) }
            page.web?.goTo = { [path = $path, room = computer.room, route] screen in
                let new = Route.newSession(room: room)
                guard screen == .newSession else { return path.wrappedValue = [.computer(room: room)] }
                guard route == new else { return path.wrappedValue = [.computer(room: room), new] }
                // This session was begun on that very screen: it has to go before there can be another.
                path.wrappedValue = [.computer(room: room)]
                Task {
                    try? await Task.sleep(for: .milliseconds(600))
                    if path.wrappedValue == [.computer(room: room)] { path.wrappedValue.append(new) }
                }
            }
        }
        // A notice about this session was tapped, whether it was open or is only now.
        .onChange(of: system.waiting, initial: true) { _, target in
            guard let target, system.isOpen(target, on: route) else { return }
            system.waiting = nil
            page.web?.showWaiting()
        }
        .onChange(of: page.isStarting, initial: true) { _, isStarting in
            if case .newSession(let room) = route, !isStarting { system.begun[room] = session.id }
        }
        .alert(page.question?.message ?? "", isPresented: $page.asks, presenting: page.question) { question in
            ForEach(question.choices, id: \.id) { choice in Button(choice.label) { page.answer(choice.id) } }
            if !question.choices.contains(where: { $0.id == "cancel" }) { Button("Cancel", role: .cancel) { page.answer(nil) } }
        } message: { question in
            if let detail = question.detail { Text(detail) }
        }
    }
}

/// Keeps the session's page for as long as its screen is open, a locked app's included, and the question it waits on.
@MainActor
private final class PageHolder: ObservableObject, KeptScreen {
    let web: SessionWebView?
    @Published var question: SessionWebView.Question?
    @Published var asks = false
    /// The page has drawn something to look at.
    @Published var isShown = false
    /// The screen inside the session, while one is open.
    @Published var inner: SessionWebView.Inner?
    /// The session's goal, once it has one.
    @Published var title: String
    @Published var isStarting: Bool
    /// The photo or PDF of a message the person looks at.
    @Published var file: OpenedFile?
    private var answered: CheckedContinuation<String?, Never>?
    let picker = FilePicker()

    init(session: SessionRef, room: String, title: String, projects: [String]?, channel: ComputerChannel, drafts: SessionDrafts, memory: SessionMemory) {
        self.title = title
        isStarting = projects != nil
        web = SessionPage().map { SessionWebView(page: $0, session: session, room: room, channel: channel, drafts: drafts, memory: memory, projects: projects) }
        web?.onScreen = { [weak self] shown, inner in
            self?.isShown = shown
            self?.inner = inner
        }
        web?.onStarted = { [weak self] goal in
            self?.title = goal
            self?.isStarting = false
        }
        web?.ask = { [weak self] in await self?.ask($0) }
        web?.showFile = { [weak self] in self?.file = $0 }
        web?.pickFiles = { [weak self] most, place in
            guard let self, let view = web?.view else { return [] }
            return await picker.pick(most, over: view, at: place)
        }
    }

    deinit {
        let web = web, answered = answered
        Task { @MainActor in web?.close() }
        answered?.resume(returning: nil)
    }

    func close() {
        picker.close()
        file = nil
        web?.close()
        answer(nil)
    }

    func answer(_ id: String?) {
        answered?.resume(returning: id)
        answered = nil
        asks = false
    }

    private func ask(_ question: SessionWebView.Question) async -> String? {
        // One at a time: a second question answers nothing, which every caller reads as no.
        guard answered == nil else { return nil }
        self.question = question
        asks = true
        return await withCheckedContinuation { answered = $0 }
    }
}

/// The web view at the phone's text size, above the keyboard.
private struct SessionPageView: UIViewRepresentable {
    let web: SessionWebView
    /// How much larger than the standard size the person reads body text.
    @ScaledMetric(relativeTo: .body) private var textScale = 1.0

    /// ui's sizes are a desktop's: at this scale its 13 px body is the 17 pt of the app around it, and phone.css's 34 px a 44 pt target.
    private static let base = 17.0 / 13.0
    /// Past this the screen is too narrow in the page's own pixels to lay a plan out.
    private static let largest = 1.9

    func makeUIView(context: Context) -> Holder { Holder(web.view) }

    func updateUIView(_ view: Holder, context: Context) {
        web.setScale(Self.base * min(max(textScale, 0.85), Self.largest))
    }

    /// Gives the page a size only once there is one to give. A screen that comes
    /// back after a lock starts out empty, and a page laid out in no width at all
    /// has lost its place in the conversation by the time it has one again.
    final class Holder: UIView {
        private let page: UIView

        init(_ page: UIView) {
            self.page = page
            super.init(frame: .zero)
            page.autoresizingMask = []
            addSubview(page)
        }

        @available(*, unavailable) required init?(coder: NSCoder) { nil }

        override func layoutSubviews() {
            super.layoutSubviews()
            if bounds.width > 0, bounds.height > 0 { page.frame = bounds }
        }
    }
}
