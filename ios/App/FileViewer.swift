import OrdewellKit
import PDFKit
import SwiftUI

/// A photo or PDF of a message, over its session: made larger with two fingers, shared or saved from the share button, and
/// closed with Done or a swipe down. The system's own viewer (Quick Look) takes a file on the disk, and this one is never there.
struct FileViewer: View {
    @ObservedObject var file: OpenedFile
    @EnvironmentObject private var lock: AppLock
    @Environment(\.dismiss) private var dismiss

    var body: some View {
        NavigationStack {
            Group {
                switch file.state {
                case .coming: ProgressView("Opening…").frame(maxWidth: .infinity, maxHeight: .infinity)
                case .picture(let image): PictureView(image: image, name: file.name).ignoresSafeArea(edges: .bottom)
                case .pdf(let data): PDFPages(data: data).ignoresSafeArea(edges: .bottom)
                case .failed(let sentence, let again):
                    Notice(String(localized: "This file cannot be shown"), symbol: "doc.questionmark", text: sentence) {
                        if again { Button("Try again") { file.read() }.mainAction() }
                    }
                }
            }
            .onGround()
            .navigationTitle(file.name)
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("Done") { dismiss() } }
                if let whole = file.whole {
                    ToolbarItem(placement: .primaryAction) { ShareLink(item: SharedFile(whole: whole), preview: SharePreview(whole.name)) }
                }
            }
        }
        // The app's own cover is under this.
        .overlay { if lock.isCovered { CoverView() } }
        .onAppear { file.show() }
        .onDisappear { file.close() }
    }
}

/// As it was sent, under its own name. It is handed on only when the person says where.
private struct SharedFile: Transferable {
    let whole: OpenedFile.Whole

    static var transferRepresentation: some TransferRepresentation {
        DataRepresentation(exportedContentType: .pdf) { $0.whole.data }.exportingCondition { $0.whole.type == .pdf }.suggestedFileName { $0.whole.name }
        DataRepresentation(exportedContentType: .jpeg) { $0.whole.data }.exportingCondition { $0.whole.type == .jpeg }.suggestedFileName { $0.whole.name }
        DataRepresentation(exportedContentType: .png) { $0.whole.data }.exportingCondition { $0.whole.type == .png }.suggestedFileName { $0.whole.name }
        DataRepresentation(exportedContentType: .webP) { $0.whole.data }.exportingCondition { $0.whole.type == .webP }.suggestedFileName { $0.whole.name }
    }
}

private struct PDFPages: UIViewRepresentable {
    let data: Data

    func makeCoordinator() -> StaysHere { StaysHere() }

    func makeUIView(context: Context) -> PDFView {
        let view = PDFView()
        view.delegate = context.coordinator
        view.autoScales = true
        view.backgroundColor = .clear
        view.document = PDFDocument(data: data)
        return view
    }

    func updateUIView(_ view: PDFView, context: Context) {}

    /// A link in a PDF leads nowhere: what the file says is a stranger's, as all a session says.
    final class StaysHere: NSObject, PDFViewDelegate {
        func pdfViewWillClick(onLink sender: PDFView, with url: URL) {}
    }
}

private struct PictureView: UIViewRepresentable {
    let image: CGImage
    let name: String

    func makeUIView(context: Context) -> Zoomed { Zoomed(UIImage(cgImage: image), name) }
    func updateUIView(_ view: Zoomed, context: Context) {}

    final class Zoomed: UIScrollView, UIScrollViewDelegate {
        private let picture: UIImageView
        private var fitted = CGSize.zero

        init(_ image: UIImage, _ name: String) {
            picture = UIImageView(image: image)
            super.init(frame: .zero)
            delegate = self
            showsHorizontalScrollIndicator = false
            showsVerticalScrollIndicator = false
            contentInsetAdjustmentBehavior = .never
            picture.isAccessibilityElement = true
            picture.accessibilityLabel = name
            picture.accessibilityTraits = .image
            addSubview(picture)
            let twice = UITapGestureRecognizer(target: self, action: #selector(tappedTwice))
            twice.numberOfTapsRequired = 2
            addGestureRecognizer(twice)
        }

        @available(*, unavailable) required init?(coder: NSCoder) { nil }

        override func layoutSubviews() {
            super.layoutSubviews()
            if bounds.size != fitted, bounds.width > 0, bounds.height > 0, let size = picture.image?.size {
                fitted = bounds.size
                // The whole of it, and a small one no larger than it is.
                let fit = min(bounds.width / size.width, bounds.height / size.height, 1)
                zoomScale = 1
                picture.frame.size = CGSize(width: size.width * fit, height: size.height * fit)
                contentSize = picture.frame.size
                // To each of its own pixels, and a little past.
                maximumZoomScale = max(4, 2 / fit)
            }
            centre()
        }

        func viewForZooming(in scrollView: UIScrollView) -> UIView? { picture }
        func scrollViewDidZoom(_ scrollView: UIScrollView) { centre() }

        private func centre() {
            picture.frame.origin = CGPoint(x: max(0, (bounds.width - picture.frame.width) / 2), y: max(0, (bounds.height - picture.frame.height) / 2))
        }

        @objc private func tappedTwice(_ tap: UITapGestureRecognizer) {
            guard zoomScale == 1 else { return setZoomScale(1, animated: true) }
            let at = tap.location(in: picture), side = CGSize(width: bounds.width / 3, height: bounds.height / 3)
            zoom(to: CGRect(x: at.x - side.width / 2, y: at.y - side.height / 2, width: side.width, height: side.height), animated: true)
        }
    }
}
