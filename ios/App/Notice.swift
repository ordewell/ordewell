import SwiftUI

extension Color {
    /// What waits on the person, dark enough to read as text on white: the session page's own.
    static let attention = Color(uiColor: UIColor { traits in
        traits.userInterfaceStyle == .dark
            ? UIColor(red: 0xE8 / 255, green: 0xAE / 255, blue: 0x55 / 255, alpha: 1) : UIColor(red: 0x99 / 255, green: 0x5C / 255, blue: 0, alpha: 1)
    })
}

extension View {
    /// The one thing to do on a screen.
    func mainAction() -> some View {
        // The accent is light in the dark, where white on it does not read.
        fontWeight(.semibold).foregroundStyle(Color("OnAccent")).buttonStyle(.borderedProminent).buttonBorderShape(.capsule).controlSize(.large)
    }

    /// Anything else that can be done there.
    func otherAction() -> some View {
        buttonStyle(.bordered).buttonBorderShape(.capsule).controlSize(.large)
    }

    /// A list or form as a column on a wide screen, as the session page is. A swipe beside it still scrolls.
    func readableColumn() -> some View { modifier(ReadableColumn()) }

    /// The ground every screen of the app stands on, the session's page included.
    func onGround() -> some View {
        background(Color(uiColor: .systemGroupedBackground).ignoresSafeArea())
    }
}

/// The widest a column of rows or words gets: the session page's own (phone.css).
let columnWidth: CGFloat = 700

private struct ReadableColumn: ViewModifier {
    /// Nil where the system's own margins do.
    @State private var margin: CGFloat?

    func body(content: Content) -> some View {
        content
            .contentMargins(.horizontal, margin, for: .scrollContent)
            .onGeometryChange(for: CGFloat?.self) { proxy in
                let spare = (proxy.size.width - columnWidth) / 2
                return spare > 20 ? spare : nil
            } action: { margin = $0 }
    }
}

/// A whole screen that says one thing: what is the matter, and what can be done.
/// It scrolls once the text no longer fits, which `ContentUnavailableView` does not.
struct Notice<Actions: View>: View {
    let title: String
    let symbol: String
    let text: String
    @ViewBuilder var actions: Actions

    init(_ title: String, symbol: String, text: String, @ViewBuilder actions: () -> Actions) {
        self.title = title
        self.symbol = symbol
        self.text = text
        self.actions = actions()
    }

    var body: some View {
        GeometryReader { screen in
            ScrollView {
                VStack(spacing: 10) {
                    Image(systemName: symbol).font(.system(size: 44)).foregroundStyle(.secondary).padding(.bottom, 6).accessibilityHidden(true)
                    Text(title).font(.title2.weight(.semibold)).accessibilityAddTraits(.isHeader)
                    Text(text).foregroundStyle(.secondary)
                    VStack(spacing: 12) { actions }.padding(.top, 14)
                }
                .multilineTextAlignment(.center)
                .fixedSize(horizontal: false, vertical: true)
                .frame(maxWidth: 520)
                .padding(24)
                .frame(maxWidth: .infinity, minHeight: screen.size.height)
            }
            .scrollBounceBehavior(.basedOnSize)
        }
        .onGround()
    }
}

extension Notice where Actions == EmptyView {
    init(_ title: String, symbol: String, text: String) {
        self.init(title, symbol: symbol, text: text) { EmptyView() }
    }
}

/// A whole screen that waits.
struct Waiting: View {
    let text: String

    init(_ text: String) { self.text = text }

    var body: some View {
        ProgressView(text).frame(maxWidth: .infinity, maxHeight: .infinity).onGround()
    }
}
