import OrdewellKit
import SwiftUI
import WebKit

/// One session, in the shared view that ships inside the app: one the computer has, or one still to be started there.
struct SessionScreen: View {
    let computer: PairedComputer
    @Binding var path: [Route]
    @EnvironmentObject private var links: ComputerLinks
    @Environment(\.openURL) private var openURL
    @ObservedObject private var channel: ComputerChannel
    @StateObject private var page: PageHolder

    init(computer: PairedComputer, session: SessionRef, title: String, projects: [String]? = nil, channel: ComputerChannel, path: Binding<[Route]>) {
        self.computer = computer
        _path = path
        _channel = ObservedObject(wrappedValue: channel)
        _page = StateObject(wrappedValue: PageHolder(session: session, title: title, projects: projects, channel: channel))
    }

    /// The page's own background (`--ow-bg` in the shared theme), so it does not end in a strip of another black.
    private static let paper = Color(UIColor { traits in
        traits.userInterfaceStyle == .dark ? UIColor(red: 28 / 255, green: 31 / 255, blue: 35 / 255, alpha: 1) : .white
    })

    var body: some View {
        let connection = Connection(link: links.state(of: computer), channel: channel.state)
        Group {
            if connection.isFinal {
                ConnectionView(connection: connection, computer: computer, path: $path)
            } else if let web = page.web {
                VStack(spacing: 0) {
                    ConnectionBanner(connection: connection)
                    SessionPageView(web: web).overlay { if !page.isReady { ProgressView() } }
                }
                .background(Self.paper.ignoresSafeArea())
            } else {
                ContentUnavailableView(
                    "The session screen is missing", systemImage: "exclamationmark.triangle",
                    description: Text("This build was made without it: see ios/README.md.")
                )
            }
        }
        .navigationTitle(page.title)
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
            if page.web != nil, !page.isStarting, !connection.isFinal {
                ToolbarItem(placement: .primaryAction) {
                    Button { page.web?.showSettings() } label: { Label("Session settings", systemImage: "slider.horizontal.3") }
                        .disabled(!page.isReady)
                }
            }
        }
        .onAppear { page.web?.openLink = { openURL($0) } }
        .alert(page.question?.message ?? "", isPresented: $page.asks, presenting: page.question) { question in
            ForEach(question.choices, id: \.id) { choice in Button(choice.label) { page.answer(choice.id) } }
            if !question.choices.contains(where: { $0.id == "cancel" }) { Button("Cancel", role: .cancel) { page.answer(nil) } }
        } message: { question in
            if let detail = question.detail { Text(detail) }
        }
    }
}

/// Keeps the session's page for as long as its screen, and the question it waits on.
@MainActor
private final class PageHolder: ObservableObject {
    let web: SessionWebView?
    @Published var question: SessionWebView.Question?
    @Published var asks = false
    @Published var isReady = false
    /// The session's goal, once it has one.
    @Published var title: String
    @Published var isStarting: Bool
    private var answered: CheckedContinuation<String?, Never>?

    init(session: SessionRef, title: String, projects: [String]?, channel: ComputerChannel) {
        self.title = title
        isStarting = projects != nil
        web = SessionPage().map { SessionWebView(page: $0, session: session, channel: channel, projects: projects) }
        web?.onReady = { [weak self] in self?.isReady = $0 }
        web?.onStarted = { [weak self] goal in
            self?.title = goal
            self?.isStarting = false
        }
        web?.ask = { [weak self] in await self?.ask($0) }
    }

    deinit {
        let web = web, answered = answered
        Task { @MainActor in web?.close() }
        answered?.resume(returning: nil)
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

    /// ui's sizes are a desktop's: at this scale its 13 px body is a phone's, and phone.css's 36 px a 44 pt target.
    private static let base = 1.23
    /// Past this the screen is too narrow in the page's own pixels to lay a plan out.
    private static let largest = 2.0

    func makeUIView(context: Context) -> WKWebView { web.view }

    func updateUIView(_ view: WKWebView, context: Context) {
        web.setScale(Self.base * min(max(textScale, 0.85), Self.largest))
    }
}
