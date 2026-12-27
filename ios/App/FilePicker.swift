@preconcurrency import AVFoundation
import OrdewellKit
import PhotosUI
import UIKit
import UniformTypeIdentifiers

/// Asks where photos and PDFs come from, then for them, by the system's own pickers. The app is given what the
/// person picked and sees nothing else of their photos or files, so it asks leave for neither; the camera asks by itself.
@MainActor
final class FilePicker: NSObject {
    private var answered: CheckedContinuation<[PickedFile], Never>?
    private weak var shown: UIViewController?

    /// At most `most`, or one more to say that there were more. `place` is the button, in shares of `page`.
    func pick(_ most: Int, over page: UIView, at place: CGRect) async -> [PickedFile] {
        // One at a time, and only over a screen that is there to be seen.
        guard answered == nil, let screen = Self.front(of: page) else { return [] }
        return await withCheckedContinuation {
            answered = $0
            let menu = UIAlertController(title: nil, message: nil, preferredStyle: .actionSheet)
            menu.addAction(UIAlertAction(title: String(localized: "Photos"), style: .default) { [weak self] _ in self?.photos(most, over: screen) })
            if UIImagePickerController.isSourceTypeAvailable(.camera) {
                menu.addAction(UIAlertAction(title: String(localized: "Camera"), style: .default) { [weak self] _ in self?.camera(over: screen) })
            }
            menu.addAction(UIAlertAction(title: String(localized: "Files"), style: .default) { [weak self] _ in self?.files(over: screen) })
            menu.addAction(UIAlertAction(title: String(localized: "Cancel"), style: .cancel) { [weak self] _ in self?.finish([]) })
            menu.popoverPresentationController?.sourceView = page
            menu.popoverPresentationController?.sourceRect = CGRect(
                x: place.minX * page.bounds.width, y: place.minY * page.bounds.height, width: place.width * page.bounds.width, height: place.height * page.bounds.height
            )
            show(menu, over: screen)
        }
    }

    /// Takes away whatever is up: the screen under it is gone, or the app has locked.
    func close() {
        shown?.dismiss(animated: false)
        finish([])
    }

    private func finish(_ files: [PickedFile]) {
        answered?.resume(returning: files)
        answered = nil
    }

    private func show(_ next: UIViewController, over screen: UIViewController) {
        shown = next
        screen.present(next, animated: true)
        // Swiped down or tapped beside, it is dismissed with no word to its own delegate.
        next.presentationController?.delegate = self
    }

    private func photos(_ most: Int, over screen: UIViewController) {
        var asked = PHPickerConfiguration()
        asked.filter = .images
        asked.selectionLimit = most
        asked.selection = .ordered
        asked.preferredAssetRepresentationMode = .current
        let picker = PHPickerViewController(configuration: asked)
        picker.delegate = self
        show(picker, over: screen)
    }

    private func files(over screen: UIViewController) {
        let picker = UIDocumentPickerViewController(forOpeningContentTypes: [.pdf, .jpeg, .png, .webP, .heic, .heif])
        picker.allowsMultipleSelection = true
        picker.delegate = self
        show(picker, over: screen)
    }

    private func camera(over screen: UIViewController) {
        guard ![.denied, .restricted].contains(AVCaptureDevice.authorizationStatus(for: .video)) else {
            let no = UIAlertController(title: String(localized: "Ordewell may not use the camera."), message: nil, preferredStyle: .alert)
            no.addAction(UIAlertAction(title: String(localized: "Open Settings"), style: .default) { [weak self] _ in
                if let settings = URL(string: UIApplication.openSettingsURLString) { UIApplication.shared.open(settings) }
                self?.finish([])
            })
            no.addAction(UIAlertAction(title: String(localized: "Cancel"), style: .cancel) { [weak self] _ in self?.finish([]) })
            return show(no, over: screen)
        }
        let camera = UIImagePickerController()
        camera.sourceType = .camera
        camera.delegate = self
        // Over the screen, which else would count as left, and take the camera with it (SessionScreen's `onDisappear`).
        camera.modalPresentationStyle = .overFullScreen
        show(camera, over: screen)
    }

    private static func front(of page: UIView) -> UIViewController? {
        var front = page.window?.rootViewController
        while let next = front?.presentedViewController, !next.isBeingDismissed { front = next }
        return front
    }
}

extension FilePicker: PHPickerViewControllerDelegate, UIDocumentPickerDelegate, UIImagePickerControllerDelegate, UINavigationControllerDelegate, UIAdaptivePresentationControllerDelegate {
    func presentationControllerDidDismiss(_ presentationController: UIPresentationController) {
        // The menu goes too as its choice is shown.
        if shown == nil || shown === presentationController.presentedViewController { finish([]) }
    }

    func picker(_ picker: PHPickerViewController, didFinishPicking results: [PHPickerResult]) {
        picker.dismiss(animated: true)
        finish(results.enumerated().map { at, result in
            let item = result.itemProvider
            // The kind it is kept in, before one iOS would make of it.
            let types = item.registeredTypeIdentifiers.compactMap { UTType($0) }.filter { $0.conforms(to: .image) }
            let type = types.first { [.heic, .heif, .jpeg, .png, .webP].contains($0) } ?? types.first ?? .image
            let name = item.suggestedName.map { ($0 as NSString).pathExtension.isEmpty ? "\($0).\(type.preferredFilenameExtension ?? "jpg")" : $0 } ?? "Photo \(at + 1).jpg"
            return PickedFile(name: name) { try await Self.data(of: item, type, name) }
        })
    }

    private nonisolated static func data(of item: NSItemProvider, _ type: UTType, _ name: String) async throws -> Data {
        try await withCheckedThrowingContinuation { done in
            _ = item.loadFileRepresentation(forTypeIdentifier: type.identifier) { url, error in
                done.resume(with: Result {
                    guard let url else { throw error ?? CocoaError(.fileReadUnknown) }
                    return try read(url, name)
                })
            }
        }
    }

    func documentPicker(_ controller: UIDocumentPickerViewController, didPickDocumentsAt urls: [URL]) {
        finish(urls.map { url in
            PickedFile(name: url.lastPathComponent) {
                let open = url.startAccessingSecurityScopedResource()
                defer { if open { url.stopAccessingSecurityScopedResource() } }
                // Coordinated, so that one still in iCloud is brought here first.
                var failure: NSError?
                var data: Result<Data, Error> = .failure(CocoaError(.fileReadUnknown))
                NSFileCoordinator().coordinate(readingItemAt: url, options: .withoutChanges, error: &failure) { here in data = Result { try Self.read(here, url.lastPathComponent) } }
                if let failure { throw failure }
                return try data.get()
            }
        })
    }

    func documentPickerWasCancelled(_ controller: UIDocumentPickerViewController) { finish([]) }

    func imagePickerController(_ picker: UIImagePickerController, didFinishPickingMediaWithInfo info: [UIImagePickerController.InfoKey: Any]) {
        picker.dismiss(animated: true)
        guard let photo = info[.originalImage] as? UIImage else { return finish([]) }
        finish([PickedFile(name: "Photo.jpg") {
            guard let data = photo.jpegData(compressionQuality: 0.95) else { throw CocoaError(.fileReadCorruptFile) }
            return data
        }])
    }

    func imagePickerControllerDidCancel(_ picker: UIImagePickerController) {
        picker.dismiss(animated: true)
        finish([])
    }

    /// Its size first: a film's worth of bytes is not read to be refused.
    private nonisolated static func read(_ url: URL, _ name: String) throws -> Data {
        let size = try url.resourceValues(forKeys: [.fileSizeKey]).fileSize ?? 0
        if size > FilePreparation.mostBytes { throw FileRefusal.tooLarge(name) }
        return try Data(contentsOf: url)
    }
}
