import CryptoKit
import Foundation
import Network
import Testing
@testable import OrdewellKit

/// A WebSocket server that accepts iOS's offer to compress and sends one message so, made longer as deflate makes ciphertext.
private final class CompressingRelay: @unchecked Sendable {
    private let listener = try! NWListener(using: .tcp)
    private let message: Data

    init(message: Data) {
        self.message = message
    }

    func start() async throws -> URL {
        listener.newConnectionHandler = { [message] connection in
            connection.start(queue: .global())
            connection.receive(minimumIncompleteLength: 1, maximumLength: 65536) { head, _, _, _ in
                let lines = String(decoding: head ?? Data(), as: UTF8.self).components(separatedBy: "\r\n")
                let key = lines.first { $0.lowercased().hasPrefix("sec-websocket-key:") }?.dropFirst(18).trimmingCharacters(in: .whitespaces) ?? ""
                let accept = Data(Insecure.SHA1.hash(data: Data((key + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11").utf8))).base64EncodedString()
                let answer = "HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: \(accept)\r\nSec-WebSocket-Extensions: permessage-deflate\r\n\r\n"
                connection.send(content: Data(answer.utf8) + Self.frame(message), completion: .contentProcessed { _ in })
            }
        }
        listener.start(queue: .global())
        while listener.port == nil || listener.port == .any { try await Task.sleep(for: .milliseconds(5)) }
        return URL(string: "ws://127.0.0.1:\(listener.port!.rawValue)")!
    }

    func stop() { listener.cancel() }

    /// One binary message in deflate's stored blocks of 512 bytes, five more bytes each.
    private static func frame(_ message: Data) -> Data {
        var packed = Data()
        for start in stride(from: 0, to: message.count, by: 512) {
            let block = message[(message.startIndex + start)..<(message.startIndex + min(start + 512, message.count))]
            let length = UInt16(block.count)
            packed.append(contentsOf: [0, UInt8(length & 0xff), UInt8(length >> 8), UInt8(~length & 0xff), UInt8(~length >> 8)])
            packed.append(block)
        }
        packed.append(0)
        let size = UInt64(packed.count)
        return Data([0xc2, 127] + (0..<8).reversed().map { UInt8(size >> (8 * UInt64($0)) & 0xff) }) + packed
    }
}

struct RelaySocketTests {
    @Test(arguments: [("Retry-After: 3600\r\n", 3600.0), ("", nil), ("Retry-After: soon\r\n", nil)] as [(String, Double?)])
    func readsHowLongARefusalAsksToWait(header: String, wait: Double?) async throws {
        let listener = try NWListener(using: .tcp)
        defer { listener.cancel() }
        listener.newConnectionHandler = { connection in
            connection.start(queue: .global())
            connection.receive(minimumIncompleteLength: 1, maximumLength: 65536) { _, _, _, _ in
                let answer = "HTTP/1.1 503 Service Unavailable\r\n\(header)Content-Length: 0\r\nConnection: close\r\n\r\n"
                connection.send(content: Data(answer.utf8), completion: .contentProcessed { _ in })
            }
        }
        listener.start(queue: .global())
        while listener.port == nil || listener.port == .any { try await Task.sleep(for: .milliseconds(5)) }
        let socket = URLSessionRelaySockets().open(URLRequest(url: URL(string: "ws://127.0.0.1:\(listener.port!.rawValue)")!))
        await #expect(throws: RelayConnectionError.refused(status: 503, retryAfter: wait)) { try await socket.opened() }
    }

    @Test func takesTheLargestFrameOfARelayThatCompresses() async throws {
        let largest = Data((0..<RelayLimits.maxFrameBytes).map { _ in UInt8.random(in: .min ... .max) })
        let relay = CompressingRelay(message: largest)
        defer { relay.stop() }
        let socket = URLSessionRelaySockets().open(URLRequest(url: try await relay.start()))
        defer { socket.close(code: RelayClose.normal) }

        try await socket.opened()
        #expect(try await socket.receive() == largest)
    }
}
