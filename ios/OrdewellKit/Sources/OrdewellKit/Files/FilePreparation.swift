// What a picked photo or PDF becomes before it leaves the phone. A photo is
// drawn again, never passed on: that turns HEIC into something every runner
// reads, brings it under the computer's caps, turns it upright and leaves
// behind where and with what it was taken. A PDF goes as it is. The kinds and
// caps are the computer's own (packages/core/src/models/Attachment.ts).
import CoreGraphics
import Foundation
import ImageIO
import UniformTypeIdentifiers

/// A file picked and not read yet: reading one may take a while, from iCloud or the disk.
public struct PickedFile: Sendable {
    public var name: String
    /// Throws `FileRefusal` for one known to be too large before it is read.
    public var read: @Sendable () async throws -> Data

    public init(name: String, read: @escaping @Sendable () async throws -> Data) {
        self.name = name
        self.read = read
    }
}

/// Why a file is not taken, in a sentence for the person who picked it.
public struct FileRefusal: Error, Equatable, Sendable {
    public var sentence: String

    public static func tooLarge(_ name: String) -> FileRefusal { .init(sentence: "\(name) is over \(FilePreparation.mostBytes / 1024 / 1024) MB.") }
    static func kind(_ name: String) -> FileRefusal { .init(sentence: "\(name) cannot be sent. Photos (JPEG, PNG, WebP, HEIC) and PDFs can.") }
    static func damaged(_ name: String) -> FileRefusal { .init(sentence: "\(name) could not be read.") }
}

struct PreparedFile: Equatable, Sendable {
    enum Kind: String, Sendable { case image, pdf }
    var name: String
    var mime: String
    var bytes: Data
    /// A small square to draw it by, as its pixels (RGBA, `previewSide` across): the page may load no image, not even one it is handed.
    var preview: Data?
    var kind: Kind { mime == "application/pdf" ? .pdf : .image }
}

public enum FilePreparation {
    /// The largest file a person may pick.
    public static let mostBytes = 20 * 1024 * 1024
    static let mostImageBytes = 5 * 1024 * 1024
    static let longestSide = 2000
    /// Past this a file is made to use up the memory, or no phone's camera made it.
    private static let mostPixels = 250_000_000
    static let previewSide = 64
    private static let photos: Set<UTType> = [.jpeg, .png, .webP, .heic, .heif]

    static func prepare(_ data: Data, named name: String) throws(FileRefusal) -> PreparedFile {
        if data.count > mostBytes { throw .tooLarge(name) }
        if isPDF(data) { return PreparedFile(name: renamed(name, "pdf"), mime: "application/pdf", bytes: data, preview: firstPage(data)) }
        guard let source = CGImageSourceCreateWithData(data as CFData, [kCGImageSourceShouldCache: false] as CFDictionary),
              let type = CGImageSourceGetType(source).flatMap({ UTType($0 as String) }), photos.contains(type) else { throw .kind(name) }
        let sizes = CGImageSourceCopyPropertiesAtIndex(source, CGImageSourceGetPrimaryImageIndex(source), nil) as? [CFString: Any]
        guard let width = sizes?[kCGImagePropertyPixelWidth] as? Int, let height = sizes?[kCGImagePropertyPixelHeight] as? Int, width > 0, height > 0 else { throw .damaged(name) }
        if width.multipliedReportingOverflow(by: height).overflow || width * height > mostPixels { throw .init(sentence: "\(name) has too many pixels to send.") }
        // A screenshot stays sharp, and what one can see through stays so, as long as that fits.
        if type == .png || sizes?[kCGImagePropertyHasAlpha] as? Bool == true, let image = drawn(source, longestSide), let png = encoded(image, .png), png.count <= mostImageBytes {
            return PreparedFile(name: renamed(name, "png"), mime: "image/png", bytes: png, preview: preview(source))
        }
        for (side, quality) in [(longestSide, 0.85), (longestSide, 0.7), (1600, 0.7), (1200, 0.6)] {
            guard let image = drawn(source, side) else { throw .damaged(name) }
            if let jpeg = encoded(image, .jpeg, quality), jpeg.count <= mostImageBytes {
                return PreparedFile(name: renamed(name, "jpg"), mime: "image/jpeg", bytes: jpeg, preview: preview(source))
            }
        }
        throw .init(sentence: "\(name) could not be made small enough to send.")
    }

    /// As the computer looks for it: a few bytes of white space may come first.
    private static func isPDF(_ data: Data) -> Bool {
        let head = data.prefix(1024)
        guard let at = head.firstIndex(where: { ![0x00, 0x09, 0x0A, 0x0C, 0x0D, 0x20, 0xEF, 0xBB, 0xBF].contains($0) }) else { return false }
        return head[at...].starts(with: Data("%PDF-".utf8))
    }

    /// Upright, at most `side` long and never larger than it was, with none of what the file said beside its pixels.
    private static func drawn(_ source: CGImageSource, _ side: Int) -> CGImage? {
        CGImageSourceCreateThumbnailAtIndex(source, CGImageSourceGetPrimaryImageIndex(source), [
            kCGImageSourceCreateThumbnailFromImageAlways: true, kCGImageSourceCreateThumbnailWithTransform: true,
            kCGImageSourceThumbnailMaxPixelSize: side, kCGImageSourceShouldCacheImmediately: true,
        ] as CFDictionary)
    }

    private static func encoded(_ image: CGImage, _ type: UTType, _ quality: Double = 1) -> Data? {
        let data = NSMutableData()
        guard let to = CGImageDestinationCreateWithData(data, type.identifier as CFString, 1, nil) else { return nil }
        CGImageDestinationAddImage(to, type == .jpeg ? onWhite(image) : image, [kCGImageDestinationLossyCompressionQuality: quality] as CFDictionary)
        return CGImageDestinationFinalize(to) ? data as Data : nil
    }

    /// JPEG has no see-through: left to itself it turns black.
    private static func onWhite(_ image: CGImage) -> CGImage {
        guard ![.none, .noneSkipLast, .noneSkipFirst].contains(image.alphaInfo), let page = canvas(image.width, image.height) else { return image }
        page.draw(image, in: CGRect(x: 0, y: 0, width: image.width, height: image.height))
        return page.makeImage() ?? image
    }

    private static func canvas(_ width: Int, _ height: Int) -> CGContext? {
        guard let space = CGColorSpace(name: CGColorSpace.sRGB),
              let page = CGContext(data: nil, width: width, height: height, bitsPerComponent: 8, bytesPerRow: 0, space: space, bitmapInfo: CGImageAlphaInfo.noneSkipLast.rawValue) else { return nil }
        page.setFillColor(CGColor(red: 1, green: 1, blue: 1, alpha: 1))
        page.fill(CGRect(x: 0, y: 0, width: width, height: height))
        return page
    }

    private static func preview(_ source: CGImageSource) -> Data? {
        drawn(source, previewSide * 2).flatMap { image in
            square(CGSize(width: image.width, height: image.height)) { $0.draw(image, in: CGRect(x: 0, y: 0, width: image.width, height: image.height)) }
        }
    }

    /// The middle of a picture of `size`, filling the square.
    private static func square(_ size: CGSize, _ draw: (CGContext) -> Void) -> Data? {
        guard size.width > 0, size.height > 0, size.width.isFinite, size.height.isFinite, let page = canvas(previewSide, previewSide) else { return nil }
        let side = CGFloat(previewSide), scale = side / min(size.width, size.height)
        page.interpolationQuality = .high
        page.translateBy(x: (side - size.width * scale) / 2, y: (side - size.height * scale) / 2)
        page.scaleBy(x: scale, y: scale)
        draw(page)
        guard let pixels = page.data else { return nil }
        // A row may be padded past its pixels.
        return (0..<previewSide).reduce(into: Data(capacity: previewSide * previewSide * 4)) { $0.append(Data(bytes: pixels + $1 * page.bytesPerRow, count: previewSide * 4)) }
    }

    private static func firstPage(_ data: Data) -> Data? {
        guard let page = CGDataProvider(data: data as CFData).flatMap(CGPDFDocument.init)?.page(at: 1) else { return nil }
        let box = page.getBoxRect(.cropBox)
        return square(box.size) { to in
            to.translateBy(x: -box.minX, y: -box.minY)
            to.drawPDFPage(page)
        }
    }

    /// The name says what is sent: `IMG_1.HEIC` drawn again is `IMG_1.jpg`.
    private static func renamed(_ name: String, _ ending: String) -> String {
        let stem = (name as NSString).deletingPathExtension
        let was = (name as NSString).pathExtension.lowercased()
        if was == ending || (ending == "jpg" && was == "jpeg") { return name }
        return "\(stem.isEmpty ? "file" : stem).\(ending)"
    }
}
