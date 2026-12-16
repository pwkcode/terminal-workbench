# Terminal Workbench

A Tauri v2 desktop terminal for Windows and macOS. Rust owns a separate local shell for each session.
Windows uses PowerShell with ConPTY. macOS uses interactive login zsh with a
pseudoterminal. The shared xterm.js interface uses the panel colors of VS Code's
Dark Modern theme and the native window controls of each platform.

Use **+** in the left sidebar to open another shell. Select a row to switch
sessions. Each keeps its own working directory, running commands and scrollback.
Quit the app or close its window to leave those shells running. Opening the app
again under the same OS login restores the sidebar and the selected session.
Use **⋮ → Rename…** to change a room's name, group, icon color or pin.
Pinned rooms appear at the top. Unpinning returns them to their group.
Click a group heading to collapse it. A blue dot indicates new output in a
background session. Use the footer controls to adjust text size or click the
size to reset it to 14 px.

**⋮ → Archive** immediately stops the room's shell and its jobs, including
Claude Code. It then hides the room while keeping its name, settings and
Claude link. To restore it, open the sidebar magnifier, select **Archived**
and click the room. Choose **Resume Conversation** to resume the linked
chat from local Claude history in its project folder, or **Reopen Shell**
to start a fresh shell. Restoring alone launches nothing. Running commands
and shell variables do not survive Archive.

**Stop Shell** ends the same jobs and leaves the room in the sidebar.
**Delete Room…** removes a stopped room.

Live sessions last until the shell or its host process exits. Signing out of the
OS or restarting the computer ends them. Use **Reopen Shell** in a saved room
to start a fresh process.

| Action | Windows | macOS |
| --- | --- | --- |
| New session | Ctrl+Shift+T | Cmd+T |
| Split or unsplit | Ctrl+Shift+D | Cmd+D |
| Find in terminal output | Ctrl+Shift+F | Cmd+F |

### Version 0.2.3 on the development branch

**Quick access** is below the session list. Click the star to save the current
project or edit its absolute path. Click a project to insert a quoted directory
change at the prompt. Its **+** opens a new room there immediately. The **+**
beside Quick access saves a single-line command, optionally from selected
terminal text. Use **⋯** to edit or remove a shortcut. Commands and paths live
in this device's WebView storage as plain text. Do not store secrets.

**Claude** inserts `claude --dangerously-skip-permissions` at the current
prompt. This skips Claude permission prompts. Use it only in a trusted,
isolated environment. For normal permission checks, type `claude` instead.

**Resume** still prepares the linked UUID in the original folder or inserts
`claude --resume` to open the picker when no conversation is linked.
Use an empty shell prompt. Review the inserted text and press Enter to run it.
Shortcut insertion never sends Enter.

### Version and alerts

Click the version in the footer to open **About**. **Check for updates** asks
GitHub for the latest stable release only when clicked. **GitHub Releases**
opens the project releases page, including previews. Updates are manual.

Drag a session within its group or focus the row and use Alt+Up or Alt+Down.
The order is saved on this device. Pinned sessions have their own order.

New PowerShell and zsh hosts record their current filesystem directory in a
per-host file under the app's local data folder when the prompt returns. A
normal **Reopen Shell** uses that directory if it still exists, then the
original folder or the shell default. **Resume Conversation** keeps the exact
linked project. Earlier hosts need a fresh shell to enable these features.

About also offers an optional in-app completion notice. Leave the app open
and switch away from the session after pressing Enter. A notice appears on
return to the prompt after at least five seconds. The app checks the prompt
timestamp while waiting and never uses terminal text to run commands. Custom
prompts that replace the hooks can prevent tracking. Archived sessions and
commands running inside a nested interactive program have no separate alerts.

The ZIP in the repository root is the previous 0.2.1 test build. Build this
branch from source to try 0.2.2.

## Run on macOS

For the prepared macOS 13+ build, copy
`Terminal-Workbench-macOS-universal.zip` from the project root
to a Mac, expand it there, and open **Terminal Workbench.app**. The ZIP preserves
the executable permission. This local test build is ad-hoc signed and has no
Apple notarization.

The checked-in ZIP is an older package. To try the Finder and Mac CLI changes,
build or update from the source branch instead of reusing the ZIP.

### Update a Mac install from Git

After checking out a branch containing the updater, run this in the repo:

```sh
npm run update:mac
```

This fetches and fast-forwards the **current tracking branch**, builds the app
natively, and installs **Terminal Workbench.app** in `~/Applications`. It refuses
a dirty, detached, ahead or divergent checkout; it does not discard your work.
If the build fails it leaves the currently installed app alone. Quit and reopen
the app after installing; the updater does not stop your terminal sessions.
Install Node.js 22.12+, Rust and the Xcode Command Line Tools first. This is
local build-and-install, not an in-app signed auto-updater.

### Mac terminal controls

- Drag files or folders from Finder over the terminal. The active pane is
  highlighted; dropping inserts quoted paths at the cursor without pressing Return
  or changing directories. Drop multiple items to insert separate shell arguments.
- The Mac CLI palette is the macOS default. Existing saved palette choices are
  preserved. Claude CLI still renders its own
  interface and colors over the terminal.
- Use Cmd+F to find terminal output (Enter/Shift+Enter to move, Escape to close),
  Cmd+T for a new session, and Cmd+K to clear the terminal's scrollback view.
  Ctrl+C remains a shell interrupt. The sidebar magnifier searches active and archived
  session names, not terminal output.
- Use **Cmd+Shift+O** to start a terminal in an existing absolute
  folder. Enter the raw path, or drop the folder onto the dialog, then click Open.
- Use **Cmd+D** to open a second independent terminal. It starts at the
  original zsh process’s current directory when the keeper can read it; an
  older keeper falls back to the saved starting folder if available, otherwise
  HOME. Click either pane to focus it. Press Cmd+D again to unsplit and keep both sessions running.
  The split is restored when both sessions are still alive after reopening.
- Run `npm test` on Node 22.12+ for the path formatting tests. On macOS also test
  real Finder drops on Retina, standard clipboard behavior, and Claude CLI.
  See [the parity backlog](https://github.com/pwkcode/terminal-workbench/issues/2)
  for physical-device acceptance, profiles and links. The mocked desktop smoke
  test is `python tests/desktop-ui-smoke.py` with Playwright Chromium and Vite
  listening on port 1420; set `WORKBENCH_URL` or `CHROMIUM_BIN` if needed.

### New lines in Claude Code

In Workbench on macOS, **Ctrl+Enter** and **Shift+Enter** both send the
Shift+Enter multiline key; plain **Enter** is unchanged. No Claude keybinding or
terminal-setup changes are required. This is a Workbench default and does not
modify your shell or Claude configuration. In programs that do not recognize
extended keys, handling may differ; in Claude Code, **Ctrl+J** also inserts a
newline. [Claude Code multiline shortcuts](https://code.claude.com/docs/en/interactive-mode#multiline-input)

### Build from source

Install Node.js, Rust and the Xcode Command Line Tools. From the project
directory on an Intel or Apple Silicon Mac, run

```sh
npm ci
npm run build
npm run tauri dev
```

To build the application on that Mac, run `npm run tauri build -- --bundles app`.
The bundle is written to `src-tauri/target/release/bundle/macos/`. The session
starts in your home directory and loads your usual zsh login and interactive
configuration. Run `cargo test --manifest-path src-tauri/Cargo.toml --lib` on
macOS to exercise zsh, Thai and ANSI output, resize, Ctrl+C and job cleanup.

## Run on Windows

Use a current x64 MSVC Rust toolchain, Visual Studio C++ build tools with the
Windows SDK, Node.js and WebView2. From the project directory run

```powershell
npm.cmd ci
npm.cmd run build
npm.cmd run tauri dev
```

The desktop window opens PowerShell with `-NoProfile`. Running `npm.cmd run dev`
alone serves a read-only browser preview.

For a standalone executable, run `npm.cmd run tauri build -- --no-bundle`
and open `src-tauri\target\release\terminal-workbench.exe`.

## Session lifecycle

The Windows backend uses the ConPTY API directly. It starts PowerShell in
a private kill-on-close Job Object, which also owns its child processes. The
macOS backend attaches zsh to a PTY as a new session leader. On close it cleans
up processes that still belong to that POSIX session and reaps the shell. Each
IPC operation targets a session ID so delayed input cannot reach a new shell.
Each shell has its own background host. The app reconnects through a local
Windows named pipe or a Unix-domain socket on macOS. A private record in the
app data directory identifies each host. A kernel file lock identifies stale
records after a restart. The host drains the PTY while the window is closed.
It keeps a 1 MiB output ring and a terminal screen with up to 1,000 lines of
scrollback in memory. On reconnect, the view requests the screen or the retained
output, then reads live changes in chunks of up to 16 KiB.
During close, a worker drains the pipe while a separate thread closes ConPTY.
OSC 52 clipboard requests are consumed by the renderer.

## Visual reference

The left sidebar highlights the selected session. The toolbar uses a blue
underline for the Terminal panel and shows the active session's name. The terminal uses Menlo on macOS
when available and falls back to Cascadia Mono or Consolas on Windows.
[VS Code terminal](https://code.visualstudio.com/docs/terminal/basics) ·
[Dark Modern colors](https://github.com/microsoft/vscode/blob/main/extensions/theme-defaults/themes/dark_modern.json)

## Windows checks

### Local 0.2.1 build from macOS preview 0faa1a9

The Windows WebView test split and unsplit two PowerShell sessions, archived
both, quit the app and restored them after relaunch. It checked the original
PID, shell variable, working directory, Thai name, icon color, group and font
size. Stopping a shell and reopening its saved room preserved the room settings.
The seven native tests and five JavaScript tests passed. For the POSIX quoting
test on Windows, set `TEST_POSIX_SHELL` to the Git for Windows `bin\sh.exe`.

With one test shell streaming output, 15 commands in another took 36–60 ms
from dispatch to visible output (median 43 ms) on this Windows development
machine. The busy shell stopped in 106 ms and the second shell remained usable.
The macOS UI tests used simulated shell responses. Running zsh on a Mac
remains a separate check.

### Earlier checks

```powershell
cargo test --manifest-path src-tauri/Cargo.toml --lib
```

The tests start real PowerShell processes and cover Thai text, ANSI color,
terminal dimensions, Ctrl+C, normal exit and closing a busy session that owns
a child process.

Verified on Windows x64 build 26300 on 2026-12-04. The frontend build and
Tauri development launch passed. In the WebView, Thai output rendered in red,
PowerShell reported 58 × 32 after resizing, and Ctrl+C interrupted a long sleep
and allowed the next command to run. Closing during continuous output, opening
a fresh prompt, and typing `exit` passed. Both Rust tests passed, including a
check that the shell and its spawned child had terminated. The standalone release build
opened a local prompt with the Vite development server stopped.

On the verification machine the default Rust toolchain targets GNU and the
registered Windows SDK directory is missing. The build used the installed MSVC
toolchain and Microsoft's Windows SDK NuGet packages in the local build cache.
From this checkout, run `. .\src-tauri\target\local-sdk\env.ps1` in PowerShell
before the commands above to reuse that build environment.

## Cross-platform theme verification

On 2026-12-04 the themed Windows app passed the frontend build and Tauri dev
launch. The WebView displayed Thai in red, reported the resized dimensions from
the shell, accepted a command after Ctrl+C, closed during a stream of output,
and reopened a usable prompt. Both native ConPTY tests and Clippy passed.

From Windows, the macOS PTY and its tests passed Clippy for both
`aarch64-apple-darwin` and `x86_64-apple-darwin`. The full Rust app and tests
passed `cargo check` for both targets with the Objective-C exception helper's
documentation-mode build setting.

The subsequent multi-session release linked the native Objective-C helper and
produced both macOS release executables. The archived universal app was checked
for both Mach-O architectures, system framework dependencies, the current sidebar
frontend, zsh path, ad-hoc code page and resource hashes, and executable mode.
Launching the app and running the zsh tests on a physical Mac remain unverified.
In the Windows WebView two live shells retained separate variables and scrollback.
Closing an inactive shell during continuous output left its sibling usable.
Opening from the empty list, Ctrl+C and resize also passed.

## Earlier archive checks (through v0.2.3)

On Windows, the desktop test renamed a live shell using Thai and English,
archived both test sessions, quit the app and reopened it with an empty sidebar.
Searching by a partial, case-insensitive name and pressing Enter restored the
original PowerShell PID, working directory and shell variable. Closing the
restored session removed it from search and left the other archive available.

## Reconnect verification

On Windows x64, two live PowerShell sessions survived a normal exit of the
desktop process. The second shell wrote a marker file after the desktop
process ended and before the next launch. The reopened WebView showed both
original session IDs, the selected row and the offline output. Both shells
reported their original PIDs and variables, and the first retained its working
directory. Closing the second row left the first shell usable. Closing the
remaining row terminated the last test shell. The standalone Windows release also
passed a quit/relaunch check with the original PID and shell variable. All four
native tests passed on Windows, including reconnect and replay after the output
ring fills. Clippy passed with warnings treated as errors.

To check the packaged app on a Mac, open two sessions. In one, run
`export TW_CHECK=alive; echo $$; pwd; sleep 10; echo finished`, then quit
with Cmd+Q during the sleep. Reopen the app and run
`echo "$TW_CHECK $$"; pwd` in the same row. The PID and directory should
match and the terminal should show `finished`. The equivalent native shell
and reconnect tests can also be run with `cargo test --manifest-path
src-tauri/Cargo.toml --lib` on macOS.

### Saved rooms and Claude Code (macOS and Windows)

Closing or losing a shell does not remove the room. Stop Shell ends the process
but keeps the room; Delete Room is separate and does not delete Claude history.
Search Active or Archived to select saved rooms, including stopped rooms. Use
Reopen Shell to start a fresh shell without replaying any old commands.

Start a new Workbench shell after updating. PowerShell and zsh wrap interactive
`claude` launches in that shell with a temporary `--settings` file. Its
[SessionStart hook](https://code.claude.com/docs/en/hooks#sessionstart) links
the session ID, project and custom title to that shell. There is no global
Claude configuration change. When Claude omits the custom title, the room
shows the folder and a short ID. **Rename…** overrides the name. Check
**Use Claude session name** in that dialog to follow the chat again.

Direct executable paths, aliases overriding the wrapper, command-line
`--settings`, noninteractive print mode, or disabled hooks may bypass linking.
To continue a local chat manually, open the room’s ⋮ menu, choose **Link
Claude Chat…**, and enter its conversation UUID and original project folder.
When the room is stopped, **Resume Conversation** invokes the installed Claude
CLI with that exact session ID. Claude must still have the original local
history and be available on the login shell’s PATH. Workbench does not copy the
chat, access CLI credentials, or choose the most recent conversation for you.
An upgrade imports existing discoverable rooms; a pre-upgrade room that already
lost its only record cannot be reconstructed from Workbench. If the CLI still
has that chat, open Claude’s resume picker in the original project.
