import CoreGraphics
import CoreImage
import Foundation
import ImageIO
import UniformTypeIdentifiers

// Input and output live in the Hub's private temporary directory. Never copy
// source properties to the destination: this strips EXIF, GPS, XMP and ICC.
func fail(_ reason: String) -> Never {
    FileHandle.standardError.write(Data((reason + "\n").utf8))
    exit(1)
}

guard CommandLine.arguments.count == 3 else { fail("usage: room-image-normalize input output") }
let input = URL(fileURLWithPath: CommandLine.arguments[1])
let output = URL(fileURLWithPath: CommandLine.arguments[2])
guard let source = CGImageSourceCreateWithURL(input as CFURL, [kCGImageSourceShouldCache: false] as CFDictionary),
      let sourceType = CGImageSourceGetType(source) as String? else { fail("cannot decode image") }
let allowed = [UTType.png.identifier, UTType.jpeg.identifier, UTType.webP.identifier]
guard allowed.contains(sourceType) else { fail("unsupported image format") }
guard CGImageSourceGetCount(source) == 1 else { fail("animated or multi-frame images are unsupported") }
guard let properties = CGImageSourceCopyPropertiesAtIndex(source, 0, nil) as? [CFString: Any],
      let width = properties[kCGImagePropertyPixelWidth] as? Int,
      let height = properties[kCGImagePropertyPixelHeight] as? Int,
      width > 0, height > 0, width <= 8000, height <= 8000,
      Int64(width) * Int64(height) <= 20_000_000 else { fail("image pixel limit exceeded") }
let orientation = (properties[kCGImagePropertyOrientation] as? Int) ?? 1
guard orientation >= 1 && orientation <= 8 else { fail("invalid image orientation") }
guard let decoded = CGImageSourceCreateImageAtIndex(source, 0, nil) else { fail("image decode failed") }
let ci = CIImage(cgImage: decoded).oriented(forExifOrientation: Int32(orientation))
let context = CIContext(options: [.useSoftwareRenderer: false])
guard let normalized = context.createCGImage(ci, from: ci.extent) else { fail("image orientation failed") }
let hasAlpha = decoded.alphaInfo != .none && decoded.alphaInfo != .noneSkipFirst && decoded.alphaInfo != .noneSkipLast
let outputType = (sourceType == UTType.jpeg.identifier && !hasAlpha) ? UTType.jpeg : UTType.png
_ = umask(0o077)
guard let destination = CGImageDestinationCreateWithURL(output as CFURL, outputType.identifier as CFString, 1, nil) else {
    fail("cannot create output")
}
let options: [CFString: Any] = outputType == .jpeg ? [kCGImageDestinationLossyCompressionQuality: 0.86] : [:]
CGImageDestinationAddImage(destination, normalized, options as CFDictionary)
guard CGImageDestinationFinalize(destination) else { fail("image encode failed") }
if outputType == .jpeg {
    // ImageIO can synthesize an EXIF segment even when source properties are not copied.
    // Keep only image-coding segments before SOS; APPn and COM can carry location or identity.
    guard let data = try? Data(contentsOf: output), data.count > 4,
          data[0] == 0xff, data[1] == 0xd8 else { fail("encoded JPEG is invalid") }
    var clean = Data([0xff, 0xd8])
    var cursor = 2
    var foundScan = false
    while cursor + 4 <= data.count {
        guard data[cursor] == 0xff else { fail("encoded JPEG marker is invalid") }
        let marker = data[cursor + 1]
        guard marker != 0x00 && marker != 0xff else { fail("encoded JPEG marker is invalid") }
        if marker == 0xda {
            clean.append(contentsOf: data[cursor...])
            foundScan = true
            break
        }
        let length = Int(data[cursor + 2]) * 256 + Int(data[cursor + 3])
        guard length >= 2, cursor + 2 + length <= data.count else { fail("encoded JPEG segment is invalid") }
        if !(marker >= 0xe0 && marker <= 0xef) && marker != 0xfe {
            clean.append(contentsOf: data[cursor..<(cursor + 2 + length)])
        }
        cursor += 2 + length
    }
    guard foundScan else { fail("encoded JPEG scan is missing") }
    do { try clean.write(to: output, options: .atomic) } catch { fail("metadata removal failed") }
} else {
    // Keep the encoded pixels and transparency; omit every ancillary chunk that
    // could contain source text, EXIF, GPS, profiles or timestamps.
    guard let data = try? Data(contentsOf: output), data.count >= 20,
          data.prefix(8) == Data([137, 80, 78, 71, 13, 10, 26, 10]) else { fail("encoded PNG is invalid") }
    var clean = Data(data.prefix(8))
    var cursor = 8
    var foundEnd = false
    while cursor + 12 <= data.count {
        let length = Int(data[cursor]) * 16_777_216 + Int(data[cursor + 1]) * 65_536
            + Int(data[cursor + 2]) * 256 + Int(data[cursor + 3])
        guard length <= data.count - cursor - 12 else { fail("encoded PNG chunk is invalid") }
        let kind = String(data: data[(cursor + 4)..<(cursor + 8)], encoding: .ascii) ?? ""
        guard kind.count == 4 else { fail("encoded PNG chunk type is invalid") }
        if let first = kind.utf8.first, first >= 65 && first <= 90 || kind == "tRNS" {
            clean.append(contentsOf: data[cursor..<(cursor + 12 + length)])
        }
        cursor += 12 + length
        if kind == "IEND" { foundEnd = true; break }
    }
    guard foundEnd else { fail("encoded PNG end is missing") }
    do { try clean.write(to: output, options: .atomic) } catch { fail("metadata removal failed") }
}
_ = chmod(output.path, 0o600)
let meta = ["mimeType": outputType == .jpeg ? "image/jpeg" : "image/png",
            "width": String(normalized.width), "height": String(normalized.height)]
let encoded = try! JSONSerialization.data(withJSONObject: meta)
FileHandle.standardOutput.write(encoded)
