import CoreGraphics
import Foundation
import ImageIO
import Testing
import UniformTypeIdentifiers
@testable import OrdewellKit

/// Pictures drawn here, and one HEIC as an iPhone writes them: on its side, with a place and a camera in it.
enum Pictures {
    /// 64 x 48, turned a quarter (orientation 6), taken at 12.5 N 34.25 E with an invented camera.
    static let heic = Data(base64Encoded: "AAAAJGZ0eXBoZWljAAAAAG1pZjFNaVBybWlhZk1pSEJoZWljAAABw21ldGEAAAAAAAAAIWhkbHIAAAAAAAAAAHBpY3QAAAAAAAAAAAAAAAAAAAAAJGRpbmYAAAAcZHJlZgAAAAAAAAABAAAADHVybCAAAAABAAAADnBpdG0AAAAAAAEAAAA4aWluZgAAAAAAAgAAABVpbmZlAgAAAAABAABodmMxAAAAABVpbmZlAgAAAQACAABFeGlmAAAAABppcmVmAAAAAAAAAA5jZHNjAAIAAQABAAAA5mlwcnAAAADFaXBjbwAAABNjb2xybmNseAACAAIABoAAAAAMY2xsaQDLAEAAAAAUaXNwZQAAAAAAAABAAAAAMAAAAAlpcm90AwAAABBwaXhpAAAAAAMICAgAAABxaHZjQwEDcAAAALAAAAAAAB7wAPz9+PgAAAsDoAABABdAAQwB//8DcAAAAwCwAAADAAADAB5wJKEAAQAjQgEBA3AAAAMAsAAAAwAAAwAeoBQgQcGMTiHuRZVNwICBgCCiAAEACUQBwGKLIQFMkAAAABlpcG1hAAAAAAAAAAEAAQaBAgMFhoQAAAAsaWxvYwAAAABEAAACAAEAAAABAAACuQAAAKAAAgAAAAEAAAH3AAAAwgAAAAFtZGF0AAAAAAAAAXIAAAAGRXhpZgAATU0AKgAAAAgABAEPAAIAAAAJAAAAPgEQAAIAAAAJAAAASAESAAMAAAABAAYAAIglAAQAAAABAAAAUgAAAABJbnZlbnRlZAAAQ2FtZXJhIDEAAAAEAAEAAgAAAAJOAAAAAAIABQAAAAMAAACIAAMAAgAAAAJFAAAAAAQABQAAAAMAAACgAAAAAAAAAAwAAAABAAAAHgAAAAEAAAAAAAAAZAAAACIAAAABAAAADwAAAAEAAAAAAAAAZAAAAJwoAa+j1IDv+m0R3Bd6WMMIxhBDjv4xitXIri1uP4vYe4ZB8hdvO9hdkjTWPywHO/nBSUIoYuYzA/FRc5cTW4rX/KgWAgkFRArdIlzXpW/K//4E+azzvhznKEL0qEDz084X7MzPni1UuB0y+gBxOAMKs4p/yNGbrVJPznW70psQq+wJTl4K5sm5vn5UhlFAlBCUr7pl7Ck+UxxYung=")!
    static let pdf: Data = {
        let data = NSMutableData()
        var box = CGRect(x: 0, y: 0, width: 200, height: 100)
        let page = CGContext(consumer: CGDataConsumer(data: data)!, mediaBox: &box, nil)!
        page.beginPDFPage(nil)
        page.setFillColor(CGColor(red: 1, green: 0, blue: 0, alpha: 1))
        page.fill(box)
        page.endPDFPage()
        page.closePDF()
        return data as Data
    }()

    /// `noise` makes a PNG that does not get smaller.
    static func made(_ type: UTType, _ width: Int, _ height: Int, seeThrough: Bool = false, noise: Bool = false) -> Data {
        var pixels = [UInt8](repeating: seeThrough ? 0 : 200, count: width * height * 4)
        if noise {
            var x: UInt32 = 1
            for i in pixels.indices { x ^= x << 13; x ^= x >> 17; x ^= x << 5; pixels[i] = UInt8(truncatingIfNeeded: x) }
        }
        let space = CGColorSpace(name: CGColorSpace.sRGB)!
        let info: CGImageAlphaInfo = seeThrough ? .premultipliedLast : .noneSkipLast
        let image = pixels.withUnsafeMutableBytes {
            CGContext(data: $0.baseAddress, width: width, height: height, bitsPerComponent: 8, bytesPerRow: width * 4, space: space, bitmapInfo: info.rawValue)!.makeImage()!
        }
        let data = NSMutableData()
        let to = CGImageDestinationCreateWithData(data, type.identifier as CFString, 1, nil)!
        CGImageDestinationAddImage(to, image, [kCGImagePropertyGPSDictionary: [kCGImagePropertyGPSLatitude: 12.5, kCGImagePropertyGPSLatitudeRef: "N"]] as CFDictionary)
        CGImageDestinationFinalize(to)
        return data as Data
    }

    static func said(_ data: Data) -> (type: String, width: Int, height: Int, all: [CFString: Any]) {
        let source = CGImageSourceCreateWithData(data as CFData, nil)!
        let all = CGImageSourceCopyPropertiesAtIndex(source, 0, nil) as! [CFString: Any]
        return (CGImageSourceGetType(source)! as String, all[kCGImagePropertyPixelWidth] as! Int, all[kCGImagePropertyPixelHeight] as! Int, all)
    }
}

@Suite("a picked file made ready to send")
struct FilePreparationTests {
    @Test func aPhoneCamerasPhotoBecomesAnUprightJPEGThatSaysNothingOfWhereItWasTaken() throws {
        let before = Pictures.said(Pictures.heic)
        #expect(before.all[kCGImagePropertyGPSDictionary] != nil && before.all[kCGImagePropertyOrientation] as? Int == 6)

        let ready = try FilePreparation.prepare(Pictures.heic, named: "IMG_0001.HEIC")
        #expect(ready.name == "IMG_0001.jpg" && ready.mime == "image/jpeg" && ready.kind == .image)
        let after = Pictures.said(ready.bytes)
        #expect(after.type == "public.jpeg" && after.width == 48 && after.height == 64)
        #expect(after.all[kCGImagePropertyGPSDictionary] == nil)
        #expect([nil, 1].contains(after.all[kCGImagePropertyOrientation] as? Int))
        #expect(!String(decoding: ready.bytes, as: UTF8.self).contains("Invented"))
        #expect(ready.preview?.count == 64 * 64 * 4)
    }

    /// The computer refuses an image over 2000 pixels on its long side or 5 MB.
    @Test(arguments: [UTType.jpeg, .png])
    func aLargePhotoIsBroughtUnderTheComputersCaps(type: UTType) throws {
        let ready = try FilePreparation.prepare(Pictures.made(type, 2600, 1300, noise: type == .jpeg), named: "big.x")
        let after = Pictures.said(ready.bytes)
        #expect(after.width == 2000 && after.height == 1000)
        #expect(ready.bytes.count <= 5 * 1024 * 1024)
        #expect(after.all[kCGImagePropertyGPSDictionary] == nil)
    }

    @Test func aPNGStaysOneWhileItFitsAndIsAJPEGOnWhiteWhenItDoesNot() throws {
        let small = try FilePreparation.prepare(Pictures.made(.png, 40, 20, seeThrough: true), named: "shot.png")
        #expect(small.name == "shot.png" && small.mime == "image/png")
        #expect(Pictures.said(small.bytes).width == 40)

        let heavy = try FilePreparation.prepare(Pictures.made(.png, 1900, 1400, noise: true), named: "shot.png")
        #expect(heavy.name == "shot.jpg" && heavy.mime == "image/jpeg" && heavy.bytes.count <= 5 * 1024 * 1024)
    }

    @Test func aPDFGoesAsItIsWithItsFirstPageToDrawItBy() throws {
        let ready = try FilePreparation.prepare(Pictures.pdf, named: "spec.pdf")
        #expect(ready.bytes == Pictures.pdf && ready.mime == "application/pdf" && ready.kind == .pdf && ready.name == "spec.pdf")
        // The page is red all over.
        let pixels = try #require(ready.preview)
        #expect(pixels.count == 64 * 64 * 4)
        let middle = pixels.dropFirst((32 * 64 + 32) * 4).prefix(3)
        #expect(middle.first! > 200 && middle.dropFirst().allSatisfy { $0 < 90 })
    }

    @Test func anotherKindIsRefusedInOneSentence() {
        let kinds = [Pictures.made(.gif, 4, 4), Pictures.made(.tiff, 4, 4), Data("hello".utf8), Data(), Data("<svg xmlns='http://www.w3.org/2000/svg'/>".utf8)]
        for data in kinds {
            #expect(throws: FileRefusal(sentence: "notes.pdf cannot be sent. Photos (JPEG, PNG, WebP, HEIC) and PDFs can.")) { try FilePreparation.prepare(data, named: "notes.pdf") }
        }
    }

    @Test func whatIsOver20MBOrDamagedIsRefusedInOneSentence() {
        #expect(throws: FileRefusal(sentence: "film.pdf is over 20 MB.")) { try FilePreparation.prepare(Data("%PDF-1.7".utf8) + Data(count: 20 * 1024 * 1024), named: "film.pdf") }
        #expect(throws: FileRefusal.self) { try FilePreparation.prepare(Pictures.made(.png, 300, 300, noise: true).prefix(60), named: "cut.png") }
    }
}
