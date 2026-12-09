#!/usr/bin/env bash
# Fetch the tracked version, build it locally, then replace the per-user app.
set -euo pipefail

die() { printf 'Terminal Workbench: %s\n' "$*" >&2; exit 1; }

stage=''
lock=''
destination=''
installed=0
cleanup() {
  local status=$?
  trap - EXIT
  if [[ -n "$stage" && -d "$stage" ]]; then
    if [[ -e "$stage/previous.app" && "$installed" -eq 0 ]]; then
      if [[ -e "$destination" || -L "$destination" ]] || ! mv "$stage/previous.app" "$destination"; then
        printf 'The old app is preserved at %s\n' "$stage/previous.app" >&2
        [[ -z "$lock" ]] || rmdir "$lock"
        exit 1
      fi
    fi
    if ! rm -rf "$stage"; then printf 'Could not remove temporary staging at %s\n' "$stage" >&2; fi
  fi
  [[ -z "$lock" ]] || rmdir "$lock"
  exit "$status"
}

main() {
  [[ $# -eq 0 ]] || die 'Usage: bash scripts/update-macos.sh'
  [[ "$(uname -s)" == Darwin ]] || die 'This installer must run on macOS.'
  [[ "$EUID" -ne 0 ]] || die 'Do not run this installer with sudo.'
  [[ "${HOME:-}" == /* && "$HOME" != / ]] || die 'A user home directory is required.'
  for tool in git node npm cargo xcode-select ditto plutil; do
    command -v "$tool" >/dev/null || die "Missing $tool. Install Node.js 22.12+, Rust, and Xcode Command Line Tools."
  done
  xcode-select -p >/dev/null 2>&1 || die 'Install Xcode Command Line Tools with xcode-select --install.'
  node -e 'const [major, minor] = process.versions.node.split(".").map(Number); process.exit(major > 22 || (major === 22 && minor >= 12) ? 0 : 1)' ||
    die 'Node.js 22.12 or newer is required.'

  cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.."
  local branch remote upstream product binary app_id commit app_dir="$HOME/Applications"
  branch=$(git symbolic-ref --quiet --short HEAD) || die 'Check out a branch first (HEAD is detached).'
  remote=$(git config --get "branch.$branch.remote") || die 'This branch has no tracking remote.'
  [[ "$remote" != . && "$remote" != -* ]] || die 'This updater requires a named Git remote.'
  upstream=$(git rev-parse --symbolic-full-name '@{upstream}') || die 'This branch has no tracking branch.'
  [[ "$upstream" == "refs/remotes/$remote/"* ]] || die 'This updater requires a remote tracking branch.'
  [[ -z "$(git status --porcelain)" ]] || die 'Worktree is not clean. Commit or stash your changes first.'

  mkdir -p "$app_dir"
  local lock_candidate="$app_dir/.terminal-workbench-update.lock"
  mkdir "$lock_candidate" || die "Another updater is running (or was interrupted). If no updater is running, remove the empty lock directory: $lock_candidate"
  lock="$lock_candidate"
  trap cleanup EXIT
  trap 'exit 130' INT
  trap 'exit 143' TERM
  trap 'exit 129' HUP

  git fetch -- "$remote"
  [[ "$(git symbolic-ref --quiet --short HEAD)" == "$branch" && -z "$(git status --porcelain)" ]] ||
    die 'Branch or worktree changed during fetch; not updating.'
  git merge-base --is-ancestor HEAD "$upstream" ||
    die 'Local branch is ahead of or diverges from its upstream. Resolve it manually; no commits were changed.'
  git merge --ff-only -- "$upstream"
  commit=$(git rev-parse --short HEAD)

  local target="$PWD/src-tauri/target/update-macos"
  product=$(node -p "require('./src-tauri/tauri.conf.json').productName")
  [[ -n "$product" && "$product" != */* && "$product" != .* ]] || die 'Invalid app product name.'
  local bundle="$target/release/bundle/macos/$product.app"
  npm ci --include=dev
  CARGO_TARGET_DIR="$target" npm run tauri build -- --bundles app
  [[ -f "$bundle/Contents/Info.plist" ]] || die "Build did not produce the expected bundle: $bundle"
  app_id=$(node -p "require('./src-tauri/tauri.conf.json').identifier")
  [[ -n "$app_id" && "$(plutil -extract CFBundleIdentifier raw -o - "$bundle/Contents/Info.plist")" == "$app_id" ]] ||
    die 'The built bundle has an unexpected bundle identifier.'
  binary=$(plutil -extract CFBundleExecutable raw -o - "$bundle/Contents/Info.plist")
  [[ -n "$binary" && "$binary" != */* && "$binary" != .* && -x "$bundle/Contents/MacOS/$binary" ]] ||
    die 'The built bundle is missing its executable.'

  destination="$app_dir/Terminal Workbench.app"
  [[ ! -L "$destination" && ( ! -e "$destination" || -d "$destination" ) ]] ||
    die "Unexpected file at $destination; no app was replaced."
  if [[ -d "$destination" ]]; then
    [[ -f "$destination/Contents/Info.plist" &&
       "$(plutil -extract CFBundleIdentifier raw -o - "$destination/Contents/Info.plist")" == "$app_id" ]] ||
      die "The existing app at $destination is not this project; no app was replaced."
  fi
  stage=$(mktemp -d "$app_dir/.terminal-workbench-build.XXXXXX")
  ditto "$bundle" "$stage/new.app"
  [[ -x "$stage/new.app/Contents/MacOS/$binary" ]] || die 'Staging the app failed; no app was replaced.'
  if [[ -d "$destination" ]]; then mv "$destination" "$stage/previous.app"; fi
  mv "$stage/new.app" "$destination"
  installed=1
  printf 'Installed Terminal Workbench (%s) at %s\nQuit and reopen the app to use this version.\n' "$commit" "$destination"
}

main "$@"
