import OrdewellKit
import SwiftUI

/// The paired computers, or, before any, the two ways in: pair one or try the demo.
struct ComputersView: View {
    @EnvironmentObject private var computers: ComputerStore
    @Binding var path: [Route]

    var body: some View {
        Group {
            if computers.computers.isEmpty {
                ContentUnavailableView {
                    Label("No computers yet", systemImage: "laptopcomputer.and.iphone")
                } description: {
                    Text("Pair this phone with a computer running Ordewell to follow and steer its sessions from here.")
                } actions: {
                    Button("Pair a computer") { path.append(.scan) }
                        .buttonStyle(.borderedProminent)
                    Button("Try the demo") { path.append(.demo) }
                        .buttonStyle(.bordered)
                }
            } else {
                List {
                    Section("Computers") {
                        ForEach(computers.computers) { computer in
                            VStack(alignment: .leading, spacing: 2) {
                                Text(computer.name).font(.headline)
                                Text(computer.relay).font(.footnote).foregroundStyle(.secondary)
                            }
                            .swipeActions {
                                Button("Remove", role: .destructive) { try? computers.remove(room: computer.room) }
                            }
                        }
                    }
                    Section {
                        Button("Pair a computer") { path.append(.scan) }
                        Button("Try the demo") { path.append(.demo) }
                    }
                }
            }
        }
        .navigationTitle("Ordewell")
        .toolbar {
            ToolbarItem(placement: .primaryAction) {
                Button {
                    path.append(.settings)
                } label: {
                    Label("Settings", systemImage: "gearshape")
                }
            }
        }
    }
}
