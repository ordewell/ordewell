@preconcurrency import AVFoundation
import SwiftUI
import UIKit

/// Scans the pairing code, takes the one to type in its place, or takes its link from the clipboard.
struct ScannerView: View {
    @Binding var path: [Route]
    @State private var access = AVCaptureDevice.authorizationStatus(for: .video)
    @Environment(\.openURL) private var openURL

    var body: some View {
        ScrollView {
            VStack(spacing: 20) {
                VStack(spacing: 6) {
                    Text("In Ordewell on your computer (ordewell.ai), open Settings > Phones, turn on Remote access, then Pair a phone.")
                    Text("Or run `ordewell pair` in a terminal.").font(.subheadline).foregroundStyle(.secondary)
                }
                .multilineTextAlignment(.center)
                // First where the camera cannot be used: it is then the way.
                if !canScan { Button { path.append(.typeCode) } label: { Text("Type the code").frame(maxWidth: .infinity) }.mainAction() }
                camera
                    .frame(maxWidth: .infinity, minHeight: canScan ? 320 : 160)
                    .background(Color(uiColor: .secondarySystemGroupedBackground))
                    .clipShape(RoundedRectangle(cornerRadius: 24, style: .continuous))
                if canScan { Button("Type a code") { path.append(.typeCode) }.otherAction() }
                // The system's own button: it reads the clipboard only when tapped, and asks nothing.
                PasteButton(payloadType: String.self) { links in
                    if let link = links.first { found(link) }
                }
                .labelStyle(.titleAndIcon)
                .buttonBorderShape(.capsule)
                .tint(Color(uiColor: .systemGray))
                Text("Copied the link instead? Paste it.").font(.footnote).foregroundStyle(.secondary)
            }
            .padding(20)
            .frame(maxWidth: 520)
            .frame(maxWidth: .infinity)
        }
        .scrollBounceBehavior(.basedOnSize)
        .onGround()
        .navigationTitle(canScan ? String(localized: "Scan the code") : String(localized: "Pair a computer"))
        .navigationBarTitleDisplayMode(.inline)
        .task {
            if access == .notDetermined {
                _ = await AVCaptureDevice.requestAccess(for: .video)
                access = AVCaptureDevice.authorizationStatus(for: .video)
            }
        }
    }

    /// True while the system still asks, too: the camera is the main way until it is refused.
    private var canScan: Bool {
        switch access {
        case .authorized: return AVCaptureDevice.default(for: .video) != nil
        case .notDetermined: return true
        default: return false
        }
    }

    @ViewBuilder
    private var camera: some View {
        switch access {
        case .authorized:
            if canScan {
                QRCameraView { found($0) }
            } else {
                noCamera(String(localized: "This device has no camera."))
            }
        case .notDetermined:
            ProgressView()
        default:
            noCamera(String(localized: "Ordewell may not use the camera.")) {
                Button("Open Settings") { if let url = URL(string: UIApplication.openSettingsURLString) { openURL(url) } }.otherAction()
            }
        }
    }

    private func noCamera(_ text: String, @ViewBuilder action: () -> some View = { EmptyView() }) -> some View {
        VStack(spacing: 14) {
            Image(systemName: "camera").font(.system(size: 36)).accessibilityHidden(true)
            Text(text).multilineTextAlignment(.center)
            action()
        }
        .foregroundStyle(.secondary)
        .padding(20)
    }

    private func found(_ code: String) {
        path = [.invite(code)]
    }
}

/// The camera preview, reporting the first QR code it reads.
private struct QRCameraView: UIViewControllerRepresentable {
    let onCode: (String) -> Void

    func makeUIViewController(context: Context) -> QRCameraController {
        QRCameraController(onCode: onCode)
    }

    func updateUIViewController(_ controller: QRCameraController, context: Context) {}
}

private final class QRCameraController: UIViewController, AVCaptureMetadataOutputObjectsDelegate {
    private let session = AVCaptureSession()
    private let onCode: (String) -> Void
    private var reported = false

    init(onCode: @escaping (String) -> Void) {
        self.onCode = onCode
        super.init(nibName: nil, bundle: nil)
    }

    required init?(coder: NSCoder) { nil }

    override func viewDidLoad() {
        super.viewDidLoad()
        guard let device = AVCaptureDevice.default(for: .video),
              let input = try? AVCaptureDeviceInput(device: device), session.canAddInput(input) else { return }
        session.addInput(input)
        let output = AVCaptureMetadataOutput()
        guard session.canAddOutput(output) else { return }
        session.addOutput(output)
        output.setMetadataObjectsDelegate(self, queue: .main)
        output.metadataObjectTypes = [.qr]
        let preview = AVCaptureVideoPreviewLayer(session: session)
        preview.videoGravity = .resizeAspectFill
        preview.frame = view.layer.bounds
        view.layer.addSublayer(preview)
    }

    override func viewDidLayoutSubviews() {
        super.viewDidLayoutSubviews()
        view.layer.sublayers?.first?.frame = view.layer.bounds
    }

    override func viewWillAppear(_ animated: Bool) {
        super.viewWillAppear(animated)
        let session = session
        DispatchQueue.global(qos: .userInitiated).async { session.startRunning() }
    }

    override func viewWillDisappear(_ animated: Bool) {
        super.viewWillDisappear(animated)
        let session = session
        DispatchQueue.global(qos: .userInitiated).async { session.stopRunning() }
    }

    nonisolated func metadataOutput(
        _ output: AVCaptureMetadataOutput, didOutput objects: [AVMetadataObject], from connection: AVCaptureConnection
    ) {
        let code = objects.lazy.compactMap { ($0 as? AVMetadataMachineReadableCodeObject)?.stringValue }.first
        guard let code else { return }
        // The delegate queue is the main queue.
        MainActor.assumeIsolated {
            guard !reported else { return }
            reported = true
            onCode(code)
        }
    }
}
