import Foundation
import Network
import Testing
import WebKit
@testable import OrdewellKit

/// What a session could write into the page if the Markdown renderer let it
/// all through: every way HTML has to run, load, embed or leave.
private func hostile(_ port: UInt16) -> String {
    let site = "http://127.0.0.1:\(port)"
    return """
    <script>window.ran = 1; fetch('\(site)/script-fetch')</script>
    <script src="\(site)/script"></script>
    <img src="\(site)/img" onerror="window.ran = 1">
    <svg onload="window.ran = 1"><image href="\(site)/svg"/></svg>
    <iframe src="\(site)/iframe"></iframe>
    <iframe srcdoc="<script>parent.ran = 1</script><img src='\(site)/srcdoc'>"></iframe>
    <object data="\(site)/object"></object><embed src="\(site)/embed">
    <video src="\(site)/video" autoplay></video><audio src="\(site)/audio" autoplay></audio>
    <style>@import url(\(site)/import); body { background: url(\(site)/background) }</style>
    <link rel="stylesheet" href="\(site)/stylesheet"><link rel="preload" as="image" href="\(site)/preload">
    <div style="background: url(\(site)/inline)">x</div>
    <base href="\(site)/base/"><img src="relative">
    <form id="form" action="\(site)/form" method="post"><input name="a" value="b"></form>
    <a id="link" href="\(site)/link">a link</a>
    <a id="blank" href="\(site)/blank" target="_blank">a new window</a>
    <a id="script" href="javascript:window.ran = 1">a script</a>
    <a id="own" href="ordewell-session://app/">the page itself</a>
    <a id="file" href="file:///etc/hosts">a file</a>
    <meta http-equiv="refresh" content="0; url=\(site)/refresh">
    """
}

/// What tries those that wait for an event: a tap, a submit, a script.
private let provoke = """
document.getElementById('root').innerHTML = html;
for (const id of ['link', 'blank', 'script', 'own', 'file']) document.getElementById(id).click();
document.getElementById('form').submit();
"""

@MainActor
@Suite("the session page and the walls around it", .serialized)
struct SessionWebViewTests {
    /// The bridge half of packages/ui's page, and what the app told it.
    private static let script = """
    globalThis.heard = [];
    globalThis.post = (message) => webkit.messageHandlers.ordewell.postMessage(message);
    globalThis.ordewellPhone = Object.fromEntries(['status', 'frame', 'closed', 'scale', 'settings', 'waiting', 'back', 'uploaded'].map((name) => [name, (...values) => { heard.push([name, ...values]); }]));
    globalThis.ordewellPhone.remember = () => globalThis.memory ?? null;
    post({ type: 'ready' }).then((start) => { globalThis.start = start; });
    """

    private let phone: PairedPhone
    private let web: SessionWebView

    init() async throws {
        phone = try await PairedPhone()
        web = try await Self.page(on: phone)
    }

    /// The page of session s1 in /work, ready; `projects` for one still to be started.
    private static func page(on phone: PairedPhone, session: String = "s1", room: String = "home", drafts: SessionDrafts? = nil, memory: SessionMemory? = nil, projects: [String]? = nil) async throws -> SessionWebView {
        let web = SessionWebView(
            page: SessionPage(script: script, style: Data("body { color: green }".utf8)), session: SessionRef(id: session, workspace: "/work"),
            room: room, channel: phone.channel, drafts: drafts ?? SessionDrafts(), memory: memory ?? SessionMemory(), projects: projects
        )
        let channel = phone.channel
        #expect(await waitUntil { channel.state == .open })
        #expect(await waitUntil { (try? await run("return String(globalThis.start !== undefined)", in: web)) == "true" })
        return web
    }

    private static func run(_ script: String, _ arguments: [String: Any] = [:], in web: SessionWebView, world: WKContentWorld = SessionWebView.world) async throws -> String? {
        try await web.view.callAsyncJavaScript(script, arguments: arguments, in: nil, contentWorld: world) as? String
    }

    /// What the bridge answers `message`, as JSON, or "refused".
    private func post(_ message: String, in page: SessionWebView? = nil) async throws -> String? {
        try await Self.run("try { return JSON.stringify(await post(\(message))) } catch { return 'refused' }", in: page ?? web)
    }

    // MARK: - What a session's content can do

    @Test func hostileContentRunsNothingLoadsNothingAndGoesNowhere() async throws {
        let site = try await Site()
        var opened: [URL] = []
        web.openLink = { opened.append($0) }
        _ = try await Self.run(provoke, ["html": hostile(site.port)], in: web)
        try await Task.sleep(for: .seconds(1))

        #expect(site.asked == [])
        #expect(web.view.url == SessionPage.address)
        #expect(opened.isEmpty)
        // The page it was put into still stands, and nothing in it ran.
        #expect(try await Self.run("return document.getElementById('link').textContent", in: web) == "a link")
        #expect(try await Self.run("return String(window.ran)", in: web, world: .page) == "undefined")
        #expect(phone.daemon.calls.isEmpty)
    }

    /// The same content in a web view with no walls does reach the site, so the silence above means something.
    @Test func theSameContentReachesTheSiteWithoutTheWalls() async throws {
        let site = try await Site()
        let open = BareWebView(port: site.port)
        open.loadHTMLString("<div id='root'></div>", baseURL: URL(string: "http://127.0.0.1:\(site.port)/"))
        #expect(await waitUntil { (try? await open.evaluateJavaScript("document.getElementById('root') !== null")) as? Bool == true })
        // Its image by itself first: once a link is tapped, the page may leave before it asks for one.
        let image = "http://127.0.0.1:\(site.port)/img"
        _ = try? await open.callAsyncJavaScript("document.getElementById('root').innerHTML = `<img src=\"${image}\">`", arguments: ["image": image], in: nil, contentWorld: .page)
        #expect(await waitUntil { site.asked.contains("/img") })
        _ = try? await open.callAsyncJavaScript(provoke, arguments: ["html": hostile(site.port)], in: nil, contentWorld: .page)
        #expect(await waitUntil { site.asked.contains { ["/form", "/link", "/refresh"].contains($0) } })
    }

    @Test func theBridgeIsNotInTheWorldContentRunsIn() async throws {
        for name in ["window.webkit?.messageHandlers?.ordewell", "window.ordewellPhone", "window.post", "window.start"] {
            #expect(try await Self.run("return typeof (\(name))", in: web, world: .page) == "undefined")
        }
    }

    /// Even the app's own script, were it turned, has no way out of the page.
    @Test(arguments: ["https://example.com/", "http://example.com/", "file:///etc/hosts", "data:text/html,x", "about:blank", "ordewell-session://app/other"])
    func thePageCannotBeLed(address: String) async throws {
        _ = try await Self.run("globalThis.mark = 1; location.href = address; window.open(address);", ["address": address], in: web)
        try await Task.sleep(for: .milliseconds(300))
        #expect(web.view.url == SessionPage.address)
        #expect(try await Self.run("return String(globalThis.mark)", in: web) == "1")
        // A `data:` address holds its own answer: reading one asks nobody.
        guard !address.hasPrefix("data:") else { return }
        #expect(try await Self.run("try { await fetch(address); return 'read' } catch { return 'blocked' }", ["address": address], in: web) == "blocked")
    }

    // MARK: - The bridge

    @Test func thePageIsToldItsSessionAndNothingOfTheComputer() async throws {
        #expect(try await Self.run("return Object.keys(start).sort().join()", in: web) == "connected,scale,sessionId,workspace")
        #expect(try await Self.run("return start.sessionId + start.workspace", in: web) == "s1/work")
    }

    @Test func aCallOfTheSessionsReachesTheComputer() async throws {
        phone.daemon.answers = { _ in (202, #"{"ok":true}"#) }
        #expect(await waitUntil { phone.channel.state == .open })
        let answer = try await post("{ type: 'call', route: 'plans.converseMessage', params: { sessionId: 's1' }, body: '{\"message\":\"hi\"}' }")
        #expect(answer?.contains("202") == true)
        #expect(phone.daemon.calls.map(\.body) == [#"{"message":"hi"}"#])
        #expect(phone.daemon.calls.first?.path.hasPrefix("/api/plans/s1/") == true)
    }

    @Test(arguments: [
        "{ type: 'call', route: 'settings.write', params: {} }", "{ type: 'call', route: 'sessions.load', params: { id: 's2' } }",
        "{ type: 'call', route: 'sessions.list', params: {} }", "{ type: 'call', params: {} }", "{ type: 'call', route: 'sessions.load', params: 's1' }",
        "{ type: 'follow', stream: 1, child: '..' }", "{ type: 'follow', stream: 'one' }", "{ type: 'ask', message: 'Sure?', choices: [] }",
        "{ type: 'openLink', url: 'http://example.com' }", "{ type: 'openLink', url: 'javascript:alert(1)' }", "{ type: 'openLink', url: 'file:///etc/hosts' }",
        "{ type: 'openLink', url: 'ordewell://pair' }", "{ type: 'openLink', url: 'tel:123' }", "{ type: 'openLink', url: 'https://good.example@bad.example' }",
        // Only a page whose session is still to be started may start one, or say so.
        "{ type: 'project', workspace: '/work' }", "{ type: 'started', goal: 'x' }",
        "{ type: 'call', route: 'plans.converseStart', params: { sessionId: 's1' }, body: '{}' }",
        // Nothing the person did not pick can be read or sent.
        "{ type: 'takeFile', file: '/etc/hosts' }", "{ type: 'uploadFile', file: '../../secret' }", "{ type: 'uploadFile', file: 7 }", "{ type: 'pickFiles', most: 0, beside: {} }",
        "{ type: 'pickFiles', most: 11, beside: {} }", "{ type: 'pasteFile', name: 'a.png' }", "{ type: 'keepFiles', files: 'all' }",
        "{ type: 'goTo' }", "{ type: 'goTo', screen: 'settings' }", "{ type: 'goTo', screen: 'scan' }",
        "{ type: 'keys' }", "'ready'", "null", "[]",
    ])
    func aMessageThatIsNotOneOfItsOwnIsRefused(message: String) async throws {
        var opened = 0
        web.openLink = { _ in opened += 1 }
        #expect(try await post(message) == "refused")
        #expect(opened == 0 && phone.daemon.calls.isEmpty && phone.daemon.streams.isEmpty)
    }

    @Test func anHttpsLinkIsHandedOutside() async throws {
        var opened: [URL] = []
        web.openLink = { opened.append($0) }
        #expect(try await post("{ type: 'openLink', url: 'https://example.com/a?b=c' }") == "null")
        #expect(opened == [URL(string: "https://example.com/a?b=c")!])
    }

    @Test func aCommandLeavesForTheListOrANewSessionAndAsksTheComputerNothing() async throws {
        var left: [SessionWebView.Exit] = []
        web.goTo = { left.append($0) }
        #expect(try await post("{ type: 'goTo', screen: 'sessions' }") == "null")
        #expect(try await post("{ type: 'goTo', screen: 'newSession' }") == "null")
        #expect(left == [.sessions, .newSession])
        #expect(phone.daemon.calls.isEmpty)
    }

    @Test func aFrameArrivesAsTextWhateverItHolds() async throws {
        #expect(try await post("{ type: 'follow', stream: 7 }") == "null")
        #expect(await waitUntil { phone.daemon.streams == ["/ws/session/s1?workspace=%2Fwork&parts=1"] })
        let frame = #"{"text":"'); post({ type: 'keys' }); (' </script>"}"#
        try phone.say(phone.daemon.frame(frame))
        let web = web
        #expect(await waitUntil { (try? await Self.run("return String(heard.length)", in: web)) == "1" })
        #expect(try await Self.run("return heard[0][2]", in: web) == frame)
    }

    // MARK: - A session still to be started

    private static let start = "{ type: 'call', route: 'plans.converseStart', params: { sessionId: 's1' }, body: '{\"goal\":\"Ship it\"}' }"
    private func begun(_ web: SessionWebView) async throws -> String? { try await Self.run("return JSON.stringify((await post({ type: 'ready' })).start)", in: web) }

    @Test func aNewSessionStartsInOneOfTheComputersProjectsAndNoOther() async throws {
        let web = try await Self.page(on: phone, projects: ["/work", "/code/b c"])
        for folder in ["'/etc'", "'/work/'", "'/code/b c/../..'", "''", "null", "['/work']"] {
            #expect(try await post("{ type: 'project', workspace: \(folder) }", in: web) == "refused")
        }
        #expect(try await post("{ type: 'project', workspace: '/code/b c' }", in: web) == "null")
        #expect(try await post("{ type: 'call', route: 'plans.converseStart', params: { sessionId: 's2' }, body: '{}' }", in: web) == "refused")
        #expect(try await post(Self.start, in: web)?.contains("200") == true)
        #expect(phone.daemon.calls == [.init(method: .post, path: "/api/plans/s1/converse/start?workspace=%2Fcode%2Fb%20c", body: #"{"goal":"Ship it"}"#)])
    }

    @Test func aStartedSessionKeepsItsFolderAndIsNotStartedAgain() async throws {
        let web = try await Self.page(on: phone, projects: ["/work", "/other"])
        var goals: [String] = []
        web.onStarted = { goals.append($0) }
        _ = try await post(Self.start, in: web)
        #expect(try await post("{ type: 'project', workspace: '/other' }", in: web) == "refused")
        #expect(try await post("{ type: 'started', goal: 'Ship it' }", in: web) == "null")
        #expect(goals == ["Ship it"])
        #expect(try await post("{ type: 'started', goal: 'Again' }", in: web) == "refused")
        #expect(try await post(Self.start, in: web) == "refused")
        #expect(try await begun(web) == nil)
        #expect(phone.daemon.calls.count == 1)
    }

    /// Only what the computer refused is known not to stand, and a page made anew is told.
    @Test(arguments: [(403, false), (409, true), (500, true), (200, true)])
    func aStartThatMayStandHoldsItsProject(status: Int, stands: Bool) async throws {
        phone.daemon.answers = { _ in (status, "{}") }
        let web = try await Self.page(on: phone, projects: ["/work", "/other"])
        let told = try await begun(web) ?? ""
        #expect(told.contains(#""begun":false"#) && told.contains(#""projects":["/work","/other"]"#))
        _ = try await post(Self.start, in: web)
        #expect(try await begun(web)?.contains(#""begun":\#(stands)"#) == true)
        #expect(try await post("{ type: 'project', workspace: '/other' }", in: web) == (stands ? "refused" : "null"))
    }

    @Test func aStartTheConnectionCutOffMayStand() async throws {
        phone.daemon.answers = { _ in nil }
        let web = try await Self.page(on: phone, projects: ["/work", "/other"])
        async let answer = post(Self.start, in: web)
        #expect(await waitUntil { phone.daemon.calls.count == 1 })
        phone.relay.setComputerOnline(false)
        #expect(try await answer?.contains("unanswered") == true)
        #expect(try await post("{ type: 'project', workspace: '/other' }", in: web) == "refused")
    }

    /// One session in two folders otherwise: the second try never reached the computer, and the first may have.
    @Test func aSecondTryThatWasNotMadeSaysNothingOfTheFirst() async throws {
        phone.daemon.answers = { _ in nil }
        let web = try await Self.page(on: phone, projects: ["/work", "/other"])
        async let answer = post(Self.start, in: web)
        #expect(await waitUntil { phone.daemon.calls.count == 1 })
        phone.relay.setComputerOnline(false)
        #expect(try await answer?.contains("unanswered") == true)
        #expect(try await post(Self.start, in: web)?.contains("not-made") == true)
        #expect(try await post("{ type: 'project', workspace: '/other' }", in: web) == "refused")
    }

    @Test func theAppsButtonShowsTheSettings() async throws {
        web.showSettings()
        let web = web
        #expect(await waitUntil { (try? await Self.run("return heard.map((h) => h[0]).join()", in: web)) == "settings" })
    }

    /// A tap on a notice: the page goes there, and one iOS has to make anew is not sent back to where the last one was.
    @Test func aTappedNoticeShowsWhatWaits() async throws {
        _ = try await post("{ type: 'screen', title: 'Task 1', place: 'the first task' }")
        web.showWaiting()
        let web = web
        #expect(await waitUntil { (try? await Self.run("return heard.map((h) => h[0]).join()", in: web)) == "waiting" })
        #expect(try await Self.run("return String((await post({ type: 'ready' })).place)", in: web) == "undefined")
    }

    // MARK: - Photos and PDFs

    /// Picks `files` in the app and makes each ready, as the page does; answers their ids.
    private func added(_ files: [String: Data], in web: SessionWebView? = nil) async throws -> [String] {
        let web = web ?? self.web
        web.pickFiles = { most, _ in files.sorted { $0.key < $1.key }.prefix(most).map { name, data in PickedFile(name: name) { data } } }
        let ids = try #require(try await Self.run("""
        const picked = await post({ type: 'pickFiles', most: 10, beside: { x: 0, y: 0.5, width: 0.1, height: 0.1 } });
        const taken = []; for (const { id } of picked) taken.push(await post({ type: 'takeFile', file: id }));
        return JSON.stringify([picked.map((p) => p.id), taken.map((t) => t.refused ?? t.name)])
        """, in: web))
        let both = try JSONDecoder().decode([[String]].self, from: Data(ids.utf8))
        #expect(both[0].count == files.count)
        return both[0]
    }

    private struct Upload: Decodable { var name: String, mime: String, data: Data }
    private func uploads() throws -> [Upload] {
        try phone.daemon.calls.filter { $0.path == "/api/sessions/s1/attachments?workspace=%2Fwork" }.map { try JSONDecoder().decode(Upload.self, from: Data($0.body.utf8)) }
    }

    @Test func aPhotoAndAPDFReachTheComputerWholeAndWithNoPlaceInThem() async throws {
        phone.daemon.answers = { _ in (200, #"{"id":"att-1"}"#) }
        let pdf = Pictures.pdf + Data(repeating: 0x20, count: 700_000)
        let ids = try await added(["IMG_1.HEIC": Pictures.heic, "spec.pdf": pdf])
        #expect(phone.daemon.calls.isEmpty)
        for id in ids { #expect(try await post("{ type: 'uploadFile', file: '\(id)' }")?.contains("att-1") == true) }
        let sent = try uploads()
        #expect(sent.map(\.name) == ["IMG_1.jpg", "spec.pdf"] && sent.map(\.mime) == ["image/jpeg", "application/pdf"])
        #expect(sent[1].data == pdf)
        #expect(Pictures.said(sent[0].data).type == "public.jpeg")
        #expect(!String(decoding: sent[0].data, as: UTF8.self).contains("Invented"))
        // The page heard how much had gone, up to all of it. It is told beside the answer, so the last may follow it.
        let heard = "return heard.filter((h) => h[0] === 'uploaded' && h[1] === id).map((h) => h[2]).join()"
        let web = web, last = ids[1]
        #expect(await waitUntil { (try? await Self.run(heard, ["id": last], in: web))?.split(separator: ",").last == "1" })
        let told = try #require(try await Self.run(heard, ["id": last], in: web)).split(separator: ",").compactMap { Double($0) }
        #expect(told.count > 3 && told == told.sorted() && told.last == 1)
    }

    @Test func aFileThatCannotBeSentIsRefusedBeforeAnythingLeavesThePhone() async throws {
        web.pickFiles = { _, _ in [PickedFile(name: "clip.gif") { Pictures.made(.gif, 4, 4) }, PickedFile(name: "film.pdf") { throw FileRefusal.tooLarge("film.pdf") }] }
        let said = try await Self.run("""
        const said = []; for (const { id } of await post({ type: 'pickFiles', most: 10, beside: {} })) said.push((await post({ type: 'takeFile', file: id })).refused); return said.join(' ')
        """, in: web)
        #expect(said == "clip.gif cannot be sent. Photos (JPEG, PNG, WebP, HEIC) and PDFs can. film.pdf is over 20 MB.")
        #expect(phone.daemon.calls.isEmpty)
    }

    @Test func anUploadTheConnectionCutOffCanBeMadeAgainAndOneStoppedToo() async throws {
        let id = try await added(["spec.pdf": Pictures.pdf])[0]
        phone.daemon.answers = { _ in nil }
        async let cut = post("{ type: 'uploadFile', file: '\(id)' }")
        #expect(await waitUntil { phone.daemon.calls.count == 1 })
        phone.relay.setComputerOnline(false)
        #expect(try await cut?.contains("unanswered") == true)
        #expect(try await post("{ type: 'uploadFile', file: '\(id)' }")?.contains("not-made") == true)
        phone.relay.setComputerOnline(true)
        let channel = phone.channel
        #expect(await waitUntil { channel.state == .open })

        async let stopped = post("{ type: 'uploadFile', file: '\(id)' }")
        #expect(await waitUntil { phone.daemon.calls.count == 2 })
        #expect(try await post("{ type: 'stopFile', file: '\(id)' }") == "null")
        phone.daemon.answers = { _ in (200, #"{"id":"att-1"}"#) }
        #expect(try await post("{ type: 'uploadFile', file: '\(id)' }")?.contains("att-1") == true)
        #expect(try await stopped?.contains("unanswered") == true)
        #expect(try uploads().map(\.data) == [Pictures.pdf, Pictures.pdf, Pictures.pdf])
    }

    /// iOS may end the page while the app is away, and the screen may be left: the files wait with the words, for this session alone.
    @Test func filesOutliveThePageUntilTheyAreDropped() async throws {
        phone.daemon.answers = { _ in (200, #"{"id":"att-1"}"#) }
        let drafts = SessionDrafts()
        let first = try await Self.page(on: phone, drafts: drafts)
        let ids = try await added(["a.pdf": Pictures.pdf, "b.pdf": Pictures.pdf, "c.pdf": Pictures.pdf], in: first)
        first.close()
        let other = try await Self.page(on: phone, session: "s2", drafts: drafts)
        #expect(try await post("{ type: 'uploadFile', file: '\(ids[0])' }", in: other) == "refused")
        let next = try await Self.page(on: phone, drafts: drafts)
        #expect(try await post("{ type: 'keepFiles', files: ['\(ids[0])', '\(ids[1])'] }", in: next) == "null")
        #expect(try await post("{ type: 'uploadFile', file: '\(ids[0])' }", in: next)?.contains("att-1") == true)
        #expect(try await post("{ type: 'dropFile', file: '\(ids[1])' }", in: next) == "null")
        for gone in ids[1...] { #expect(try await post("{ type: 'uploadFile', file: '\(gone)' }", in: next) == "refused") }
        drafts.keep(only: ["work"])
        #expect(try await post("{ type: 'uploadFile', file: '\(ids[0])' }", in: next) == "refused")
    }

    @Test func aPastedPictureIsTakenAsAPickedOneIs() async throws {
        phone.daemon.answers = { _ in (200, #"{"id":"att-1"}"#) }
        let said = try await Self.run("""
        const { id } = await post({ type: 'pasteFile', name: 'image.heic', data }); const taken = await post({ type: 'takeFile', file: id });
        await post({ type: 'uploadFile', file: id }); return taken.name + taken.kind
        """, ["data": Pictures.heic.base64EncodedString()], in: web)
        #expect(said == "image.jpgimage")
        #expect(try uploads().allSatisfy { !String(decoding: $0.data, as: UTF8.self).contains("Invented") })
    }

    /// The page may load no image, and draws a file's own small picture all the same.
    @Test func aPictureOfAFileCanBeDrawnOnThePage() async throws {
        web.pickFiles = { _, _ in [PickedFile(name: "IMG_1.HEIC") { Pictures.heic }] }
        let drawn = try await Self.run("""
        const [{ id }] = await post({ type: 'pickFiles', most: 1, beside: {} }); const { preview } = await post({ type: 'takeFile', file: id });
        const canvas = document.createElement('canvas'); canvas.width = canvas.height = 64;
        const to = canvas.getContext('2d'); to.putImageData(new ImageData(Uint8ClampedArray.from(atob(preview), (c) => c.charCodeAt(0)), 64, 64), 0, 0);
        // A page made anew asks for it again.
        return [to.getImageData(5, 5, 1, 1).data[3], (await post({ type: 'takeFile', file: id })).preview === preview].join();
        """, in: web)
        #expect(drawn == "255,true")
    }

    // MARK: - Files of messages already sent

    private static let sha = String(repeating: "a", count: 64)
    private static func answer(_ data: Data) -> String { #"{"name":"x","kind":"image","mime":"image/png","bytes":\#(data.count),"data":"\#(data.base64EncodedString())"}"# }

    /// The page may load no image: it is given a sent picture's pixels, drawn by the app, and never the file.
    @Test func aSentPictureComesAsPixelsThePageDraws() async throws {
        let picture = Pictures.made(.png, 800, 400)
        phone.daemon.answers = { _ in (200, Self.answer(picture)) }
        let drawn = try await Self.run("""
        const { pixels, width, height, ...more } = await post({ type: 'lookAtFile', sha256 });
        const canvas = document.createElement('canvas'); canvas.width = width; canvas.height = height;
        const to = canvas.getContext('2d'); to.putImageData(new ImageData(Uint8ClampedArray.from(atob(pixels), (c) => c.charCodeAt(0)), width, height), 0, 0);
        return JSON.stringify([width, height, [...to.getImageData(5, 5, 1, 1).data], Object.keys(more)]);
        """, ["sha256": Self.sha], in: web)
        #expect(drawn == "[360,180,[200,200,200,255],[]]")
        #expect(phone.daemon.calls.map(\.path) == ["/api/sessions/s1/attachments/\(Self.sha)?workspace=%2Fwork&preview=1"])
    }

    @Test(arguments: [(404, #"{"error":"no","code":"attachment_no_preview"}"#), (200, "{}"), (200, #"{"data":"bm8gcGljdHVyZQ=="}"#), (200, #"{"data":"***"}"#)])
    func aPictureThatCannotBeDrawnIsNone(status: Int, body: String) async throws {
        phone.daemon.answers = { _ in (status, body) }
        #expect(try await post("{ type: 'lookAtFile', sha256: '\(Self.sha)' }") == "null")
    }

    @Test func aPictureTheConnectionLostMayBeAskedForAgain() async throws {
        phone.daemon.answers = { _ in nil }
        async let lost = post("{ type: 'lookAtFile', sha256: '\(Self.sha)' }")
        #expect(await waitUntil { phone.daemon.calls.count == 1 })
        phone.relay.setComputerOnline(false)
        #expect(try await lost == #"{"lost":true}"#)
    }

    @Test(arguments: ["lookAtFile", "showFile"])
    func aFileGoesByItsHashAndByNothingElse(type: String) async throws {
        var shown = 0
        web.showFile = { _ in shown += 1 }
        for hash in ["'\(Self.sha.uppercased())'", "'../../../settings'", "'\(Self.sha)/..'", "'\(Self.sha)?x=1'", "''", "7", "null", "'https://example.com/a.png'"] {
            #expect(try await post("{ type: '\(type)', name: 'a.png', sha256: \(hash) }") == "refused")
        }
        #expect(try await post("{ type: 'call', route: 'sessions.attachment', params: { id: 's1', hash: '\(Self.sha)' } }") == "refused")
        #expect(phone.daemon.calls.isEmpty && shown == 0)
    }

    @Test func aTappedFileIsReadAndShownByTheAppAndThePageHearsNothingOfIt() async throws {
        let sha256 = SentFile.hash(Pictures.pdf)
        phone.daemon.answers = { _ in (200, Self.answer(Pictures.pdf)) }
        var shown: OpenedFile?
        web.showFile = { shown = $0 }
        #expect(try await post("{ type: 'showFile', sha256: '\(sha256)', name: 'spec.pdf' }") == "null")
        let file = try #require(shown)
        #expect(file.name == "spec.pdf")
        #expect(await waitUntil { file.whole != nil })
        guard case .pdf(let data) = file.state else { return #expect(Bool(false), "a PDF is shown as one") }
        #expect(data == Pictures.pdf && file.whole?.type == .pdf)
        #expect(phone.daemon.calls.map(\.path) == ["/api/sessions/s1/attachments/\(sha256)?workspace=%2Fwork"])
        file.close()
        #expect(file.whole == nil)
    }

    // MARK: - Coming and going

    @Test func aConnectionThatGoesEndsTheStreamAndIsTold() async throws {
        _ = try await post("{ type: 'follow', stream: 1 }")
        #expect(await waitUntil { phone.daemon.streams.count == 1 })
        phone.relay.setComputerOnline(false)
        let web = web
        #expect(await waitUntil { (try? await Self.run("return heard.map((h) => h[0]).sort().join()", in: web)) == "closed,status" })
        let answer = try await post("{ type: 'call', route: 'plans.converseMessage', params: { sessionId: 's1' }, body: '{}' }")
        #expect(answer?.contains("not-made") == true)
    }

    /// The page says which of its screens it shows; the app draws the title and asks it back.
    @Test func aScreenInsideTheSessionIsTitledAndLeftByTheApp() async throws {
        var inner: [String?] = []
        web.onScreen = { _, screen in inner.append(screen?.title) }
        _ = try await post("{ type: 'screen', title: 'Task 1' }")
        _ = try await post("{ type: 'screen' }")
        #expect(inner == ["Task 1", nil])
        #expect(try await post("{ type: 'screen', title: 7 }") == "refused")
        #expect(try await post("{ type: 'screen', title: 'x'.repeat(201) }") == "refused")
        #expect(inner.count == 2)
        web.goBack()
        let web = web
        #expect(await waitUntil { (try? await Self.run("return heard.map((h) => h[0]).join()", in: web)) == "back" })
    }

    /// iOS may end the page while the phone is locked: the next one is told where it was, in the page's own words.
    @Test func aPageMadeAnewIsToldWhereTheLastOneWas() async throws {
        let isTold = "return String((await post({ type: 'ready' })).place)"
        #expect(try await Self.run(isTold, in: web) == "undefined")
        _ = try await post("{ type: 'screen', title: 'Task 1', place: 'the first task' }")
        #expect(try await post("{ type: 'screen', place: 7 }") == "refused")
        #expect(try await post("{ type: 'screen', place: 'x'.repeat(2049) }") == "refused")
        #expect(try await Self.run(isTold, in: web) == "the first task")
        _ = try await post("{ type: 'screen' }")
        #expect(try await Self.run(isTold, in: web) == "undefined")
    }

    private func typed(_ web: SessionWebView) async throws -> String? { try await Self.run("return String((await post({ type: 'ready' })).drafts)", in: web) }

    /// Back to the list closes the page: the session's next one is given the words, and no other session's is.
    @Test func whatWasTypedAndNotSentIsThereWhenTheSessionIsOpenedAgain() async throws {
        let drafts = SessionDrafts()
        let first = try await Self.page(on: phone, drafts: drafts)
        #expect(try await typed(first) == "undefined")
        #expect(try await post("{ type: 'drafts', text: 'half a thought' }", in: first) == "null")
        for wrong in ["7", "undefined", "'x'.repeat(1048577)"] { #expect(try await post("{ type: 'drafts', text: \(wrong) }", in: first) == "refused") }
        first.close()
        #expect(try await typed(Self.page(on: phone, drafts: drafts)) == "half a thought")
        #expect(try await typed(Self.page(on: phone, session: "s2", drafts: drafts)) == "undefined")
        #expect(try await typed(Self.page(on: phone, room: "work", drafts: drafts)) == "undefined")
        #expect(try await typed(Self.page(on: phone, drafts: drafts, projects: ["/work"])) == "undefined")

        drafts.keep(only: ["work"])
        #expect(try await typed(Self.page(on: phone, drafts: drafts)) == "undefined")
    }

    /// A goal is no session's until it is started, and the words after that are the session's own.
    @Test func aGoalIsKeptForTheNextNewSessionUntilOneStarts() async throws {
        let drafts = SessionDrafts()
        let first = try await Self.page(on: phone, drafts: drafts, projects: ["/work"])
        _ = try await post("{ type: 'drafts', text: 'a goal' }", in: first)
        first.close()
        let second = try await Self.page(on: phone, session: "s2", drafts: drafts, projects: ["/work"])
        #expect(try await typed(second) == "a goal")
        _ = try await post("{ type: 'drafts', text: '' }", in: second)
        _ = try await post("{ type: 'started', goal: 'a goal' }", in: second)
        _ = try await post("{ type: 'drafts', text: 'and then' }", in: second)
        #expect(try await typed(Self.page(on: phone, session: "s3", drafts: drafts, projects: ["/work"])) == "undefined")
        #expect(try await typed(Self.page(on: phone, session: "s2", drafts: drafts)) == "and then")
    }

    // MARK: - Asked ahead of the page, and remembered after it

    private static let chat = "{ type: 'call', route: 'sessions.load', params: { id: 's1', workspace: '/work', part: 'chat' } }"
    private static let chatPath = "/api/sessions/s1/load?workspace=%2Fwork&part=chat"

    /// The chat and the stream are on their way while the page still starts, and each is asked for once.
    @Test func theChatIsAskedForBeforeThePageIsThereAndAnswersIt() async throws {
        phone.daemon.answers = { _ in (200, "the chat") }
        let page = try await Self.page(on: phone)
        #expect(await waitUntil { phone.daemon.calls.map(\.path) == [Self.chatPath] && phone.daemon.streams.count == 1 })
        try phone.say(phone.daemon.frame("said before the page was there"))
        #expect(try await post(Self.chat, in: page)?.contains("the chat") == true)
        _ = try await post("{ type: 'follow', stream: 3 }", in: page)
        try phone.say(phone.daemon.frame("and after"))
        #expect(await waitUntil { (try? await Self.run("return heard.map((h) => h[2]).join()", in: page)) == "said before the page was there,and after" })
        #expect(phone.daemon.calls.count == 1)
        #expect(phone.daemon.streams.count == 1)
        // A second time it is a question of its own, and another question always was.
        _ = try await post(Self.chat, in: page)
        #expect(phone.daemon.calls.count == 2)
        page.close()
        #expect(await waitUntil { phone.daemon.letGo == 1 })
    }

    @Test func aPageThatGoesBeforeItAskedLetsGoOfWhatWasAskedForIt() async throws {
        phone.daemon.answers = { _ in nil }
        let page = try await Self.page(on: phone)
        #expect(await waitUntil { phone.daemon.calls.count == 1 && phone.daemon.streams.count == 1 })
        page.close()
        #expect(await waitUntil { phone.daemon.letGo == 2 })
    }

    @Test func nothingIsAskedAheadForASessionStillToBeStarted() async throws {
        let page = try await Self.page(on: phone, projects: ["/work"])
        try await Task.sleep(for: .milliseconds(100))
        #expect(phone.daemon.calls.isEmpty && phone.daemon.streams.isEmpty)
        page.close()
    }

    private func remembered(_ page: SessionWebView) async throws -> String? { try await Self.run("return String(start.memory)", in: page) }

    /// Going back to a session shows what its last page left, and asks as that page said; no other session is given it.
    @Test func whatAPageShowedIsThereForTheNextOneOfItsSession() async throws {
        let memory = SessionMemory()
        let first = try await Self.page(on: phone, memory: memory)
        #expect(try await remembered(first) == "undefined")
        _ = try await Self.run("globalThis.memory = { text: 'how it looked', ask: { part: 'chat', since: 'd1.7' } }; return ''", in: first)
        first.close()
        let place = SessionMemory.Place(room: "home", session: "s1")
        #expect(await waitUntil { memory[place] != nil })

        let before = phone.daemon.calls.count
        let second = try await Self.page(on: phone, memory: memory)
        #expect(try await remembered(second) == "how it looked")
        #expect(await waitUntil { phone.daemon.calls.count == before + 1 })
        #expect(phone.daemon.calls.last?.path == Self.chatPath + "&since=d1.7")
        #expect(try await remembered(Self.page(on: phone, session: "s2", memory: memory)) == "undefined")
        #expect(try await remembered(Self.page(on: phone, room: "work", memory: memory)) == "undefined")
    }

    /// What a page says it will ask is as little trusted as anything else it says.
    @Test(arguments: ["{ id: 's2' }", "{ workspace: '/etc' }", "{ part: 'chat', other: 'x' }", "{ part: 7 }", "7"])
    func aMemoryAsksOnlyOfItsOwnSession(ask: String) async throws {
        let memory = SessionMemory()
        let first = try await Self.page(on: phone, memory: memory)
        _ = try await Self.run("globalThis.memory = { text: 'x', ask: \(ask) }; return ''", in: first)
        first.close()
        try await Task.sleep(for: .milliseconds(200))
        _ = try await Self.page(on: phone, memory: memory)
        #expect(await waitUntil { phone.daemon.calls.count == 2 || phone.daemon.calls.count == 1 && phone.daemon.streams.count == 1 })
        #expect(phone.daemon.calls.allSatisfy { $0.path.hasPrefix("/api/sessions/s1/load?workspace=%2Fwork") && !$0.path.contains("other") })
    }

    /// The app locks while the page is being asked: what it answers then is not kept.
    @Test func aPageThatAnswersAfterTheAppLockedIsNotRemembered() async throws {
        let memory = SessionMemory()
        let page = try await Self.page(on: phone, memory: memory)
        _ = try await Self.run("globalThis.memory = { text: 'x', ask: {} }; return ''", in: page)
        page.close()
        memory.empty()
        try await Task.sleep(for: .milliseconds(300))
        #expect(memory[.init(room: "home", session: "s1")] == nil)
    }

    /// iOS ends the page's process while the app is away: the page comes back, and asks nothing by itself.
    @Test func aScreenThatIsLeftGivesUpWhatItWasReadingAndNotWhatItWasTold() async throws {
        phone.daemon.answers = { _ in nil }
        Task { _ = try? await post("{ type: 'call', route: 'sessions.load', params: { id: 's1' } }") }
        #expect(await waitUntil { phone.daemon.calls.count == 1 })
        Task { _ = try? await post("{ type: 'call', route: 'plans.converseMessage', params: { sessionId: 's1' }, body: '{\"message\":\"hi\"}' }") }
        #expect(await waitUntil { phone.daemon.calls.count == 2 })
        web.close()
        #expect(await waitUntil { phone.daemon.letGo == 1 })
        try await Task.sleep(for: .milliseconds(100))
        #expect(phone.daemon.letGo == 1)
        // And it asks for nothing when the connection returns.
        phone.relay.dropSockets()
        #expect(await waitUntil { phone.daemon.sessions == 2 && phone.channel.state == .open })
        try await Task.sleep(for: .milliseconds(200))
        #expect(phone.daemon.calls.count == 2)
    }

    @Test func aPageThatIsReplacedLetsGoOfItsStreamsAndSendsNothing() async throws {
        _ = try await post("{ type: 'follow', stream: 1 }")
        #expect(await waitUntil { phone.daemon.streams.count == 1 })
        _ = try await Self.run("globalThis.old = 1; return ''", in: web)
        var shown: [Bool] = []
        web.onScreen = { there, _ in shown.append(there) }
        web.webViewWebContentProcessDidTerminate(web.view)
        #expect(await waitUntil { shown == [false] })
        #expect(await waitUntil { phone.daemon.letGo == 1 })
        let web = web
        #expect(await waitUntil { (try? await Self.run("return String(globalThis.old)", in: web)) == "undefined" })
        #expect(phone.daemon.calls.isEmpty)
    }
}

/// A web view with none of the app's walls that still goes nowhere but the test's site: WebKit hands an
/// address it cannot load itself to the system, which on a Mac puts a window in front of whoever runs the tests.
private final class BareWebView: WKWebView, WKNavigationDelegate {
    private let port: Int

    init(port: UInt16) {
        self.port = Int(port)
        super.init(frame: .zero, configuration: WKWebViewConfiguration())
        // Its own delegate, so there is no moment when the view is there and nothing stands in the way.
        navigationDelegate = self
    }

    required init?(coder: NSCoder) { nil }

    func webView(_ webView: WKWebView, decidePolicyFor action: WKNavigationAction) async -> WKNavigationActionPolicy {
        let url = action.request.url
        return url?.scheme == "http" && url?.host == "127.0.0.1" && url?.port == port ? .allow : .cancel
    }
}

/// A website on this machine that remembers what was asked of it.
private final class Site: @unchecked Sendable {
    private let listener: NWListener
    private let lock = NSLock()
    private var paths: [String] = []
    private(set) var port: UInt16 = 0

    var asked: [String] { lock.withLock { paths } }

    init() async throws {
        let parameters = NWParameters.tcp
        parameters.requiredLocalEndpoint = .hostPort(host: "127.0.0.1", port: .any)
        listener = try NWListener(using: parameters)
        listener.newConnectionHandler = { [weak self] connection in
            connection.start(queue: .global())
            connection.receive(minimumIncompleteLength: 1, maximumLength: 4096) { [weak self] data, _, _, _ in
                let line = String(decoding: data ?? Data(), as: UTF8.self).split(separator: " ")
                self?.lock.withLock { self?.paths.append(line.count > 1 ? String(line[1]) : "?") }
                connection.send(content: Data("HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n".utf8), completion: .contentProcessed { _ in connection.cancel() })
            }
        }
        listener.start(queue: .global())
        for _ in 0..<400 where port == 0 {
            try await Task.sleep(for: .milliseconds(5))
            if listener.state == .ready { port = listener.port?.rawValue ?? 0 }
        }
        try #require(port != 0)
    }

    deinit { listener.cancel() }
}
