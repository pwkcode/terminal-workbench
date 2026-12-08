# Terminal Workbench
Windows-first standalone terminal inspired by VS Code. This repository is a new Tauri v2 + TypeScript/xterm.js starter, not a VSRustium fork. Keep the project separate from Agent Flow and other workspaces.
- Current scope: independent local sessions in the left-hand list, using PowerShell and ConPTY on Windows or zsh and a POSIX PTY on macOS. The browser UI is a static preview.
- Keep open, write, resize and close explicit. Do not use a remote shell, network listener or shell-command plugin.
- Use bounded output queues, incremental UTF-8 decoding as needed, and drain output while closing ConPTY off the UI thread (older Windows can block). Terminate only processes owned by that session. Do not let terminal output execute privileged API commands or write clipboard silently.
- Verify on Windows: Thai text, ANSI colors, resize, Ctrl+C returns to usable prompt, closing tab during active output and no orphaned children. Add real tabs and splits only after one session works.
- First use npm.cmd run build, then npm.cmd run tauri dev on Windows. Record what actually passes. Do not publish or modify other projects without a request.

