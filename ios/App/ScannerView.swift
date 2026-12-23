@preconcurrency import AVFoundation
import SwiftUI
import UIKit

/// Scans the pairing QR code, or takes the link pasted (the simulator has no camera).
struct ScannerView: View {
    @Binding var path: [Route]
    @State private var access = AVCaptureDevice.authorizationStatus(for: .video)
    @State private var pasted = ""

    var body: some View {
        VStack(spacing: 16) {
            camera
                .frame(maxWidth: .infinity)
                .frame(height: 320)
                .clipShape(RoundedRectangle(cornerRadius: 16))
            Text("Open Settings > Phones > Pair a phone in Ordewell on your computer, or run `ordewell pair`, and point the camera at the code.")
                .font(.callout)
                .foregroundStyle(.secondary)
            HStack {
                TextField("Or paste the ordewell://pair link", text: $pasted)
                    .textInputAutocapitalization(.never)
                    .autocorrectionDisabled()
                    .textFieldStyle(.roundedBorder)
                Button("Continue") { found(pasted) }
                    .disabled(pasted.isEmpty)
            }
            Spacer()
        }
        .padding()
        .navigationTitle("Scan the code")
        .navigationBarTitleDisplayMode(.inline)
        .task {
            if access == .notDetermined {
                _ = await AVCaptureDevice.requestAccess(for: .video)
                access = AVCaptureDevice.authorizationStatus(for: .video)
            }
        }
    }

    @ViewBuilder
    private var camera: some View {
        switch access {
        case .authorized:
            if AVCaptureDevice.default(for: .video) != nil {
                QRCameraView { found($0) }
            } else {
                unavailable("No camera", "This device has no camera. Paste the link instead.")
            }
        case .notDetermined:
            ProgressView()
        default:
            unavailable("Camera off", "Allow Ordewell to use the camera in Settings, or paste the link instead.")
        }
    }

    private func unavailable(_ title: String, _ detail: String) -> some View {
        ContentUnavailableView(title, systemImage: "camera", description: Text(detail))
            .background(.quaternary)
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
