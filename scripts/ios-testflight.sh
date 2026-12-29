#!/usr/bin/env bash
# Builds the iOS app for TestFlight, as .github/workflows/ios-testflight.yml
# runs it (ios/README.md, "Send a build to TestFlight"):
#
#   guard          the run is from main, and the environment that holds the key is closed to every other branch
#   check-keys     every secret is there and has its shape; names the ones that are not
#   select-xcode   the Xcode XCODE_VERSION pins, for the steps after it; stops if the runner has not got it
#   archive <out>  the archive, with the session page already in ios/App/Web; needs only IOS_TEAM_ID
#   check <ipa>    the signed app is the one meant to ship
#   upload <out>   signs <out>'s archive in Apple's cloud, checks it and uploads it
#
# The key is on disk only while `upload` runs, and only xcodebuild's export is
# pointed at it: the build is over by then. No secret's
# value is printed, not even one with the wrong shape.
set -euo pipefail

root=$(cd "$(dirname "$0")/.." && pwd)
environment=testflight
names='IOS_APP_STORE_KEY IOS_APP_STORE_KEY_ID IOS_APP_STORE_ISSUER_ID IOS_TEAM_ID'

fail() {
  echo "::error::$1"
  exit 1
}

guard() {
  [ "${GITHUB_REF:-}" = refs/heads/main ] || fail "a TestFlight build is made from main only, not from ${GITHUB_REF:-an unknown ref}."
  # This job is outside the environment, so what it can see, a workflow on any branch can.
  local name
  for name in $names; do
    if [ "$(printenv "${name}_IN_REPOSITORY" || true)" = true ]; then
      fail "$name is a secret of the repository or the organization, which a workflow on any branch can read. Delete it there and set it in the environment \"$environment\" alone."
    fi
  done
  # A job that names a missing environment makes GitHub create it open to every branch, so this asks first.
  local api="repos/$GITHUB_REPOSITORY/environments/$environment" custom branches
  custom=$(gh api "$api" --jq '.deployment_branch_policy.custom_branch_policies // false') ||
    fail "the environment \"$environment\" could not be read. If it does not exist, create it, allow the branch main alone, and give it the secrets: $names (ios/README.md)."
  [ "$custom" = true ] || fail "the environment \"$environment\" is not limited to selected branches. Allow the branch main alone (ios/README.md)."
  branches=$(gh api "$api/deployment-branch-policies" --jq '[.branch_policies[] | "\(.type) \(.name)"] | join(",")') ||
    fail "the branches the environment \"$environment\" allows could not be read."
  [ "$branches" = 'branch main' ] || fail "the environment \"$environment\" must allow the branch main and nothing else; it allows: ${branches:-nothing}."
}

check_keys() {
  local name missing=''
  for name in $names; do
    [ -n "${!name:-}" ] || missing="$missing $name"
  done
  [ -z "$missing" ] || fail "missing from the environment \"$environment\":$missing (ios/README.md)."
  # A path or a base64 copy in place of the file's own text is the usual mistake.
  case "$IOS_APP_STORE_KEY" in
    '-----BEGIN PRIVATE KEY-----'*'-----END PRIVATE KEY-----'*) ;;
    *) fail 'IOS_APP_STORE_KEY is not the text of a .p8 file, from its BEGIN line to its END line.' ;;
  esac
  [[ "$IOS_APP_STORE_KEY_ID" =~ ^[A-Z0-9]{10}$ ]] || fail 'IOS_APP_STORE_KEY_ID is not ten capital letters and digits.'
  [[ "$IOS_APP_STORE_ISSUER_ID" =~ ^[0-9a-fA-F]{8}(-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12}$ ]] || fail 'IOS_APP_STORE_ISSUER_ID is not a UUID.'
  [[ "$IOS_TEAM_ID" =~ ^[A-Z0-9]{10}$ ]] || fail 'IOS_TEAM_ID is not ten capital letters and digits.'
}

select_xcode() {
  local apps=${XCODE_APPS:-/Applications} developer said
  [ -n "${XCODE_VERSION:-}" ] || fail 'XCODE_VERSION is not set: the workflow pins the Xcode to build with.'
  developer="$apps/Xcode_$XCODE_VERSION.app/Contents/Developer"
  [ -d "$developer" ] || fail "Xcode $XCODE_VERSION is not on this runner, which has: $(cd "$apps" && echo Xcode*.app). Pin one of those in .github/workflows/ios-testflight.yml."
  said=$(DEVELOPER_DIR="$developer" xcodebuild -version)
  said=${said%%$'\n'*}
  [ "$said" = "Xcode $XCODE_VERSION" ] || fail "Xcode_$XCODE_VERSION.app on this runner says $said."
  echo "DEVELOPER_DIR=$developer" >> "$GITHUB_ENV"
  echo "Building with $said"
}

value() { plutil -extract "$2" raw -o - "$1"; }

# Signs one bundle of the archive ad hoc with its own entitlements, $2, their build settings filled in.
# The export takes the entitlements from the archive's signature: with none, the keychain groups would be lost.
sign() {
  local bundle=$1 source=$2 entitlements=$3 id
  id=$(value "$bundle/Info.plist" CFBundleIdentifier)
  sed -e "s/\$(AppIdentifierPrefix)/$IOS_TEAM_ID./g" -e "s/\$(PRODUCT_BUNDLE_IDENTIFIER)/$id/g" -e "s/\$(ORDEWELL_BUNDLE_ID)/${id%.push}/g" "$source" > "$entitlements"
  # shellcheck disable=SC2016 # the literal text of a build setting
  if grep -qF '$(' "$entitlements"; then fail 'an entitlement names a build setting scripts/ios-testflight.sh does not fill in.'; fi
  /usr/libexec/PlistBuddy -c "Add :application-identifier string $IOS_TEAM_ID.$id" \
    -c "Add :com.apple.developer.team-identifier string $IOS_TEAM_ID" "$entitlements"
  # TestFlight's and the App Store's Apple is the production one.
  if value "$entitlements" aps-environment > /dev/null 2>&1; then
    /usr/libexec/PlistBuddy -c 'Set :aps-environment production' "$entitlements"
  fi
  codesign --force --sign - --entitlements "$entitlements" --generate-entitlement-der "$bundle"
}

# What an app holds that is signed on its own: nothing but the notification extension.
nested() {
  local app=$1 held=''
  if [ -e "$app/PlugIns" ]; then held=$(ls -A "$app/PlugIns"); fi
  if [ "$held" != OrdewellPush.appex ] || [ -e "$app/Frameworks" ]; then
    fail 'the app must hold the notification extension and nothing else that is signed on its own: sign each in scripts/ios-testflight.sh first, with its own entitlements.'
  fi
}

archive() {
  local out=$1 ios="$root/ios" version build now app web
  [[ "${IOS_TEAM_ID:-}" =~ ^[A-Z0-9]{10}$ ]] || fail 'IOS_TEAM_ID is not set, or is not ten capital letters and digits.'
  web=$(ls -A "$ios/App/Web")
  [ "$web" = $'session.css\nsession.js' ] || fail "ios/App/Web must hold the session page's two files and nothing else (npm run build:phone)."
  # The version everything else in this commit has, which a release sets.
  version=$(value "$root/package.json" version)
  [[ "$version" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] || fail "package.json's version, $version, is not one Apple takes: X.Y.Z."
  # The time in UTC, so it rises on its own: a run's number starts over if the
  # workflow is renamed, and an old run started again would go back to its own.
  # 10#: a morning's leading zero is no octal.
  now=$(date -u +%Y%m%d.%H%M%S)
  build="${now%.*}.$((10#${now#*.}))"

  mkdir -p "$out"
  (cd "$ios" && "${XCODEGEN:-xcodegen}" generate)
  # Unsigned, then signed ad hoc below. Letting Xcode sign the archive itself
  # would need the key here, make a development certificate on every new
  # machine, and want a registered device. `xcodebuild -help` (signingStyle):
  # an archive not signed automatically can still be, when it is exported.
  # AppIdentifierPrefix comes from a profile, which an unsigned build has not.
  xcodebuild archive -project "$ios/Ordewell.xcodeproj" -scheme Ordewell -destination 'generic/platform=iOS' \
    -derivedDataPath "$out/DerivedData" -archivePath "$out/Ordewell.xcarchive" -quiet \
    CODE_SIGNING_ALLOWED=NO MARKETING_VERSION="$version" CURRENT_PROJECT_VERSION="$build" \
    DEVELOPMENT_TEAM="$IOS_TEAM_ID" AppIdentifierPrefix="$IOS_TEAM_ID." ORDEWELL_PUSH=YES

  app="$out/Ordewell.xcarchive/Products/Applications/Ordewell.app"
  nested "$app"
  # The innermost first: the app's own signature covers it.
  sign "$app/PlugIns/OrdewellPush.appex" "$ios/Push/Push.entitlements" "$out/OrdewellPush.entitlements"
  sign "$app" "$ios/App/Ordewell-push.entitlements" "$out/Ordewell.entitlements"

  echo "Archived Ordewell $version ($build)"
  if [ -n "${GITHUB_STEP_SUMMARY:-}" ]; then
    # What is checked out, which GITHUB_SHA is not when a release is built.
    echo "Ordewell $version, build $build, from $(git -C "$root" rev-parse HEAD 2>/dev/null || echo 'an unknown commit')" >> "$GITHUB_STEP_SUMMARY"
  fi
}

# The ad hoc signature `archive` made has every entitlement too, so this asks who signed.
signed_by_us() {
  local signer
  signer=$(codesign -dvv "$1" 2>&1)
  grep -qE '^Authority=(Apple|iPhone) Distribution' <<< "$signer" || fail "$3 is not signed with a distribution certificate."
  grep -qxF "TeamIdentifier=$IOS_TEAM_ID" <<< "$signer" || fail "$3 is signed by another team."
  [ "$(value "$2" get-task-allow 2>/dev/null || true)" != true ] || fail "$3 is signed for debugging."
}

# What a wrong signature or a missing page would break only on a phone, after the upload.
check() {
  local ipa=$1 scratch app info bundle prefix signed file extension
  scratch=$(mktemp -d "${RUNNER_TEMP:-${TMPDIR:-/tmp}}/ipa.XXXXXX")
  ditto -x -k "$ipa" "$scratch"
  app="$scratch/Payload/Ordewell.app"
  info="$app/Info.plist"
  signed="$scratch/signed.plist"
  nested "$app"
  codesign --verify --strict "$app" || fail "the app's signature does not hold."
  codesign -d --entitlements - --xml "$app" > "$signed" 2>/dev/null
  bundle=$(value "$info" CFBundleIdentifier)
  prefix="$IOS_TEAM_ID.$bundle"
  [ "$(value "$signed" application-identifier)" = "$prefix" ] || fail 'the signed app is not for this team and bundle id.'
  [ "$(value "$signed" keychain-access-groups.0)" = "$prefix" ] || fail "the signed app's first keychain group is not its own."
  [ "$(value "$signed" keychain-access-groups.1)" = "$prefix.shared" ] || fail "the signed app's second keychain group is not the shared one."
  [ "$(value "$info" OrdewellSharedKeychainGroup)" = "$prefix.shared" ] || fail 'the app looks for its shared keychain group under another name.'
  [ "$(value "$signed" aps-environment)" = production ] || fail "the signed app has not got Apple's production push permission."
  [ "$(value "$info" OrdewellPush)" = YES ] || fail 'the app does not know that it can notify.'
  [ "$(value "$info" OrdewellPushURL)" = https://relay.ordewell.ai ] || fail 'the app registers for notifications somewhere else.'
  [ "$(value "$info" ITSAppUsesNonExemptEncryption)" = false ] || fail 'the encryption declaration is missing.'
  for file in session.js session.css; do
    cmp -s "$app/Web/$file" "$root/ios/App/Web/$file" || fail "the $file in the app is not the one that was built."
  done
  signed_by_us "$app" "$signed" 'the app'

  # The extension opens a notice with the key in the shared group, and holds nothing else of the app's.
  extension="$app/PlugIns/OrdewellPush.appex"
  info="$extension/Info.plist"
  signed="$scratch/signed-extension.plist"
  codesign --verify --strict "$extension" || fail "the extension's signature does not hold."
  codesign -d --entitlements - --xml "$extension" > "$signed" 2>/dev/null
  [ "$(value "$signed" application-identifier)" = "$prefix.push" ] || fail 'the signed extension is not for this team and bundle id.'
  [ "$(value "$signed" keychain-access-groups.0)" = "$prefix.shared" ] || fail "the signed extension's keychain group is not the shared one."
  [ "$(value "$signed" keychain-access-groups)" = 1 ] || fail 'the signed extension has another keychain group beside the shared one.'
  [ "$(value "$info" OrdewellSharedKeychainGroup)" = "$prefix.shared" ] || fail 'the extension looks for its shared keychain group under another name.'
  [ "$(value "$info" CFBundleVersion)" = "$(value "$app/Info.plist" CFBundleVersion)" ] || fail 'the extension has another build number than the app.'
  signed_by_us "$extension" "$signed" 'the extension'
  echo "The app is signed for its keychain groups and notifications, and holds the session page: $(value "$app/Info.plist" CFBundleShortVersionString) ($(value "$app/Info.plist" CFBundleVersion))"
}

# One export of the archive, signed in Apple's cloud: `export` leaves the .ipa in $2, `upload` sends it.
export_archive() {
  local destination=$1 out=$2 key=$3
  cat > "$out/$destination.plist" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>method</key><string>app-store-connect</string>
  <key>destination</key><string>$destination</string>
  <key>signingStyle</key><string>automatic</string>
  <key>teamID</key><string>$IOS_TEAM_ID</string>
  <key>manageAppVersionAndBuildNumber</key><false/>
  <key>uploadSymbols</key><true/>
</dict></plist>
PLIST
  xcodebuild -exportArchive -archivePath "$out/Ordewell.xcarchive" -exportPath "$out/$destination" \
    -exportOptionsPlist "$out/$destination.plist" -allowProvisioningUpdates \
    -authenticationKeyPath "$key" -authenticationKeyID "$IOS_APP_STORE_KEY_ID" -authenticationKeyIssuerID "$IOS_APP_STORE_ISSUER_ID"
}

upload() {
  local out=$1
  check_keys
  # The workflow removes the same folder again, for a run stopped too hard for a trap.
  key_folder="$out/app-store-key"
  trap 'rm -rf "$key_folder"' EXIT
  trap 'exit 130' INT
  trap 'exit 143' TERM
  mkdir -p "$out"
  (umask 077 && mkdir "$key_folder" && printf '%s\n' "$IOS_APP_STORE_KEY" > "$key_folder/AuthKey.p8")
  # xcodebuild gets the file, so nothing it starts needs the text.
  unset IOS_APP_STORE_KEY
  export_archive export "$out" "$key_folder/AuthKey.p8"
  check "$out/export/Ordewell.ipa"
  # xcodebuild uploads only what it exports itself, so this signs the same archive the same way again.
  export_archive upload "$out" "$key_folder/AuthKey.p8"
}

case "${1:-}" in
  guard) guard ;;
  check-keys) check_keys ;;
  select-xcode) select_xcode ;;
  archive) archive "${2:?the folder to build in}" ;;
  check) check "${2:?the .ipa}" ;;
  upload) upload "${2:?the folder archive built in}" ;;
  *) echo "usage: $0 guard | check-keys | select-xcode | archive <out> | check <ipa> | upload <out>" >&2; exit 2 ;;
esac
