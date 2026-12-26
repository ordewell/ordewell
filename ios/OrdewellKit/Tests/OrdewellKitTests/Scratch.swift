import Foundation

/// Where a test keeps its files: one folder for the test process, removed as it
/// exits, so no test has its own to remove. Foundation takes its temporary
/// directory from the system rather than TMPDIR, so what `scripts/test-temp.mjs`
/// does for the other suites cannot be done for these from outside.
func scratchFile(_ path: String) -> URL {
    runFolder.appendingPathComponent(path)
}

private let runFolder: URL = {
    let folder = FileManager.default.temporaryDirectory.appendingPathComponent("ordewell-kit-tests-\(UUID().uuidString)", isDirectory: true)
    try? FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
    atexit { try? FileManager.default.removeItem(at: runFolder) }
    return folder
}()
