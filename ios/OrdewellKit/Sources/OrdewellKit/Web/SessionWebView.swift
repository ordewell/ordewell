// One session in the shared web view, and the whole of its bridge. The page's
// script may ask a few things (packages/ui/src/phone/bridge.ts): call a route
// of this session, follow its stream or a child plan's, stop following, ask the
// person a question, open a link outside, leave for the list of sessions or a
// new one, say it is ready and which of its
// screens it shows, hand over what is typed and not sent, have the person pick
// photos and PDFs and upload one to this session, and for a session still to be
// started, name another of the computer's projects for it and say it has
// started. Each is checked here as something a stranger sent. A file goes by an
// id: its bytes stay here, and what the person did not pick has none. A file a
// message was sent with goes by its hash: the page is given a picture's pixels,
// small, and the app shows the file itself. Nothing
// tells the page where the computer is or what key reaches it, and there is
// nothing here to ask.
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
    /// Leaves the session for another of the app's own screens of this computer.
    public enum Exit: String, Sendable { case sessions, newSession }
    public var goTo: ((Exit) -> Void)?
    /// Asks the person; nil is no answer.
    public var ask: ((Question) async -> String?)?
    /// A screen inside the session, such as a task or the settings: the app draws its title and the way back out of it.
    public struct Inner: Equatable, Sendable {
        public var title: String
    }

    /// Whether the page has drawn something, false again while iOS makes a new one, and the screen inside the session it shows, if any.
    public var onScreen: ((Bool, Inner?) -> Void)?
    /// Asks the person for photos and PDFs, so many of them, by the system's own pickers; none when they changed their mind.
    /// The place is the page's button, in shares of the view.
    public var pickFiles: ((Int, CGRect) async -> [PickedFile])?
    /// Shows a file a message was sent with, which is still on its way here.
    public var showFile: ((OpenedFile) -> Void)?
    /// The new session is there, with its goal: the page is that session's from now on.
    public var onStarted: ((String) -> Void)?

    static let world = WKContentWorld.world(name: "ordewell")
    static let bridge = "ordewell"

    private var session: SessionRef
    /// Set until the session is known to have started: where it may, and whether a start was sent that may stand.
    private var starting: (projects: [String], begun: Bool)?
    private let channel: ComputerChannel
    private let room: String
    private let drafts: SessionDrafts
    private let memory: SessionMemory
    private let routes = SessionRoutes.bundled
    /// The page's own number for each stream it follows.
    private var streams: [Int: ComputerChannel.StreamToken] = [:]
    /// What it is reading, given up with the page. What it told the computer to do is not.
    private var reads: [UUID: Task<ComputerChannel.Outcome, Never>] = [:]
    /// Picked and not made ready yet, by the id the page knows each by.
    private var picked: [String: PickedFile] = [:]
    private var uploads: [String: Task<ComputerChannel.Outcome, Never>] = [:]
    /// The session's chat, asked for while the page still starts, until the page asks for the same.
    private var ahead: (request: SessionRoutes.Request, outcome: Task<ComputerChannel.Outcome, Never>)?
    /// Its stream, opened beside that, until the page follows it.
    private var early: EarlyStream?
    /// Where the page last said it was, in words of its own that nothing here reads: a page iOS made it give up opens there again.
    private var place: String?
    /// Counts pages, so an event of one never reaches the page that replaced it.
    private var page = 0
    private var ready = false
    private var scale = 1.0
    /// Whether this class asked for the page and it has not begun to load.
    private var awaitsPage = false
    private var watch: AnyCancellable?

    /// `projects` for a session still to be started, in one of them. `drafts` and `memory` outlive the screen, by the computer's `room`.
    public init(page: SessionPage, session: SessionRef, room: String, channel: ComputerChannel, drafts: SessionDrafts, memory: SessionMemory, projects: [String]? = nil) {
        self.session = session
        self.room = room
        self.drafts = drafts
        self.memory = memory
        starting = projects.map { ($0, false) }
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
        edge.edges = .left
        edge.isEnabled = false
        edge.addTarget(self, action: #selector(swiped))
        view.addGestureRecognizer(edge)
        #endif
        watch = channel.$state.map { $0 == .open }.removeDuplicates().dropFirst().sink { [weak self] _ in Task { self?.tellConnection() } }
        Task { await load() }
        askAhead()
    }

    /// A web view takes longer to start than the computer to answer, so what
    /// its page asks first is on its way by then: the stream, then the chat, as
    /// the page itself would, whose words for it are the last page's (`remember`).
    private func askAhead() {
        guard starting == nil, channel.state == .open, let path = try? SessionRoutes.streamPath(session, child: nil),
              let request = firstRequest(memory[memoryPlace]?.ask) ?? firstRequest(nil) else { return }
        early = EarlyStream(channel, path)
        ahead = (request, Task { await read(request) })
    }

    private func firstRequest(_ ask: [String: String]?) -> SessionRoutes.Request? {
        try? routes.request(Self.loadRoute, (ask ?? ["part": "chat"]).merging(["id": session.id]) { $1 }, body: nil, for: session)
    }

    /// Draws everything `scale` times larger, wrapped to the same width: the page's
    /// viewport narrows as it grows, which `pageZoom` does not do on iOS.
    public func setScale(_ scale: Double) {
        guard scale != self.scale else { return }
        self.scale = scale
        send("scale", [scale])
    }

    /// The app's own button: the page shows the session's settings.
    public func showSettings() {
        send("settings", [])
    }

    /// A notice of this session was tapped: the page shows what waits on the
    /// person. One iOS has still to make anew opens there by itself, once it is
    /// not told where the last one was.
    public func showWaiting() {
        place = nil
        send("waiting", [])
    }

    /// The way back out of a screen inside the session: its button, or a swipe from the edge.
    public func goBack() {
        send("back", [])
    }

    /// Lets go of every stream: the screen is gone. What it showed is kept for the next time, in the page's own words.
    public func close() {
        rememberPage()
        endStreams()
        endReads()
        watch = nil
        view.configuration.userContentController.removeAllScriptMessageHandlers()
        view.stopLoading()
    }

    /// The page is asked as it goes, and is gone once it has answered.
    private func rememberPage() {
        guard ready, starting == nil else { return }
        let view = view, memory = memory, place = memoryPlace, asked = memory.emptied
        Task {
            let said = try? await view.callAsyncJavaScript("return ordewellPhone.remember()", arguments: [:], in: nil, contentWorld: Self.world)
            guard let said = said as? [String: Any], let text = said["text"] as? String, let ask = said["ask"] as? [String: String],
                  ask.reduce(0, { $0 + $1.key.utf8.count + $1.value.utf8.count }) <= 1024 else { return }
            memory.keep(.init(text: text, ask: ask), for: place, asked: asked)
        }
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

    private func showing(_ shown: Bool, _ inner: Inner?) {
        #if os(iOS)
        edge.isEnabled = inner != nil
        #endif
        onScreen?(shown, inner)
    }

    #if os(iOS)
    /// The app's own swipe back would leave the session, so it is off while a screen inside it is open, and this stands in.
    private let edge = UIScreenEdgePanGestureRecognizer()

    @objc private func swiped() {
        if edge.state == .recognized { goBack() }
    }
    #endif

    private func loadPage() {
        awaitsPage = true
        view.load(URLRequest(url: SessionPage.address))
    }

    private func endReads() {
        for read in reads.values { read.cancel() }
        reads = [:]
        // The page after this one has the files still, and asks for them again.
        for upload in uploads.values { upload.cancel() }
        uploads = [:]
        picked = [:]
        ahead = nil
    }

    private func endStreams() {
        for token in streams.values { channel.unfollow(token) }
        streams = [:]
        early?.leave()
        early = nil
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
            if ready || page > 0 {
                endStreams()
                endReads()
            }
            page += 1
            ready = true
            var start: [String: Any] = ["sessionId": session.id, "workspace": session.workspace, "connected": channel.state == .open, "scale": scale]
            if let place { start["place"] = place }
            if let typed = drafts[draftPlace] { start["drafts"] = typed }
            if starting == nil, let last = memory[memoryPlace] { start["memory"] = last.text }
            if let starting { start["start"] = ["projects": starting.projects, "begun": starting.begun] as [String: Any] }
            return start
        case "call": return try await call(message)
        case "follow":
            guard let stream = message["stream"] as? Int, streams[stream] == nil, streams.count < 16 else { throw BridgeRefusal.malformed }
            let path = try SessionRoutes.streamPath(session, child: message["child"] as? String)
            let current = page
            let heard: (ComputerChannel.StreamEvent) -> Void = { [weak self] event in
                guard let self, current == page, streams[stream] != nil else { return }
                switch event {
                case .frame(let data): send("frame", [stream, String(decoding: data, as: UTF8.self)])
                case .closed(let code, let reason):
                    streams[stream] = nil
                    send("closed", [stream, code, reason])
                }
            }
            if message["child"] == nil, let early {
                self.early = nil
                streams[stream] = early.token
                early.hand(to: heard)
            } else {
                streams[stream] = channel.follow(path, heard)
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
        case "goTo":
            guard let screen = (message["screen"] as? String).flatMap(Exit.init) else { throw BridgeRefusal.malformed }
            goTo?(screen)
            return nil
        case "screen":
            let title = message["title"] as? String
            guard title != nil || message["title"] == nil, (title?.utf8.count ?? 0) <= 200 else { throw BridgeRefusal.malformed }
            let place = message["place"] as? String
            guard place != nil || message["place"] == nil, (place?.utf8.count ?? 0) <= 2048 else { throw BridgeRefusal.malformed }
            self.place = place
            showing(true, title.map(Inner.init))
            return nil
        case "drafts":
            guard let text = message["text"] as? String, text.utf8.count <= Self.mostDrafted else { throw BridgeRefusal.malformed }
            drafts[draftPlace] = text
            return nil
        case "pickFiles":
            guard let most = message["most"] as? Int, (1...Self.mostFiles).contains(most), let beside = message["beside"] as? [String: Double] else { throw BridgeRefusal.malformed }
            let current = page
            let files = await pickFiles?(most, CGRect(x: beside["x"] ?? 0, y: beside["y"] ?? 0, width: beside["width"] ?? 0, height: beside["height"] ?? 0)) ?? []
            // For a page that has ended since, they are nobody's.
            guard current == page else { return [] }
            // One over tells the page that there were more.
            return files.prefix(most + 1).map(pick)
        case "pasteFile":
            guard let name = message["name"] as? String, name.utf8.count <= 1024, let text = message["data"] as? String, text.utf8.count <= FilePreparation.mostBytes / 3 * 4 + 8,
                  picked.count < Self.mostFiles else { throw BridgeRefusal.malformed }
            return pick(PickedFile(name: name) {
                guard let data = Data(base64Encoded: text) else { throw FileRefusal.damaged(name) }
                return data
            })
        case "takeFile": return try await take(fileId(message))
        case "uploadFile": return try await upload(fileId(message))
        case "stopFile":
            // Let go of at once: a second try may come before this one has ended.
            try uploads.removeValue(forKey: fileId(message))?.cancel()
            return nil
        case "dropFile":
            let id = try fileId(message)
            picked[id] = nil
            drafts.files.drop(id, in: draftPlace)
            return nil
        case "keepFiles":
            guard let ids = message["files"] as? [String] else { throw BridgeRefusal.malformed }
            drafts.files.keep(only: Set(ids), in: draftPlace)
            return nil
        case "lookAtFile": return try await look(fileHash(message))
        case "showFile":
            guard let name = message["name"] as? String, name.utf8.count <= 1024 else { throw BridgeRefusal.malformed }
            let sha256 = try fileHash(message)
            let request = try routes.appRequest(Self.fileRoute, ["id": session.id, "hash": sha256], for: session)
            showFile?(OpenedFile(name: name, sha256: sha256) { [channel] in await channel.call(request.method, request.path) })
            return nil
        case "project":
            // One the computer listed, and none once a start may stand: its session is in the folder it was sent for.
            guard let folder = message["workspace"] as? String, let starting, !starting.begun, starting.projects.contains(folder) else { throw BridgeRefusal.malformed }
            endStreams()
            session.workspace = folder
            return nil
        case "started":
            guard starting != nil, let goal = message["goal"] as? String else { throw BridgeRefusal.malformed }
            // They are the session's now.
            drafts.files.keep(only: [], in: draftPlace)
            starting = nil
            onStarted?(goal)
            return nil
        default: throw BridgeRefusal.malformed
        }
    }

    private func call(_ message: [String: Any]) async throws -> [String: Any] {
        guard let id = message["route"] as? String, let params = message["params"] as? [String: String]? else { throw BridgeRefusal.malformed }
        let request = try routes.request(id, params ?? [:], body: message["body"] as? String, for: session)
        let starts = id == Self.startRoute
        let begunBefore = starting?.begun == true
        if starts {
            guard starting != nil else { throw BridgeRefusal.malformed }
            starting?.begun = true
        }
        let outcome = id == Self.loadRoute || request.method == .get ? await asked(request) : await channel.call(request.method, request.path, body: request.body)
        if starts { starting?.begun = Self.mayStand(outcome, begunBefore) }
        return Self.answered(outcome)
    }

    private static func answered(_ outcome: ComputerChannel.Outcome) -> [String: Any] {
        switch outcome {
        case .answer(let status, let body): return ["status": status, "body": String(decoding: body, as: UTF8.self)]
        case .notMade(let why): return ["lost": "not-made", "error": why]
        case .unanswered(let why): return ["lost": "unanswered", "error": why]
        }
    }

    /// What was asked ahead is this answer when it is the same question, and is asked once.
    private func asked(_ request: SessionRoutes.Request) async -> ComputerChannel.Outcome {
        guard let ahead, ahead.request == request else { return await read(request) }
        self.ahead = nil
        return await ahead.outcome.value
    }

    private func read(_ request: SessionRoutes.Request) async -> ComputerChannel.Outcome {
        let key = UUID(), channel = channel
        let task = Task { await channel.call(request.method, request.path, body: request.body) }
        reads[key] = task
        defer { reads[key] = nil }
        let outcome = await task.value
        // Nothing was changed by it, so asking again is safe, and may do.
        return outcome == .unanswered(ComputerChannel.broke) ? .unanswered("\(ComputerChannel.broke) Trying again can work.") : outcome
    }

    // MARK: - Files

    private static let mostFiles = 10

    private func pick(_ file: PickedFile) -> [String: Any] {
        let id = UUID().uuidString
        picked[id] = file
        return ["id": id, "name": file.name]
    }

    private func fileId(_ message: [String: Any]) throws -> String {
        guard let id = message["file"] as? String, id.utf8.count <= 128 else { throw BridgeRefusal.malformed }
        return id
    }

    /// Reads one, makes it ready and holds it, off the main thread: a large photo takes a moment, and the page goes on meanwhile.
    private func take(_ id: String) async throws -> [String: Any] {
        if let held = drafts.files.file(id, in: draftPlace) { return Self.shown(held) }
        guard let file = picked[id] else { throw BridgeRefusal.malformed }
        let place = draftPlace
        let ready = await Task.detached(priority: .userInitiated) { () -> Result<PreparedFile, FileRefusal> in
            do {
                return .success(try FilePreparation.prepare(try await file.read(), named: file.name))
            } catch {
                return .failure(error as? FileRefusal ?? .damaged(file.name))
            }
        }.value
        // Taken off meanwhile, or its page has ended: nobody waits for it.
        guard picked.removeValue(forKey: id) != nil else { return ["refused": ""] }
        switch ready {
        case .failure(let refusal): return ["refused": refusal.sentence]
        case .success(let ready):
            guard drafts.files.hold(ready, as: id, in: place) else { return ["refused": "\(file.name) does not fit beside the other files that wait to be sent. Send or remove some first."] }
            return Self.shown(ready)
        }
    }

    private static func shown(_ file: PreparedFile) -> [String: Any] {
        var shown: [String: Any] = ["name": file.name, "kind": file.kind.rawValue]
        if let preview = file.preview { shown["preview"] = preview.base64EncodedString() }
        return shown
    }

    private static let fileRoute = "sessions.attachment"

    private func fileHash(_ message: [String: Any]) throws -> String {
        guard let sha256 = message["sha256"] as? String, SentFile.isHash(sha256) else { throw BridgeRefusal.malformed }
        return sha256
    }

    /// A picture as pixels, drawn here from what the computer sent: the page may load no image, and is given no file.
    private func look(_ sha256: String) async throws -> Any? {
        let request = try routes.appRequest(Self.fileRoute, ["id": session.id, "hash": sha256, "preview": "1"], for: session)
        guard case .answer(let status, let body) = await read(request) else { return ["lost": true] }
        guard status == 200, let small = await Task.detached(priority: .userInitiated, operation: { SentFile.small(body) }).value else { return nil }
        return ["pixels": small.pixels.base64EncodedString(), "width": small.width, "height": small.height] as [String: Any]
    }

    /// Uploads one it holds to the session on screen. Asking again is safe: the computer keeps the same bytes once.
    private func upload(_ id: String) async throws -> [String: Any] {
        guard let file = drafts.files.file(id, in: draftPlace), uploads[id] == nil else { throw BridgeRefusal.malformed }
        let to = try routes.request("sessions.uploadAttachment", ["id": session.id], body: nil, for: session)
        let current = page, channel = channel
        var told = 0.0
        let tell = { [weak self] (share: Double) in
            guard let self, current == page, share - told >= 0.02 || share == 1 else { return }
            told = share
            send("uploaded", [id, share])
        }
        let task = Task {
            let body = await Task.detached(priority: .userInitiated) { Self.uploadBody(file) }.value
            if Task.isCancelled { return ComputerChannel.Outcome.notMade("") }
            return await channel.call(to.method, to.path, body: body, sent: tell)
        }
        uploads[id] = task
        let outcome = await task.value
        if uploads[id] == task { uploads[id] = nil }
        return Self.answered(outcome)
    }

    private nonisolated static func uploadBody(_ file: PreparedFile) -> Data {
        struct Words: Encodable { var name: String, mime: String }
        let words = (try? JSONEncoder().encode(Words(name: file.name, mime: file.mime))) ?? Data("{}".utf8)
        return words.dropLast() + Data(#","data":""#.utf8) + file.bytes.base64EncodedData() + Data(#""}"#.utf8)
    }

    /// Far more than anyone types, and still nothing to the phone.
    private static let mostDrafted = 1 << 20
    private var draftPlace: SessionDrafts.Place { .init(room: room, session: starting == nil ? session.id : nil) }

    private var memoryPlace: SessionMemory.Place { .init(room: room, session: session.id) }

    private static let startRoute = "plans.converseStart"
    /// A POST, since it opens the session, and still a read: nothing is lost with its answer.
    private static let loadRoute = "sessions.load"

    /// Whether a start came to a session as far as this phone knows: only a refusal says it did not, and 409 may be that it is there.
    /// What was turned away before the computer looked for the session says nothing of an `earlier` start that got no answer.
    private static func mayStand(_ outcome: ComputerChannel.Outcome, _ earlier: Bool) -> Bool {
        switch outcome {
        case .answer(403, _), .answer(413, _), .answer(429, _): return earlier
        case .answer(let status, _): return !(400..<500).contains(status) || status == 409
        case .notMade: return earlier
        case .unanswered: return true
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
        showing(false, nil)
        page += 1
        endStreams()
        endReads()
        loadPage()
    }
}

/// A session's stream that is open before its page is there to hear it: what it says meanwhile waits here, in order.
@MainActor
private final class EarlyStream {
    /// As much as a computer holds for a phone that reads slowly; past it the stream is over, and the page opens another.
    private static let most = 1 << 20

    private(set) var token: ComputerChannel.StreamToken!
    private let channel: ComputerChannel
    private var said: [ComputerChannel.StreamEvent] = []
    private var size = 0
    private var listener: ((ComputerChannel.StreamEvent) -> Void)?

    init(_ channel: ComputerChannel, _ path: String) {
        self.channel = channel
        // Held by the channel for as long as the stream is: nobody else does once it is handed on.
        token = channel.follow(path) { self.hear($0) }
    }

    func hand(to listener: @escaping (ComputerChannel.StreamEvent) -> Void) {
        for event in said { listener(event) }
        said = []
        self.listener = listener
    }

    func leave() {
        channel.unfollow(token)
    }

    private func hear(_ event: ComputerChannel.StreamEvent) {
        if let listener { return listener(event) }
        if case .frame(let data) = event {
            guard size <= Self.most else { return }
            size += data.count
            if size > Self.most {
                channel.unfollow(token)
                said.append(.closed(code: 1006, reason: "behind"))
                return
            }
        }
        said.append(event)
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
