import Foundation
import Testing
@testable import OrdewellKit

@Suite("what the session screen may ask of a computer")
struct SessionRoutesTests {
    private let routes = SessionRoutes.bundled
    private let session = SessionRef(id: "s 1", workspace: "/Users/a b/repo")

    private func path(_ id: String, _ params: [String: String] = [:], body: String? = nil) throws -> String {
        try routes.request(id, params, body: body, for: session).path
    }

    @Test func aRouteIsWrittenForTheSessionOnScreen() throws {
        #expect(try path("sessions.load", ["id": "s 1"]) == "/api/sessions/s%201/load?workspace=%2FUsers%2Fa%20b%2Frepo")
        // Whatever folder the page names, the screen's is asked.
        #expect(try path("sessions.load", ["id": "s 1", "workspace": "/etc"]) == "/api/sessions/s%201/load?workspace=%2FUsers%2Fa%20b%2Frepo")
    }

    @Test(arguments: ["sessions.list", "sessions.remove", "settings.write", "phones.pair", "phones.setPush", "phones.dropPush", "accounts.list", "settings.updateContainers", "workspaces.projects", "sessions.attachment", "", "../sessions.load"])
    func aRouteThatIsNotTheScreensIsRefused(id: String) {
        #expect(throws: SessionRoutes.Refusal.unknownRoute) { try path(id, ["id": "s 1"]) }
    }

    @Test func anotherSessionIsRefusedWhereverItIsNamed() {
        #expect(throws: SessionRoutes.Refusal.anotherSession) { try path("sessions.load", ["id": "s2"]) }
        #expect(throws: SessionRoutes.Refusal.anotherSession) {
            try path("plans.converseMessage", ["sessionId": "s 1"], body: #"{"message":"hi","sessionId":"s2"}"#)
        }
        #expect(throws: SessionRoutes.Refusal.anotherSession) {
            try path("plans.converseMessage", ["sessionId": "s 1"], body: #"{"message":"hi","workspace":"/etc"}"#)
        }
    }

    @Test func aSettingIsChangedForTheSessionOnScreenAndNeverForTheComputer() throws {
        #expect(try path("settings.update", body: #"{"run":{"autorun":true},"sessionId":"s 1","workspace":"/Users/a b/repo"}"#) == "/api/settings")
        #expect(try path("runners.setEnabled", ["id": "claude-code:work"], body: #"{"enabled":true,"sessionId":"s 1"}"#).hasPrefix("/api/runners/claude-code%3Awork?workspace="))
        for id in ["settings.update", "runners.setEnabled"] {
            let params = id == "settings.update" ? [:] : ["id": "codex"]
            #expect(throws: SessionRoutes.Refusal.badBody) { try path(id, params) }
            for body in ["{}", #"{"sessionId":"s2"}"#, #"{"sessionId":null}"#, #"{"sessionId":["s 1"]}"#, #"{"sessionId":"s 1","workspace":"/etc"}"#] {
                #expect(throws: SessionRoutes.Refusal.anotherSession) { try path(id, params, body: body) }
            }
        }
    }

    @Test func aTaskIsEditedOnThePlanItWasSeenIn() throws {
        #expect(try path("plans.cardEdit", ["sessionId": "s 1", "taskId": "t/1", "revision": "r&2"], body: #"{"kind":"runner","runner":"codex"}"#)
            == "/api/plans/s%201/tasks/t%2F1/card-edit?workspace=%2FUsers%2Fa%20b%2Frepo&revision=r%262")
    }

    @Test func aParameterCannotLeaveItsPlaceInThePath() throws {
        #expect(throws: SessionRoutes.Refusal.badParameter("id")) { try path("sessions.load", ["id": ".."]) }
        #expect(throws: SessionRoutes.Refusal.badParameter("id")) { try path("sessions.load", [:]) }
        #expect(throws: SessionRoutes.Refusal.badParameter("force")) { try path("sessions.load", ["id": "s 1", "force": "1"]) }
        #expect(try path("sessions.taskLog", ["id": "s 1", "taskId": "../../settings?x=1#y"]).contains("..%2F..%2Fsettings%3Fx%3D1%23y"))
        #expect(throws: SessionRoutes.Refusal.badParameter("child")) { try SessionRoutes.streamPath(session, child: "..") }
        #expect(try SessionRoutes.streamPath(session, child: "a/b") == "/ws/session/s%201/child/a%2Fb?workspace=%2FUsers%2Fa%20b%2Frepo")
    }

    /// The page asks the app to show a file: only the app reads one, and only of the session on screen.
    @Test func anAttachedFileIsTheAppsToReadAndOfThisSessionAlone() throws {
        let sha256 = String(repeating: "a", count: 64)
        #expect(try routes.appRequest("sessions.attachment", ["id": "s 1", "hash": sha256, "preview": "1"], for: session)
            == .init(method: .get, path: "/api/sessions/s%201/attachments/\(sha256)?workspace=%2FUsers%2Fa%20b%2Frepo&preview=1", body: Data()))
        #expect(throws: SessionRoutes.Refusal.anotherSession) { try routes.appRequest("sessions.attachment", ["id": "s2", "hash": sha256], for: session) }
        #expect(throws: SessionRoutes.Refusal.unknownRoute) { try routes.appRequest("sessions.load", ["id": "s 1"], for: session) }
        #expect(try path("sessions.taskLog", ["id": "s 1", "taskId": "x"]).hasPrefix("/api/sessions/s%201/tasks/"))
    }

    @Test func aBodyIsOneObjectAndNeverAReadsOwn() {
        for body in ["[1]", "not json", #"{"workspace":"/etc","workspace":"/Users/a b/repo"}"#] {
            #expect(throws: SessionRoutes.Refusal.badBody) { try path("plans.converseMessage", ["sessionId": "s 1"], body: body) }
        }
        #expect(throws: SessionRoutes.Refusal.badBody) { try path("sessions.get", ["id": "s 1"], body: "{}") }
    }
}
