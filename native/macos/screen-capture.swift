// ScreenCaptureKit 无光标屏幕采集器（macOS 12.3+）。
// 输出 MJPEG 流到 stdout：每个 JPEG 帧以 multipart boundary 分隔，
// 由主进程包装成本地 HTTP 流，渲染进程用 video.captureStream() 取视频轨给 WebRTC。
// 关键：SCStreamConfiguration.showsCursor=false 让 Chromium 采集链路之外的原生采集
// 从源头不合成光标，彻底绕开 getDisplayMedia 把光标叠进视频帧的问题。
import Foundation
import ScreenCaptureKit
import CoreMedia
import CoreVideo
import ImageIO
import UniformTypeIdentifiers

// 每帧回调：把 CVPixelBuffer 转 JPEG 写 stdout。CIContext / ImageIO 目标复用，
// 避免 30fps 下反复分配导致 GC 抖动。
final class FrameSink: NSObject, SCStreamOutput {
    private let stdout = FileHandle.standardOutput
    private let ciContext = CIContext()
    private let jpegType = "public.jpeg" as CFString
    private let boundary = "--mwfhframe\r\nContent-Type: image/jpeg\r\nContent-Length: "
    private var lastEmit: CFTimeInterval = 0
    private let minInterval: CFTimeInterval

    init(fps: Int32) {
        self.minInterval = 1.0 / Double(max(1, fps))
    }

    func stream(_ stream: SCStream,
                didOutputSampleBuffer sampleBuffer: CMSampleBuffer,
                of outputType: SCStreamOutputType) {
        guard outputType == .screen,
              let pixel = CMSampleBufferGetImageBuffer(sampleBuffer) else { return }
        let now = CFAbsoluteTimeGetCurrent()
        if now - lastEmit < minInterval { return }
        lastEmit = now

        let image = CIImage(cvPixelBuffer: pixel)
        guard let cg = ciContext.createCGImage(image, from: image.extent) else { return }
        let data = NSMutableData()
        guard let dest = CGImageDestinationCreateWithData(
            data as CFMutableData, jpegType, 1, nil) else { return }
        CGImageDestinationAddImage(
            dest, cg, [kCGImageDestinationLossyCompressionQuality: 0.82] as CFDictionary)
        guard CGImageDestinationFinalize(dest), data.length > 0 else { return }

        var header = Data(boundary.utf8)
        header.append(contentsOf: String(data.length).utf8)
        header.append(contentsOf: "\r\n\r\n".utf8)
        stdout.write(header)
        stdout.write(data as Data)
        stdout.write(Data("\r\n".utf8))
    }
}

@main
struct ScreenCapture {
    static func main() async {
        let args = CommandLine.arguments
        let fps = args.count > 1 ? Int32(args[1]) ?? 30 : 30
        let width = args.count > 2 ? Int32(args[2]) ?? 0 : 0
        let height = args.count > 3 ? Int32(args[3]) ?? 0 : 0

        do {
            let content = try await SCShareableContent.excludingDesktopWindows(
                false, onScreenWindowsOnly: true)
            guard let display = content.displays.first else {
                FileHandle.standardError.write(Data("NO_DISPLAY\n".utf8))
                exit(2)
            }
            let filter = SCContentFilter(
                display: display, excludingApplications: [], exceptingWindows: [])
            let config = SCStreamConfiguration()
            config.width = width > 0 ? Int(width) : Int(display.width)
            config.height = height > 0 ? Int(height) : Int(display.height)
            config.minimumFrameInterval = CMTime(value: 1, timescale: fps)
            config.pixelFormat = kCVPixelFormatType_32BGRA
            // 核心：从采集源头不画光标，getDisplayMedia 无此开关，只能走原生 SCK。
            config.showsCursor = false

            let sink = FrameSink(fps: fps)
            let stream = SCStream(filter: filter, configuration: config, delegate: nil)
            try stream.addStreamOutput(
                sink, type: .screen, sampleHandlerQueue: .global(qos: .userInitiated))
            try await stream.startCapture()
            FileHandle.standardError.write(Data("READY \(config.width)x\(config.height)@\(fps)\n".utf8))

            // 保持 stream 存活直到进程被终止；主进程退出时子进程随之结束。
            while true {
                try await Task.sleep(nanoseconds: 3600_000_000_000)
            }
        } catch {
            FileHandle.standardError.write(Data("ERROR: \(error)\n".utf8))
            exit(3)
        }
    }
}
