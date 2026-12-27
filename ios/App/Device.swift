import LocalAuthentication
import UIKit

/// What the person holds, as a sentence names it: "this phone", "this iPad".
@MainActor let deviceWord = UIDevice.current.userInterfaceIdiom == .pad ? "iPad" : String(localized: "phone")

/// What opens a locked app here. Some iPads have Touch ID and no Face ID.
@MainActor let biometryName: String = {
    let context = LAContext()
    // The kind is known only once it has been asked about.
    _ = context.canEvaluatePolicy(.deviceOwnerAuthenticationWithBiometrics, error: nil)
    return context.biometryType == .touchID ? "Touch ID" : "Face ID"
}()
