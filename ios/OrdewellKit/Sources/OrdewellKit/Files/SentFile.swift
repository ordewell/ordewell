// A photo or PDF a message was sent with, read back from the computer to be
// looked at. It is in memory alone, for as long as it is on screen: nothing of
// it is written to the phone. What the computer sends is checked here too: the
// whole file by its hash, and a picture by what the system's decoder makes of it.
import CoreGraphics
import CryptoKit
import Foundation
import ImageIO
import UniformTypeIdentifiers

enum SentFile {
    /// A picture in the chat, its long side at three pixels a point.
    static let smallSide = 360
    /// More than any screen shows, for a computer that sends more than its own caps allow.
    private static let largeSide = 4096

    static func isHash(_ text: String) -> Bool {
        text.utf8.count == 64 && text.utf8.allSatisfy { (0x30...0x39).contains($0) || (0x61...0x66).contains($0) }
    }

    static func hash(_ data: Data) -> String {
        SHA256.hash(data: data).map { String(format: "%02x", $0) }.joined()
    }

    /// What the computer answers (`AttachmentContentResponse`), of which only this much is taken at its word.
    private struct Answer: Decodable { var data: Data }

    static func bytes(_ body: Data) -> Data? {
        try? JSONDecoder().decode(Answer.self, from: body).data
    }

    /// An answer's picture as pixels (RGBA), upright and on white.
    static func small(_ body: Data) -> (pixels: Data, width: Int, height: Int)? {
        guard let data = bytes(body), let image = picture(data, smallSide), let page = FilePreparation.canvas(image.width, image.height) else { return nil }
        page.draw(image, in: CGRect(x: 0, y: 0, width: image.width, height: image.height))
        guard let pixels = page.data else { return nil }
        // A row may be padded past its pixels.
        let rows = (0..<image.height).reduce(into: Data(capacity: image.width * image.height * 4)) { $0.append(Data(bytes: pixels + $1 * page.bytesPerRow, count: image.width * 4)) }
        return (rows, image.width, image.height)
    }

    static func large(_ data: Data) -> CGImage? { picture(data, largeSide) }

    /// One of the kinds a message may carry; the decoder knows many more, and is given none of them.
    static func type(_ data: Data) -> UTType? {
        if data.prefix(1024).range(of: Data("%PDF-".utf8)) != nil, CGDataProvider(data: data as CFData).flatMap(CGPDFDocument.init) != nil { return .pdf }
        return source(data)?.type
    }

    private static func source(_ data: Data) -> (image: CGImageSource, type: UTType)? {
        guard let image = CGImageSourceCreateWithData(data as CFData, [kCGImageSourceShouldCache: false] as CFDictionary),
              let type = CGImageSourceGetType(image).flatMap({ UTType($0 as String) }), [.jpeg, .png, .webP].contains(type) else { return nil }
        return (image, type)
    }

    private static func picture(_ data: Data, _ side: Int) -> CGImage? {
        source(data).flatMap { FilePreparation.drawn($0.image, side) }
    }
}

/// One file while the person looks at it.
@MainActor
public final class OpenedFile: ObservableObject, Identifiable {
    public enum State: Sendable {
        case coming
        case picture(CGImage)
        case pdf(Data)
        /// Why it cannot be shown, in a sentence, and whether asking again may do.
        case failed(String, again: Bool)
    }

    /// The file as it was sent, to hand on to where the person says.
    public struct Whole: Sendable {
        public var name: String
        public var type: UTType
        public var data: Data
    }

    public let name: String
    @Published public private(set) var state = State.coming
    @Published public private(set) var whole: Whole?

    private let sha256: String
    private let ask: () async -> ComputerChannel.Outcome
    private var reading: Task<Void, Never>?

    init(name: String, sha256: String, ask: @escaping () async -> ComputerChannel.Outcome) {
        self.name = name
        self.sha256 = sha256
        self.ask = ask
        read()
    }

    deinit { reading?.cancel() }

    /// Asks the computer for it, again after a failure.
    public func read() {
        reading?.cancel()
        state = .coming
        let ask = ask, sha256 = sha256, name = name
        reading = Task { [weak self] in
            let outcome = await ask()
            let read = await Task.detached(priority: .userInitiated) { Self.shown(outcome, name, sha256) }.value
            guard !Task.isCancelled, let self else { return }
            (state, whole) = (read.state, read.whole)
        }
    }

    /// It is on screen, maybe again after something that covered it: asked for if it was let go of.
    public func show() {
        if reading == nil { read() }
    }

    /// Lets go of its bytes: it has left the screen.
    public func close() {
        reading?.cancel()
        reading = nil
        whole = nil
        state = .coming
    }

    private struct Refused: Decodable { var error: String?, code: String? }

    private nonisolated static func shown(_ outcome: ComputerChannel.Outcome, _ name: String, _ sha256: String) -> (state: State, whole: Whole?) {
        guard case .answer(let status, let body) = outcome else { return (.failed(String(localized: "There is no connection to the computer."), again: true), nil) }
        guard status == 200 else {
            let said = try? JSONDecoder().decode(Refused.self, from: body)
            // A refusal of the file carries a code: none is a computer that has no such route.
            if [403, 404].contains(status), said?.code == nil { return (.failed(String(localized: "Update Ordewell on the computer to open files here."), again: false), nil) }
            return (.failed(said?.error.map { String($0.prefix(300)) } ?? String(localized: "The computer could not send this file."), again: status != 404), nil)
        }
        let damaged = (State.failed("“\(name)” is damaged and cannot be shown.", again: false), nil as Whole?)
        guard let data = SentFile.bytes(body), SentFile.hash(data) == sha256, let type = SentFile.type(data) else { return damaged }
        let whole = Whole(name: name, type: type, data: data)
        if type == .pdf { return (.pdf(data), whole) }
        return SentFile.large(data).map { (.picture($0), whole) } ?? damaged
    }
}
