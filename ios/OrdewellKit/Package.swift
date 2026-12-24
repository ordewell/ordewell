// swift-tools-version: 6.0
// OrdewellKit: everything in the iOS app that can be tested without a UI.
// It builds for macOS too, so `swift test` runs with no iOS SDK (ios/README.md).
import PackageDescription

let package = Package(
    name: "OrdewellKit",
    platforms: [
        // The current and the previous major iOS (iOS 26 and iOS 18).
        .iOS(.v18),
        .macOS(.v15),
    ],
    products: [
        .library(name: "OrdewellKit", targets: ["OrdewellKit"]),
    ],
    targets: [
        .target(
            name: "OrdewellKit",
            resources: [.copy("Resources/demo-recording.json"), .copy("Resources/session-routes.json")]
        ),
        .testTarget(
            name: "OrdewellKitTests",
            dependencies: ["OrdewellKit"]
        ),
    ]
)
