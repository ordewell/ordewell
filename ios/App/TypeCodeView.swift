import OrdewellKit
import SwiftUI
import UIKit

/// The code under the QR code, typed: it looks for the computer by itself once
/// all twelve characters are there, and then asks as a scanned code does.
struct TypeCodeView: View {
    @Binding var path: [Route]
    @State private var typed = ""
    /// The relay to ask, as the person typed it; empty for Ordewell's own. Kept, since whoever runs one uses it for every computer.
    @AppStorage("ordewell.typedRelay") private var typedRelay = ""
    @State private var asksForRelay = false
    @State private var search: Search?
    @State private var problem: Problem?
    @FocusState private var relayFocused: Bool

    private struct Search: Equatable {
        let id = UUID()
        let code: TypedCode
        let relay: String
    }

    private struct Problem: Equatable {
        var title: String
        var detail: String
        /// The same code may work on another try.
        var canRetry = true
    }

    var body: some View {
        ScrollView {
            // The field and what came of it first: with large text the keyboard covers the rest.
            VStack(spacing: 20) {
                CodeField(text: $typed, takesTyping: search == nil)
                    .padding(.vertical, 16)
                    .padding(.horizontal, 12)
                    .background(Color(uiColor: .secondarySystemGroupedBackground), in: RoundedRectangle(cornerRadius: 16, style: .continuous))
                status
                relay
            }
            .padding(20)
            .frame(maxWidth: 520)
            .frame(maxWidth: .infinity)
        }
        .scrollBounceBehavior(.basedOnSize)
        .scrollDismissesKeyboard(.interactively)
        .onGround()
        .navigationTitle("Type the code")
        .navigationBarTitleDisplayMode(.inline)
        .onAppear { asksForRelay = !typedRelay.isEmpty }
        .onChange(of: typed) {
            problem = nil
            look()
        }
        // Ends with the screen: going back stops the search.
        .task(id: search) {
            if let search { await find(search) }
        }
    }

    @ViewBuilder
    private var status: some View {
        if search != nil {
            ProgressView("Looking for the computer")
        } else if let problem {
            VStack(spacing: 6) {
                Text(problem.title).font(.headline).foregroundStyle(Color.attention)
                Text(problem.detail).foregroundStyle(.secondary)
                if problem.canRetry { Button("Try again", action: look).otherAction().padding(.top, 8) }
            }
            .multilineTextAlignment(.center)
        } else {
            Text("In Ordewell on your computer, open Settings > Phones, turn on Remote access, then Pair a phone. Or run `ordewell pair`. Type the code under the QR code.")
                .foregroundStyle(.secondary)
                .multilineTextAlignment(.center)
        }
    }

    @ViewBuilder
    private var relay: some View {
        if asksForRelay {
            VStack(alignment: .leading, spacing: 6) {
                Text("Your relay’s address").font(.subheadline)
                TextField("relay.example.com", text: $typedRelay)
                    .keyboardType(.URL)
                    .textContentType(.URL)
                    .textInputAutocapitalization(.never)
                    .autocorrectionDisabled()
                    .focused($relayFocused)
                    .submitLabel(.go)
                    .onSubmit(look)
                    .disabled(search != nil)
                    .padding(12)
                    .background(Color(uiColor: .secondarySystemGroupedBackground), in: RoundedRectangle(cornerRadius: 12, style: .continuous))
                    .accessibilityLabel("Your relay’s address")
                Text("Only if your computer shows one under the code.").font(.footnote).foregroundStyle(.secondary)
            }
            .frame(maxWidth: .infinity, alignment: .leading)
        } else {
            Button("I run my own relay") {
                asksForRelay = true
                relayFocused = true
            }
            .buttonStyle(.borderless)
            .font(.subheadline)
        }
    }

    private func look() {
        guard search == nil, let code = TypedCode(typed) else { return }
        guard let relay = PairingInvite.relay(typed: typedRelay) else {
            return fail(Problem(title: String(localized: "That is no relay’s address"), detail: String(localized: "Type it as your computer shows it under the code."), canRetry: false))
        }
        problem = nil
        search = Search(code: code, relay: relay)
        AccessibilityNotification.Announcement(String(localized: "Looking for the computer")).post()
    }

    private func find(_ search: Search) async {
        do {
            let uri = try await search.code.invite(from: search.relay)
            path = [.invite(uri, typed: true)]
        } catch {
            if Task.isCancelled { return }
            self.search = nil
            fail(Self.problem(error))
        }
    }

    private func fail(_ problem: Problem) {
        self.problem = problem
        AccessibilityNotification.Announcement("\(problem.title). \(problem.detail)").post()
    }

    private static func problem(_ error: Error) -> Problem {
        switch error {
        case TypedCodeError.unknown:
            return Problem(title: String(localized: "No computer shows this code"), detail: String(localized: "Check each character. A code lasts five minutes, so your computer may show a new one by now."))
        case TypedCodeError.tooManyTries(let until):
            // The relay asks for a minute, or, with its day used up, for as much as an hour.
            let wait = until.timeIntervalSinceNow <= 60 ? String(localized: "Wait a minute, then try again") : String(localized: "Try again at \(until.formatted(date: .omitted, time: .shortened))")
            return Problem(title: String(localized: "Too many tries"), detail: String(localized: "\(wait), or scan the code."))
        case TypedCodeError.offline:
            return Problem(title: String(localized: "No connection"), detail: String(localized: "Check this \(deviceWord)’s internet connection, then try again."))
        case TypedCodeError.relayAway:
            return Problem(title: String(localized: "The relay does not answer"), detail: String(localized: "Try again in a few minutes."))
        default:
            return Problem(title: String(localized: "This relay takes no typed codes"), detail: String(localized: "Scan the code instead, or copy its link from the terminal and paste it."), canRetry: false)
        }
    }
}

/// Twelve characters in the groups the computer shows. UIKit's field, since
/// SwiftUI's moves the caret to the end when what was typed is put in groups.
private struct CodeField: UIViewRepresentable {
    @Binding var text: String
    /// False while the code is looked up. The keyboard stays: a mistyped character is put right at once.
    let takesTyping: Bool

    func makeUIView(context: Context) -> Field {
        let field = Field()
        field.delegate = context.coordinator
        field.text = text
        field.attributedPlaceholder = NSAttributedString(string: "XXXX XXXX XXXX", attributes: [.foregroundColor: UIColor.tertiaryLabel])
        field.textAlignment = .center
        field.keyboardType = .asciiCapable
        field.autocapitalizationType = .allCharacters
        field.autocorrectionType = .no
        field.spellCheckingType = .no
        field.smartDashesType = .no
        field.smartQuotesType = .no
        field.smartInsertDeleteType = .no
        field.font = UIFontMetrics(forTextStyle: .title1).scaledFont(for: .monospacedSystemFont(ofSize: 28, weight: .semibold))
        field.adjustsFontForContentSizeCategory = true
        // Large text grows until the whole code just fits: it is compared with the computer's at a glance.
        field.adjustsFontSizeToFitWidth = true
        field.minimumFontSize = 14
        field.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
        field.accessibilityLabel = String(localized: "Pairing code")
        field.accessibilityHint = String(localized: "Twelve letters and digits. Spaces and capitals do not matter.")
        return field
    }

    func updateUIView(_ field: Field, context: Context) {
        context.coordinator.text = $text
        context.coordinator.takesTyping = takesTyping
        if field.text != text { field.text = text }
    }

    func sizeThatFits(_ proposal: ProposedViewSize, uiView: Field, context: Context) -> CGSize? {
        CGSize(width: proposal.width ?? uiView.intrinsicContentSize.width, height: uiView.intrinsicContentSize.height)
    }

    func makeCoordinator() -> Coordinator { Coordinator(text: $text) }

    final class Coordinator: NSObject, UITextFieldDelegate {
        var text: Binding<String>
        var takesTyping = true

        init(text: Binding<String>) { self.text = text }

        func textField(_ field: UITextField, shouldChangeCharactersIn range: NSRange, replacementString string: String) -> Bool {
            guard takesTyping else { return false }
            let (shown, caret) = TypedCode.edited(field.text ?? "", at: range.location, length: range.length, with: string)
            field.text = shown
            if let place = field.position(from: field.beginningOfDocument, offset: caret) {
                field.selectedTextRange = field.textRange(from: place, to: place)
            }
            text.wrappedValue = shown
            return false
        }
    }

    final class Field: UITextField {
        private var focusedOnce = false

        /// The keyboard is there when the screen is: typing is all there is to do on it.
        override func didMoveToWindow() {
            super.didMoveToWindow()
            guard window != nil, !focusedOnce else { return }
            focusedOnce = true
            becomeFirstResponder()
        }

        /// A character at a time: VoiceOver would read the groups as words.
        override var accessibilityValue: String? {
            get { (text ?? "").isEmpty ? nil : (text ?? "").replacingOccurrences(of: " ", with: ",").map(String.init).joined(separator: " ") }
            set { super.accessibilityValue = newValue }
        }
    }
}
