import AppKit
import CoreGraphics
import CoreText
import Foundation

// studio-overlay: Fast native macOS CoreGraphics/CoreText overlay renderer for 9:16 Shorts/TikToks.
// Reads a JSON manifest and renders deduplicated transparent RGBA PNG frames + an ffconcat file.
// Usage: studio-overlay <manifest.json> <output_dir>

struct CaptionWord: Decodable {
    let text: String
    let start: Double
    let end: Double
    let color: String?
}

struct CaptionChunk: Decodable {
    let start: Double
    let end: Double
    let words: [CaptionWord]
}

struct HookBanner: Decodable {
    let text: String
    let start: Double
    let end: Double
    let bgColor: String?
    let textColor: String?
    let yRatio: Double?
    let fontSize: Double?
}

struct YearBadge: Decodable {
    let text: String
    let start: Double
    let end: Double
    let accentColor: String?
    let boxed: Bool?
}

struct Scoreboard: Decodable {
    let leftLabel: String
    let leftValue: String
    let leftColor: String?
    let rightLabel: String
    let rightValue: String
    let rightColor: String?
    let start: Double
    let end: Double
    let boxed: Bool?
}

struct StatCard: Decodable {
    let title: String
    let lines: [String]
    let start: Double
    let end: Double
    let accentColor: String?
    let yRatio: Double?
}

struct CaptionStyle: Decodable {
    let yRatio: Double?
    let fontSize: Double?
    let textColor: String?
    let activeColor: String?
    let strokeWidth: Double?
    let uppercase: Bool?
}

struct Manifest: Decodable {
    let width: Int
    let height: Int
    let duration: Double
    let captionStyle: CaptionStyle?
    let captions: [CaptionChunk]?
    let hooks: [HookBanner]?
    let yearBadges: [YearBadge]?
    let scoreboards: [Scoreboard]?
    let cards: [StatCard]?
}

struct StateKey: Hashable {
    let hookIdx: Int
    let yearIdx: Int
    let scoreIdx: Int
    let cardIdx: Int
    let chunkIdx: Int
    let activeWordIdx: Int
}

func parseHexColor(_ hex: String?, fallback: NSColor) -> NSColor {
    guard var s = hex?.trimmingCharacters(in: .whitespacesAndNewlines), !s.isEmpty else {
        return fallback
    }
    if s.hasPrefix("#") { s.removeFirst() }
    var val: UInt64 = 0
    guard Scanner(string: s).scanHexInt64(&val) else { return fallback }
    if s.count == 6 {
        let r = CGFloat((val >> 16) & 0xFF) / 255.0
        let g = CGFloat((val >> 8) & 0xFF) / 255.0
        let b = CGFloat(val & 0xFF) / 255.0
        return NSColor(srgbRed: r, green: g, blue: b, alpha: 1.0)
    } else if s.count == 8 {
        let r = CGFloat((val >> 24) & 0xFF) / 255.0
        let g = CGFloat((val >> 16) & 0xFF) / 255.0
        let b = CGFloat((val >> 8) & 0xFF) / 255.0
        let a = CGFloat(val & 0xFF) / 255.0
        return NSColor(srgbRed: r, green: g, blue: b, alpha: a)
    }
    return fallback
}

func boldFont(size: CGFloat) -> NSFont {
    let candidates = [
        "AvenirNext-Heavy",
        "Montserrat-Black",
        "HelveticaNeue-CondensedBlack",
        "Arial-Black",
        "Helvetica-Bold"
    ]
    for name in candidates {
        if let f = NSFont(name: name, size: size) { return f }
    }
    return NSFont.systemFont(ofSize: size, weight: .black)
}

func semiBoldFont(size: CGFloat) -> NSFont {
    let candidates = [
        "AvenirNext-Bold",
        "HelveticaNeue-Bold",
        "Helvetica-Bold"
    ]
    for name in candidates {
        if let f = NSFont(name: name, size: size) { return f }
    }
    return NSFont.systemFont(ofSize: size, weight: .bold)
}

func drawRoundedRect(ctx: CGContext, rect: CGRect, radius: CGFloat, fill: NSColor, stroke: NSColor? = nil, lineWidth: CGFloat = 0) {
    let path = CGPath(roundedRect: rect, cornerWidth: radius, cornerHeight: radius, transform: nil)
    ctx.saveGState()
    ctx.addPath(path)
    ctx.setFillColor(fill.cgColor)
    ctx.fillPath()
    if let stroke = stroke, lineWidth > 0 {
        ctx.addPath(path)
        ctx.setStrokeColor(stroke.cgColor)
        ctx.setLineWidth(lineWidth)
        ctx.strokePath()
    }
    ctx.restoreGState()
}

func drawOutlinedText(
    _ text: String,
    font: NSFont,
    fillColor: NSColor,
    strokeColor: NSColor = NSColor.black,
    strokeWidth: CGFloat = 10.0,
    centerX: CGFloat,
    centerY: CGFloat,
    maxWidth: CGFloat
) {
    let para = NSMutableParagraphStyle()
    para.alignment = .center
    para.lineBreakMode = .byWordWrapping

    let shadow = NSShadow()
    shadow.shadowColor = NSColor(srgbRed: 0, green: 0, blue: 0, alpha: 0.75)
    shadow.shadowOffset = NSSize(width: 0, height: -4)
    shadow.shadowBlurRadius = 8

    let measureAttrs: [NSAttributedString.Key: Any] = [
        .font: font,
        .paragraphStyle: para
    ]
    let bounds = (text as NSString).boundingRect(
        with: NSSize(width: maxWidth, height: 600),
        options: [.usesLineFragmentOrigin, .usesFontLeading],
        attributes: measureAttrs
    )
    let drawRect = NSRect(
        x: centerX - maxWidth / 2.0,
        y: centerY - bounds.height / 2.0,
        width: maxWidth,
        height: bounds.height + 16
    )

    let strokeAttrs: [NSAttributedString.Key: Any] = [
        .font: font,
        .paragraphStyle: para,
        .strokeColor: strokeColor,
        .strokeWidth: strokeWidth,
        .shadow: shadow
    ]
    (text as NSString).draw(with: drawRect, options: [.usesLineFragmentOrigin, .usesFontLeading], attributes: strokeAttrs)

    let fillAttrs: [NSAttributedString.Key: Any] = [
        .font: font,
        .paragraphStyle: para,
        .foregroundColor: fillColor
    ]
    (text as NSString).draw(with: drawRect, options: [.usesLineFragmentOrigin, .usesFontLeading], attributes: fillAttrs)
}

func drawCaptionChunk(
    chunk: CaptionChunk,
    activeWordIdx: Int,
    style: CaptionStyle?,
    width: CGFloat,
    height: CGFloat
) {
    let uppercase = style?.uppercase ?? true
    let baseSize = CGFloat(style?.fontSize ?? Double(width) * 0.068)
    let yRatio = CGFloat(style?.yRatio ?? 0.67)
    let defaultFill = parseHexColor(style?.textColor, fallback: .white)
    let activeFill = parseHexColor(style?.activeColor, fallback: parseHexColor("#FFE600", fallback: .yellow))
    let strokeW = CGFloat(style?.strokeWidth ?? 14.0)

    let para = NSMutableParagraphStyle()
    para.alignment = .center
    para.lineBreakMode = .byWordWrapping

    let shadow = NSShadow()
    shadow.shadowColor = NSColor(srgbRed: 0, green: 0, blue: 0, alpha: 0.85)
    shadow.shadowOffset = NSSize(width: 0, height: -5)
    shadow.shadowBlurRadius = 10

    let strokeStr = NSMutableAttributedString()
    let fillStr = NSMutableAttributedString()

    for (i, w) in chunk.words.enumerated() {
        let token = (i > 0 ? " " : "") + (uppercase ? w.text.uppercased() : w.text)
        let isActive = (i == activeWordIdx)
        let fontSize = isActive ? baseSize * 1.12 : baseSize
        let font = boldFont(size: fontSize)
        let wordColor: NSColor
        if let customHex = w.color {
            wordColor = parseHexColor(customHex, fallback: isActive ? activeFill : defaultFill)
        } else {
            wordColor = isActive ? activeFill : defaultFill
        }

        strokeStr.append(NSAttributedString(string: token, attributes: [
            .font: font,
            .paragraphStyle: para,
            .strokeColor: NSColor.black,
            .strokeWidth: strokeW,
            .shadow: shadow
        ]))
        fillStr.append(NSAttributedString(string: token, attributes: [
            .font: font,
            .paragraphStyle: para,
            .foregroundColor: wordColor
        ]))
    }

    let maxW = width * 0.84
    let measured = fillStr.boundingRect(with: NSSize(width: maxW, height: 500), options: [.usesLineFragmentOrigin, .usesFontLeading])
    let rect = NSRect(
        x: (width - maxW) / 2.0,
        y: height * yRatio - measured.height / 2.0,
        width: maxW,
        height: measured.height + 24
    )

    strokeStr.draw(with: rect, options: [.usesLineFragmentOrigin, .usesFontLeading])
    fillStr.draw(with: rect, options: [.usesLineFragmentOrigin, .usesFontLeading])
}

func renderFrame(manifest: Manifest, key: StateKey, outPath: String) throws {
    let w = manifest.width
    let h = manifest.height
    let wf = CGFloat(w)
    let hf = CGFloat(h)

    guard let rep = NSBitmapImageRep(
        bitmapDataPlanes: nil,
        pixelsWide: w,
        pixelsHigh: h,
        bitsPerSample: 8,
        samplesPerPixel: 4,
        hasAlpha: true,
        isPlanar: false,
        colorSpaceName: .deviceRGB,
        bytesPerRow: w * 4,
        bitsPerPixel: 32
    ) else {
        throw NSError(domain: "studio-overlay", code: 1, userInfo: [NSLocalizedDescriptionKey: "Failed to allocate bitmap"])
    }

    guard let nsCtx = NSGraphicsContext(bitmapImageRep: rep) else {
        throw NSError(domain: "studio-overlay", code: 2, userInfo: [NSLocalizedDescriptionKey: "Failed to create graphics context"])
    }

    NSGraphicsContext.saveGraphicsState()
    let rawCtx = nsCtx.cgContext
    rawCtx.translateBy(x: 0, y: hf)
    rawCtx.scaleBy(x: 1.0, y: -1.0)
    let flippedCtx = NSGraphicsContext(cgContext: rawCtx, flipped: true)
    NSGraphicsContext.current = flippedCtx
    let ctx = flippedCtx.cgContext
    ctx.setShouldAntialias(true)
    ctx.setAllowsAntialiasing(true)
    ctx.clear(CGRect(x: 0, y: 0, width: wf, height: hf))

    // 1. Year / Era Stamp (clean outlined typography by default; optional dark pill if boxed=true)
    if key.yearIdx >= 0, let badges = manifest.yearBadges, key.yearIdx < badges.count {
        let b = badges[key.yearIdx]
        let font = boldFont(size: wf * 0.044)
        let label = b.text.uppercased()
        let accent = parseHexColor(b.accentColor, fallback: parseHexColor("#FACC15", fallback: .yellow))
        if b.boxed == true {
            let sz = (label as NSString).size(withAttributes: [.font: font])
            let padX: CGFloat = wf * 0.032
            let padY: CGFloat = wf * 0.016
            let pillW = sz.width + padX * 2
            let pillH = sz.height + padY * 2
            let pillX = wf * 0.055
            let pillY = hf * 0.135
            drawRoundedRect(
                ctx: ctx,
                rect: CGRect(x: pillX, y: pillY, width: pillW, height: pillH),
                radius: pillH / 2.0,
                fill: NSColor(srgbRed: 0.05, green: 0.06, blue: 0.09, alpha: 0.80),
                stroke: accent,
                lineWidth: 4.0
            )
            let para = NSMutableParagraphStyle()
            para.alignment = .center
            (label as NSString).draw(
                in: NSRect(x: pillX, y: pillY + (pillH - sz.height) / 2.0 - 1, width: pillW, height: sz.height + 4),
                withAttributes: [.font: font, .foregroundColor: NSColor.white, .paragraphStyle: para]
            )
        } else {
            drawOutlinedText(
                label,
                font: font,
                fillColor: accent,
                strokeColor: .black,
                strokeWidth: 11.0,
                centerX: wf / 2.0,
                centerY: hf * 0.135,
                maxWidth: wf * 0.80
            )
        }
    }

    // 2. Scoreboard (clean borderless outlined counter by default; optional dark bar if boxed=true)
    if key.scoreIdx >= 0, let scores = manifest.scoreboards, key.scoreIdx < scores.count {
        let sc = scores[key.scoreIdx]
        let leftColor = parseHexColor(sc.leftColor, fallback: parseHexColor("#38BDF8", fallback: .cyan))
        let rightColor = parseHexColor(sc.rightColor, fallback: parseHexColor("#F87171", fallback: .red))

        if sc.boxed == true {
            let barW = wf * 0.84
            let barH = hf * 0.056
            let barX = (wf - barW) / 2.0
            let barY = (key.yearIdx >= 0) ? hf * 0.195 : hf * 0.145
            drawRoundedRect(
                ctx: ctx,
                rect: CGRect(x: barX, y: barY, width: barW, height: barH),
                radius: 20,
                fill: NSColor(srgbRed: 0.05, green: 0.06, blue: 0.09, alpha: 0.84),
                stroke: NSColor(srgbRed: 1, green: 1, blue: 1, alpha: 0.25),
                lineWidth: 3
            )
            drawRoundedRect(ctx: ctx, rect: CGRect(x: barX + 10, y: barY + 12, width: 12, height: barH - 24), radius: 6, fill: leftColor)
            drawRoundedRect(ctx: ctx, rect: CGRect(x: barX + barW - 22, y: barY + 12, width: 12, height: barH - 24), radius: 6, fill: rightColor)
            let lblFont = semiBoldFont(size: wf * 0.025)
            let valFont = boldFont(size: wf * 0.040)
            let leftPara = NSMutableParagraphStyle(); leftPara.alignment = .left
            let rightPara = NSMutableParagraphStyle(); rightPara.alignment = .right
            let leftAttr = NSMutableAttributedString(string: "\(sc.leftLabel.uppercased())  ", attributes: [.font: lblFont, .foregroundColor: leftColor, .paragraphStyle: leftPara])
            leftAttr.append(NSAttributedString(string: sc.leftValue, attributes: [.font: valFont, .foregroundColor: NSColor.white, .paragraphStyle: leftPara]))
            let lSize = leftAttr.size()
            leftAttr.draw(in: NSRect(x: barX + 34, y: barY + (barH - lSize.height) / 2.0, width: barW / 2.0 - 48, height: lSize.height + 4))
            let rightAttr = NSMutableAttributedString(string: sc.rightValue, attributes: [.font: valFont, .foregroundColor: NSColor.white, .paragraphStyle: rightPara])
            rightAttr.append(NSAttributedString(string: "  \(sc.rightLabel.uppercased())", attributes: [.font: lblFont, .foregroundColor: rightColor, .paragraphStyle: rightPara]))
            let rSize = rightAttr.size()
            rightAttr.draw(in: NSRect(x: wf / 2.0 + 14, y: barY + (barH - rSize.height) / 2.0, width: barW / 2.0 - 48, height: rSize.height + 4))
        } else {
            let yPos = (key.yearIdx >= 0) ? hf * 0.176 : hf * 0.140
            let lblFont = boldFont(size: wf * 0.032)
            let valFont = boldFont(size: wf * 0.042)
            let para = NSMutableParagraphStyle(); para.alignment = .center
            let shadow = NSShadow()
            shadow.shadowColor = NSColor(srgbRed: 0, green: 0, blue: 0, alpha: 0.85)
            shadow.shadowOffset = NSSize(width: 0, height: -4)
            shadow.shadowBlurRadius = 8

            let strokeStr = NSMutableAttributedString()
            let fillStr = NSMutableAttributedString()
            let parts: [(String, NSFont, NSColor)] = [
                ("\(sc.leftLabel.uppercased()) ", lblFont, leftColor),
                ("\(sc.leftValue)", valFont, .white),
                ("   •   ", lblFont, NSColor(srgbRed: 1, green: 1, blue: 1, alpha: 0.65)),
                ("\(sc.rightLabel.uppercased()) ", lblFont, rightColor),
                ("\(sc.rightValue)", valFont, .white)
            ]
            for (txt, f, col) in parts {
                strokeStr.append(NSAttributedString(string: txt, attributes: [.font: f, .paragraphStyle: para, .strokeColor: NSColor.black, .strokeWidth: 11.0, .shadow: shadow]))
                fillStr.append(NSAttributedString(string: txt, attributes: [.font: f, .paragraphStyle: para, .foregroundColor: col]))
            }
            let maxW = wf * 0.90
            let measured = fillStr.boundingRect(with: NSSize(width: maxW, height: 200), options: [.usesLineFragmentOrigin, .usesFontLeading])
            let rect = NSRect(x: (wf - maxW) / 2.0, y: yPos - measured.height / 2.0, width: maxW, height: measured.height + 16)
            strokeStr.draw(with: rect, options: [.usesLineFragmentOrigin, .usesFontLeading])
            fillStr.draw(with: rect, options: [.usesLineFragmentOrigin, .usesFontLeading])
        }
    }

    // 3. Hook Headline Banner (upper-middle safe zone)
    if key.hookIdx >= 0, let hooks = manifest.hooks, key.hookIdx < hooks.count {
        let hk = hooks[key.hookIdx]
        let font = boldFont(size: CGFloat(hk.fontSize ?? Double(wf) * 0.064))
        let defaultHookY: Double = (key.scoreIdx >= 0) ? 0.315 : 0.27
        let yCenter = hf * CGFloat(hk.yRatio ?? defaultHookY)
        let text = hk.text.uppercased()
        let maxW = wf * 0.84

        let para = NSMutableParagraphStyle()
        para.alignment = .center
        para.lineBreakMode = .byWordWrapping
        let bounds = (text as NSString).boundingRect(with: NSSize(width: maxW, height: 420), options: [.usesLineFragmentOrigin, .usesFontLeading], attributes: [.font: font, .paragraphStyle: para])

        if let bgHex = hk.bgColor, !bgHex.isEmpty {
            let padX: CGFloat = 34
            let padY: CGFloat = 18
            let boxW = min(maxW + padX, bounds.width + padX * 2)
            let boxH = bounds.height + padY * 2
            drawRoundedRect(
                ctx: ctx,
                rect: CGRect(x: (wf - boxW) / 2.0, y: yCenter - boxH / 2.0, width: boxW, height: boxH),
                radius: 24,
                fill: parseHexColor(bgHex, fallback: NSColor(srgbRed: 0, green: 0, blue: 0, alpha: 0.78)),
                stroke: NSColor(srgbRed: 1, green: 1, blue: 1, alpha: 0.22),
                lineWidth: 3
            )
        }
        drawOutlinedText(
            text,
            font: font,
            fillColor: parseHexColor(hk.textColor, fallback: .white),
            strokeColor: .black,
            strokeWidth: 13.0,
            centerX: wf / 2.0,
            centerY: yCenter,
            maxWidth: maxW
        )
    }

    // 4. Stat Receipt / Callout Card (1-1.5s readable stat flash)
    if key.cardIdx >= 0, let cards = manifest.cards, key.cardIdx < cards.count {
        let c = cards[key.cardIdx]
        let accent = parseHexColor(c.accentColor, fallback: parseHexColor("#FACC15", fallback: .yellow))
        let titleFont = boldFont(size: wf * 0.044)
        let lineFont = semiBoldFont(size: wf * 0.034)
        let cardW = wf * 0.72
        let lineH = wf * 0.048
        let cardH = wf * 0.095 + CGFloat(c.lines.count) * lineH + wf * 0.03
        let cardX = (wf - cardW) / 2.0
        let cardY = hf * CGFloat(c.yRatio ?? 0.44) - cardH / 2.0

        drawRoundedRect(
            ctx: ctx,
            rect: CGRect(x: cardX, y: cardY, width: cardW, height: cardH),
            radius: 26,
            fill: NSColor(srgbRed: 0.06, green: 0.07, blue: 0.11, alpha: 0.90),
            stroke: accent,
            lineWidth: 5
        )

        let para = NSMutableParagraphStyle()
        para.alignment = .center
        (c.title.uppercased() as NSString).draw(
            in: NSRect(x: cardX + 20, y: cardY + 20, width: cardW - 40, height: wf * 0.06),
            withAttributes: [.font: titleFont, .foregroundColor: accent, .paragraphStyle: para]
        )

        var curY = cardY + wf * 0.088
        for line in c.lines {
            (line as NSString).draw(
                in: NSRect(x: cardX + 24, y: curY, width: cardW - 48, height: lineH),
                withAttributes: [.font: lineFont, .foregroundColor: NSColor.white, .paragraphStyle: para]
            )
            curY += lineH
        }
    }

    // 5. Dynamic Word-Synced Captions (safe center-lower zone, y ~ 67%)
    if key.chunkIdx >= 0, let chunks = manifest.captions, key.chunkIdx < chunks.count {
        drawCaptionChunk(
            chunk: chunks[key.chunkIdx],
            activeWordIdx: key.activeWordIdx,
            style: manifest.captionStyle,
            width: wf,
            height: hf
        )
    }

    NSGraphicsContext.restoreGraphicsState()

    guard let pngData = rep.representation(using: .png, properties: [:]) else {
        throw NSError(domain: "studio-overlay", code: 3, userInfo: [NSLocalizedDescriptionKey: "Failed to encode PNG"])
    }
    try pngData.write(to: URL(fileURLWithPath: outPath))
}

func activeIndex<T>(_ list: [T]?, t: Double, range: (T) -> (Double, Double)) -> Int {
    guard let list = list else { return -1 }
    for (i, item) in list.enumerated() {
        let (s, e) = range(item)
        if t >= s && t < e { return i }
    }
    return -1
}

func run() throws {
    let args = CommandLine.arguments
    guard args.count >= 3 else {
        fputs("Usage: studio-overlay <manifest.json> <output_dir>\n", stderr)
        exit(2)
    }
    let manifestPath = args[1]
    let outDir = args[2]
    try FileManager.default.createDirectory(atPath: outDir, withIntermediateDirectories: true)

    let data = try Data(contentsOf: URL(fileURLWithPath: manifestPath))
    let manifest = try JSONDecoder().decode(Manifest.self, from: data)
    let dur = max(0.05, manifest.duration)

    var times: [Double] = [0.0, dur]
    func addTime(_ t: Double) {
        times.append(min(max(t, 0.0), dur))
    }
    manifest.hooks?.forEach { addTime($0.start); addTime($0.end) }
    manifest.yearBadges?.forEach { addTime($0.start); addTime($0.end) }
    manifest.scoreboards?.forEach { addTime($0.start); addTime($0.end) }
    manifest.cards?.forEach { addTime($0.start); addTime($0.end) }
    manifest.captions?.forEach { ch in
        addTime(ch.start)
        addTime(ch.end)
        ch.words.forEach { addTime($0.start); addTime($0.end) }
    }

    times.sort()
    var uniqueTimes: [Double] = []
    for t in times {
        if let last = uniqueTimes.last, abs(t - last) < 0.008 { continue }
        uniqueTimes.append(t)
    }
    if uniqueTimes.last != dur { uniqueTimes.append(dur) }

    var segments: [(key: StateKey, duration: Double)] = []
    var uniqueKeys: [StateKey] = []
    var keyToIndex: [StateKey: Int] = [:]

    for i in 0..<(uniqueTimes.count - 1) {
        let t0 = uniqueTimes[i]
        let t1 = uniqueTimes[i + 1]
        let segDur = t1 - t0
        if segDur < 0.005 { continue }
        let mid = (t0 + t1) / 2.0

        let hIdx = activeIndex(manifest.hooks, t: mid) { ($0.start, $0.end) }
        let yIdx = activeIndex(manifest.yearBadges, t: mid) { ($0.start, $0.end) }
        let sIdx = activeIndex(manifest.scoreboards, t: mid) { ($0.start, $0.end) }
        let cIdx = activeIndex(manifest.cards, t: mid) { ($0.start, $0.end) }
        let chIdx = activeIndex(manifest.captions, t: mid) { ($0.start, $0.end) }
        var wIdx = -1
        if chIdx >= 0, let chunk = manifest.captions?[chIdx] {
            wIdx = activeIndex(chunk.words, t: mid) { ($0.start, $0.end) }
            if wIdx == -1 {
                for (j, w) in chunk.words.enumerated() {
                    if mid >= w.start { wIdx = j }
                }
            }
        }

        let key = StateKey(hookIdx: hIdx, yearIdx: yIdx, scoreIdx: sIdx, cardIdx: cIdx, chunkIdx: chIdx, activeWordIdx: wIdx)
        if let last = segments.last, last.key == key {
            segments[segments.count - 1].duration += segDur
        } else {
            segments.append((key, segDur))
        }
        if keyToIndex[key] == nil {
            keyToIndex[key] = uniqueKeys.count
            uniqueKeys.append(key)
        }
    }

    let lock = NSLock()
    var renderError: Error? = nil
    DispatchQueue.concurrentPerform(iterations: uniqueKeys.count) { idx in
        if lock.withLock({ renderError != nil }) { return }
        let file = String(format: "%@/state_%04d.png", outDir, idx)
        do {
            try renderFrame(manifest: manifest, key: uniqueKeys[idx], outPath: file)
        } catch {
            lock.withLock { if renderError == nil { renderError = error } }
        }
    }
    if let err = renderError { throw err }

    var concat = "ffconcat version 1.0\n"
    var lastFile = ""
    for seg in segments {
        let idx = keyToIndex[seg.key]!
        let file = String(format: "%@/state_%04d.png", outDir, idx)
        let escaped = file.replacingOccurrences(of: "'", with: "'\\''")
        concat += "file '\(escaped)'\n"
        concat += String(format: "duration %.4f\n", seg.duration)
        lastFile = escaped
    }
    if !lastFile.isEmpty {
        concat += "file '\(lastFile)'\n"
    }

    let concatPath = "\(outDir)/overlay.ffconcat"
    try concat.write(toFile: concatPath, atomically: true, encoding: .utf8)

    let summary: [String: Any] = [
        "concat_file": concatPath,
        "unique_frames": uniqueKeys.count,
        "segments": segments.count,
        "duration": dur
    ]
    let outJson = try JSONSerialization.data(withJSONObject: summary)
    FileHandle.standardOutput.write(outJson)
    FileHandle.standardOutput.write(Data([0x0A]))
}

do {
    try run()
} catch {
    fputs("studio-overlay error: \(error.localizedDescription)\n", stderr)
    exit(1)
}
