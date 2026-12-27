#!/bin/sh
# Runs `swift test` on a Mac with only the Command Line Tools, whose
# swift-testing lives outside the default search paths. With Xcode installed,
# plain `swift test` works and this script is not needed (ios/README.md).
set -eu
CLT=/Library/Developer/CommandLineTools/Library/Developer
cd "$(dirname "$0")/.."
# SwiftPM leaves folders of its own in TMPDIR: the wrapper gives it one that is removed.
exec node ../../scripts/test-temp.mjs swift test \
  -Xswiftc -F -Xswiftc "$CLT/Frameworks" \
  -Xlinker -F -Xlinker "$CLT/Frameworks" \
  -Xlinker -rpath -Xlinker "$CLT/Frameworks" \
  -Xlinker -rpath -Xlinker "$CLT/usr/lib" \
  "$@"
