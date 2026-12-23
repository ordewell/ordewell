// The one page the session screen shows, and the walls around it. The page is
// this file's own HTML with the app's own stylesheet, served from memory under
// a scheme that names nothing else; its policy allows no script, connection,
// frame, form or remote image. The app's script runs beside it in a content
// world of its own, so what a session writes into the page (Markdown, HTML,
// links) can neither run nor see that script, nor the bridge only it has.
import Foundation
import WebKit

public struct SessionPage: Sendable {
    /// packages/ui's phone build: `npm run build:phone` writes it into the app's files.
    public var script: String
    public var style: Data

    public init(script: String, style: Data) {
        self.script = script
        self.style = style
    }

    /// The page in the app's own bundle; nil for a build made without it.
    public init?(bundle: Bundle = .main, folder: String = "Web") {
        guard let script = bundle.url(forResource: "session", withExtension: "js", subdirectory: folder),
              let style = bundle.url(forResource: "session", withExtension: "css", subdirectory: folder),
              let text = try? String(contentsOf: script, encoding: .utf8), let bytes = try? Data(contentsOf: style) else { return nil }
        self.init(script: text, style: bytes)
    }

    static let scheme = "ordewell-session"
    static let address = URL(string: "\(scheme)://app/")!
    private static let styleAddress = URL(string: "\(scheme)://app/session.css")!

    static let policy = [
        "default-src 'none'", "script-src 'none'", "style-src \(scheme)://app", "img-src 'none'", "connect-src 'none'", "font-src 'none'",
        "media-src 'none'", "object-src 'none'", "frame-src 'none'", "worker-src 'none'", "base-uri 'none'", "form-action 'none'",
    ].joined(separator: "; ")

    static let html = """
    <!doctype html>
    <html lang="en">
    <head>
    <meta charset="utf-8">
    <meta http-equiv="Content-Security-Policy" content="\(policy)">
    <meta name="viewport" content="width=device-width, initial-scale=1, maximum-scale=1, viewport-fit=cover">
    <meta name="referrer" content="no-referrer">
    <meta name="format-detection" content="telephone=no, date=no, address=no, email=no">
    <title>Session</title>
    <link rel="stylesheet" href="session.css">
    </head>
    <body><div id="root"></div></body>
    </html>
    """

    /// Every load but the page's own, blocked before it starts, whatever the policy says.
    static let contentRules = """
    [{"trigger":{"url-filter":".*"},"action":{"type":"block"}},
     {"trigger":{"url-filter":"^\(scheme)://app/"},"action":{"type":"ignore-previous-rules"}}]
    """

    /// The page's two files. Any other address under the scheme is not found.
    @MainActor
    final class Files: NSObject, WKURLSchemeHandler {
        private let style: Data

        init(style: Data) {
            self.style = style
        }

        func webView(_ webView: WKWebView, start task: any WKURLSchemeTask) {
            guard let url = task.request.url else { return task.didFailWithError(URLError(.badURL)) }
            switch url {
            case SessionPage.address: answer(task, url, "text/html; charset=utf-8", Data(SessionPage.html.utf8))
            case SessionPage.styleAddress: answer(task, url, "text/css; charset=utf-8", style)
            default: task.didFailWithError(URLError(.fileDoesNotExist))
            }
        }

        func webView(_ webView: WKWebView, stop task: any WKURLSchemeTask) {}

        private func answer(_ task: any WKURLSchemeTask, _ url: URL, _ type: String, _ body: Data) {
            let headers = [
                "Content-Type": type, "Content-Length": String(body.count), "Content-Security-Policy": SessionPage.policy,
                "X-Content-Type-Options": "nosniff", "Referrer-Policy": "no-referrer", "Cache-Control": "no-store",
            ]
            task.didReceive(HTTPURLResponse(url: url, statusCode: 200, httpVersion: "HTTP/1.1", headerFields: headers)!)
            task.didReceive(body)
            task.didFinish()
        }
    }
}
