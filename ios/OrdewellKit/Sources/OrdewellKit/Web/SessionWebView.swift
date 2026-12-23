// One session in the shared web view, and the whole of its bridge. The page's
// script may ask six things (packages/ui/src/phone/bridge.ts): call a route of
// this session, follow its stream or a child plan's, stop following, ask the
// person a question, open a link outside, and say it is ready. Each is
// checked here as something a stranger sent. Nothing tells the page where the
// computer is or what key reaches it, and there is nothing here to ask.
import Combine
import Foundation
import WebKit

@MainActor
public final class SessionWebView: NSObject {
    public struct Choice: Equatable, Sendable {
        public var id: String
        public var label: String
    }

    public struct Question: Equatable, Sendable {
        public var message: String
        public var detail: String?
        public var choices: [Choice]
    }

    public let view: WKWebView
    /// Opens an https address outside the app: the one kind the page may ask for.
    public var openLink: ((URL) -> Void)?
    /// Asks the person; nil is no answer.
    public var ask: ((Question) async -> String?)?
    /// The page is there and draws itself from now on; false while iOS makes a new one.
    public var onReady: ((Bool) -> Void)?

    static let world = WKContentWorld.world(name: "ordewell")
    static let bridge = "ordewell"

    private let session: SessionRef
    private let channel: ComputerChannel
    private let routes = SessionRoutes.bundled
    /// The page's own number for each stream it follows.
    private var streams: [Int: ComputerChannel.StreamToken] = [:]
    /// Counts pages, so an event of one never reaches the page that replaced it.
    private var page = 0
    private var ready = false { didSet { if ready != oldValue { onReady?(ready) } } }
    private var scale = 1.0
    /// Whether this class asked for the page and it has not begun to load.
    private var awaitsPage = false
    private var watch: AnyCancellable?

    public init(page: SessionPage, session: SessionRef, channel: ComputerChannel) {
        self.session = session
        self.channel = channel
        let configuration = WKWebViewConfiguration()
        // Nothing of a session is kept: no cookie, no storage, no cache.
        configuration.websiteDataStore = .nonPersistent()
        configuration.defaultWebpagePreferences.allowsContentJavaScript = false
        configuration.preferences.javaScriptCanOpenWindowsAutomatically = false
        configuration.setURLSchemeHandler(SessionPage.Files(style: page.style), forURLScheme: SessionPage.scheme)
        configuration.userContentController.addUserScript(
            WKUserScript(source: page.script, injectionTime: .atDocumentEnd, forMainFrameOnly: true, in: Self.world)
        )
        view = WKWebView(frame: .zero, configuration: configuration)
        super.init()
        configuration.userContentController.addScriptMessageHandler(WeakHandler(self), contentWorld: Self.world, name: Self.bridge)
        view.navigationDelegate = self
        view.uiDelegate = self
        view.allowsLinkPreview = false
        view.allowsBackForwardNavigationGestures = false
        #if DEBUG
        view.isInspectable = true
        #endif
        #if os(iOS)
        view.isOpaque = false
        view.scrollView.isScrollEnabled = false
        view.scrollView.delegate = self
        view.scrollView.contentInsetAdjustmentBehavior = .never
        #endif
        watch = channel.$state.map { $0 == .open }.removeDuplicates().dropFirst().sink { [weak self] _ in Task { self?.tellConnection() } }
        Task { await load() }
    }

    /// Draws everything `scale` times larger, wrapped to the same width: the page's
    /// viewport narrows as it grows, which `pageZoom` does not do on iOS.
    public func setScale(_ scale: Double) {
        guard scale != self.scale else { return }
        self.scale = scale
        send("scale", [scale])
    }

    /// Lets go of every stream: the screen is gone.
    public func close() {
        endStreams()
        watch = nil
        view.configuration.userContentController.removeAllScriptMessageHandlers()
        view.stopLoading()
    }

    private func load() async {
        // Compiled before the page is asked for, so there is no moment without it.
        // Without it there is no page either.
        guard let rules = try? await WKContentRuleListStore.default()?.compileContentRuleList(
            forIdentifier: "ordewell-session", encodedContentRuleList: SessionPage.contentRules
        ) else { return }
        view.configuration.userContentController.add(rules)
        loadPage()
    }

    private func loadPage() {
        awaitsPage = true
        view.load(URLRequest(url: SessionPage.address))
    }

    private func endStreams() {
        for token in streams.values { channel.unfollow(token) }
        streams = [:]
    }

    // MARK: - To the page

    private func tellConnection() {
        send("status", [channel.state == .open])
    }

    private func send(_ function: String, _ arguments: [Any]) {
        guard ready else { return }
        // As arguments, never as source: what a session says cannot become code.
        view.callAsyncJavaScript(
            "ordewellPhone[name](...values)", arguments: ["name": function, "values": arguments], in: nil, in: Self.world, completionHandler: nil
        )
    }

    // MARK: - From the page

    /// Answers one message with what the page's promise resolves to; a throw rejects it.
    private func answer(_ body: Any) async throws -> Any? {
        guard let message = body as? [String: Any], let type = message["type"] as? String else { throw BridgeRefusal.malformed }
        switch type {
        case "ready":
            // A page that says so again is a new page: the last one's streams are nobody's.
            endStreams()
            page += 1
            ready = true
            return ["sessionId": session.id, "workspace": session.workspace, "connected": channel.state == .open, "scale": scale]
        case "call": return try await call(message)
        case "follow":
            guard let stream = message["stream"] as? Int, streams[stream] == nil, streams.count < 16 else { throw BridgeRefusal.malformed }
            let path = try SessionRoutes.streamPath(session, child: message["child"] as? String)
            let current = page
            streams[stream] = channel.follow(path) { [weak self] event in
                guard let self, current == page, streams[stream] != nil else { return }
                switch event {
                case .frame(let data): send("frame", [stream, String(decoding: data, as: UTF8.self)])
                case .closed(let code, let reason):
                    streams[stream] = nil
                    send("closed", [stream, code, reason])
                }
            }
            return nil
        case "unfollow":
            guard let stream = message["stream"] as? Int else { throw BridgeRefusal.malformed }
            if let token = streams.removeValue(forKey: stream) { channel.unfollow(token) }
            return nil
        case "ask":
            guard let text = message["message"] as? String, let listed = message["choices"] as? [[String: String]], !listed.isEmpty, listed.count <= 8 else {
                throw BridgeRefusal.malformed
            }
            let choices = try listed.map { row -> Choice in
                guard let id = row["id"], let label = row["label"] else { throw BridgeRefusal.malformed }
                return Choice(id: id, label: label)
            }
            return await ask?(Question(message: text, detail: message["detail"] as? String, choices: choices))
        case "openLink":
            guard let text = message["url"] as? String, let url = Self.outsideLink(text) else { throw BridgeRefusal.malformed }
            openLink?(url)
            return nil
        default: throw BridgeRefusal.malformed
        }
    }

    private func call(_ message: [String: Any]) async throws -> [String: Any] {
        guard let id = message["route"] as? String, let params = message["params"] as? [String: String]? else { throw BridgeRefusal.malformed }
        let request = try routes.request(id, params ?? [:], body: message["body"] as? String, for: session)
        switch await channel.call(request.method, request.path, body: request.body) {
        case .answer(let status, let body): return ["status": status, "body": String(decoding: body, as: UTF8.self)]
        case .notMade(let why): return ["lost": "not-made", "error": why]
        case .unanswered(let why): return ["lost": "unanswered", "error": why]
        }
    }

    /// An https page with a host and no name or password in it, which can dress one site up as another.
    static func outsideLink(_ text: String) -> URL? {
        guard text.utf8.count <= 4096, let url = URL(string: text), url.scheme?.lowercased() == "https", let host = url.host(), !host.isEmpty,
              url.user() == nil, url.password() == nil else { return nil }
        return url
    }

    enum BridgeRefusal: Error { case malformed }
}

extension SessionWebView: WKScriptMessageHandlerWithReply {
    public func userContentController(_ controller: WKUserContentController, didReceive message: WKScriptMessage) async -> (Any?, String?) {
        guard message.frameInfo.isMainFrame, message.world == Self.world, message.frameInfo.request.url == SessionPage.address else { return (nil, "refused") }
        do {
            return (try await answer(message.body) ?? NSNull(), nil)
        } catch {
            return (nil, "refused: \(error)")
        }
    }
}

extension SessionWebView: WKNavigationDelegate, WKUIDelegate {
    /// Only the load this class asked for: a tapped link is the script's to hand over, and no other navigation is anyone's.
    public func webView(_ webView: WKWebView, decidePolicyFor action: WKNavigationAction) async -> WKNavigationActionPolicy {
        guard awaitsPage, action.request.url == SessionPage.address, action.targetFrame?.isMainFrame == true else { return .cancel }
        awaitsPage = false
        return .allow
    }

    public func webView(_ webView: WKWebView, decidePolicyFor response: WKNavigationResponse) async -> WKNavigationResponsePolicy {
        response.response.url == SessionPage.address && response.canShowMIMEType ? .allow : .cancel
    }

    public func webView(_ webView: WKWebView, createWebViewWith configuration: WKWebViewConfiguration, for action: WKNavigationAction, windowFeatures: WKWindowFeatures) -> WKWebView? {
        nil
    }

    /// iOS took the page's process while the app was away: a new page reads the session again, and sends nothing.
    public func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
        ready = false
        page += 1
        endStreams()
        loadPage()
    }
}

/// The content controller keeps its handlers alive, and the web view keeps the controller.
@MainActor
private final class WeakHandler: NSObject, WKScriptMessageHandlerWithReply {
    private weak var target: SessionWebView?

    init(_ target: SessionWebView) {
        self.target = target
    }

    func userContentController(_ controller: WKUserContentController, didReceive message: WKScriptMessage) async -> (Any?, String?) {
        guard let target else { return (nil, "gone") }
        return await target.userContentController(controller, didReceive: message)
    }
}

#if os(iOS)
extension SessionWebView: UIScrollViewDelegate {
    /// The page is exactly the view's size, and the view stands above the
    /// keyboard: iOS still slides the page up for a field that takes the
    /// focus, which leaves the screen blank under the keyboard.
    public func scrollViewDidScroll(_ scrollView: UIScrollView) {
        if scrollView.contentOffset != .zero { scrollView.contentOffset = .zero }
    }
}
#endif
