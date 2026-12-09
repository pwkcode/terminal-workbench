#!/usr/bin/env bash
# Exercises the updater with real temporary Git repos and mocked macOS build/install tools.
set -euo pipefail
fixture=$(mktemp -d)
trap 'rm -rf "$fixture"' EXIT
repo=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
export HOME="$fixture/home"
export MOCK_MV=$(command -v mv)
export PATH="$fixture/bin:$PATH"
mkdir -p "$HOME/Applications/Terminal Workbench.app" "$fixture/bin" "$fixture/upstream/scripts" "$fixture/upstream/src-tauri"
cp "$repo/scripts/update-macos.sh" "$fixture/upstream/scripts/"
printf '{"productName":"terminal-workbench","identifier":"com.pwkcode.terminalworkbench"}\n' >"$fixture/upstream/src-tauri/tauri.conf.json"
cat >"$fixture/upstream/.gitignore" <<'IGNORE'
src-tauri/target/
IGNORE
cat >"$fixture/bin/uname" <<'MOCK'
#!/usr/bin/env bash
echo Darwin
MOCK
for tool in cargo xcode-select; do
  printf '#!/usr/bin/env bash\nexit 0\n' >"$fixture/bin/$tool"
done
cat >"$fixture/bin/npm" <<'MOCK'
#!/usr/bin/env bash
set -eu
if [[ "$*" == 'ci --include=dev' ]]; then exit 0; fi
[[ "$*" == 'run tauri build -- --bundles app' ]] || exit 9
[[ ${FAIL_BUILD:-0} != 1 ]] || exit 4
out="$CARGO_TARGET_DIR/release/bundle/macos/terminal-workbench.app/Contents"
mkdir -p "$out/MacOS"
printf plist >"$out/Info.plist"
git rev-parse --short HEAD >"$out/MacOS/terminal-workbench"
chmod +x "$out/MacOS/terminal-workbench"
MOCK
cat >"$fixture/bin/plutil" <<'MOCK'
#!/usr/bin/env bash
if [[ "$2" == CFBundleIdentifier ]]; then
  if grep -q unrelated "$6"; then echo com.example.other; else echo com.pwkcode.terminalworkbench; fi
else
  echo terminal-workbench
fi
MOCK
cat >"$fixture/bin/ditto" <<'MOCK'
#!/usr/bin/env bash
mkdir -p "$2"
cp -R "$1/." "$2"
[[ ${FAIL_COPY:-0} != 1 ]] || exit 5
MOCK
cat >"$fixture/bin/mv" <<'MOCK'
#!/usr/bin/env bash
if [[ ${FAIL_SWAP:-0} == 1 && "$1" == */new.app ]]; then exit 6; fi
exec "$MOCK_MV" "$@"
MOCK
chmod +x "$fixture"/bin/*
git -C "$fixture/upstream" init -q -b main
git -C "$fixture/upstream" config user.name Test
git -C "$fixture/upstream" config user.email test@example.invalid
git -C "$fixture/upstream" add .
git -C "$fixture/upstream" commit -qm Initial
git clone -q "$fixture/upstream" "$fixture/checkout"
git -C "$fixture/checkout" config user.name Test
git -C "$fixture/checkout" config user.email test@example.invalid
printf update >"$fixture/upstream/version"
git -C "$fixture/upstream" add version
git -C "$fixture/upstream" commit -qm Update

updater="$fixture/checkout/scripts/update-macos.sh"
app="$HOME/Applications/Terminal Workbench.app"
mkdir "$app/Contents"
printf old >"$app/old-marker"
printf unrelated >"$app/Contents/Info.plist"
assert_wrong_bundle() {
  if bash "$updater" >"$fixture/log" 2>&1; then
    cat "$fixture/log"
    return 1
  fi
  grep -q 'is not this project' "$fixture/log"
  [[ $(cat "$app/old-marker") == old ]]
  printf plist >"$app/Contents/Info.plist"
}
assert_fails() { if "$@" >"$fixture/log" 2>&1; then cat "$fixture/log"; return 1; fi; }
assert_app_unchanged() {
  [[ $(cat "$app/old-marker") == old ]]
  [[ ! -d "$HOME/Applications/.terminal-workbench-update.lock" ]]
}

printf dirty >"$fixture/checkout/untracked.txt"
assert_fails bash "$updater"
grep -q 'Worktree is not clean' "$fixture/log"
[[ ! -e "$fixture/checkout/version" ]]
rm "$fixture/checkout/untracked.txt"
git -C "$fixture/checkout" checkout -q --detach
assert_fails bash "$updater"
grep -q 'HEAD is detached' "$fixture/log"
git -C "$fixture/checkout" checkout -q main

assert_fails env FAIL_BUILD=1 bash "$updater"
assert_app_unchanged
[[ $(cat "$fixture/checkout/version") == update ]]
assert_wrong_bundle
assert_fails env FAIL_COPY=1 bash "$updater"
assert_app_unchanged
assert_fails env FAIL_SWAP=1 bash "$updater"
assert_app_unchanged

bash "$updater" >"$fixture/log" 2>&1 || { cat "$fixture/log"; exit 1; }
grep -q 'Installed Terminal Workbench' "$fixture/log"
[[ ! -e "$app/old-marker" ]]
[[ $(cat "$app/Contents/MacOS/terminal-workbench") == "$(git -C "$fixture/upstream" rev-parse --short HEAD)" ]]
git -C "$fixture/checkout" commit --allow-empty -qm Local
assert_fails bash "$updater"
grep -q 'ahead of or diverges' "$fixture/log"
echo 'PASS: fast-forward, install, detached/dirty/ahead refusal, build/copy preservation, bundle identity check, swap rollback'
