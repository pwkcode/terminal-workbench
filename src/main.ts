import { invoke, isTauri } from "@tauri-apps/api/core";
import { Terminal } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import "@xterm/xterm/css/xterm.css";
import "./styles.css";
import { type SessionInfo, savedName, isArchived, setArchived, forgetSession, renameSession, setupArchive } from "./session-library";


const host = document.querySelector<HTMLElement>("#terminal")!;
const status = document.querySelector<HTMLElement>(".mode")!;
const profile = document.querySelector<HTMLElement>(".profile")!;
const list = document.querySelector<HTMLUListElement>("#session-list")!;
const template = document.querySelector<HTMLTemplateElement>("#session-row")!;
const add = document.querySelector<HTMLButtonElement>("#new-session")!;
const empty = document.querySelector<HTMLElement>(".empty")!;
const openEmpty = document.querySelector<HTMLButtonElement>("#open-empty")!;

interface SessionView {
  label: string;
  pane: HTMLElement;
  row: HTMLElement;
  select: HTMLButtonElement;
  close: HTMLButtonElement;
  terminal: Terminal;
  fit: FitAddon;
  message: string;
  id?: string;
  replaying?: boolean;
  info?: SessionInfo;
}
const views: SessionView[] = [];
let active: SessionView | undefined;
const activeKey = "terminal-workbench.active";
let shell = "Terminal";

function mountTerminal(host: HTMLElement) {
  const terminal = new Terminal({
    disableStdin: true,
    cursorBlink: false,
    fontFamily: 'Menlo, Monaco, "Cascadia Mono", Consolas, monospace',
    fontSize: 14,
    theme: {
      background: "#181818", foreground: "#cccccc", cursor: "#cccccc",
      selectionBackground: "#264f78", black: "#000000", red: "#cd3131",
      green: "#0dbc79", yellow: "#e5e510", blue: "#2472c8", magenta: "#bc3fbc",
      cyan: "#11a8cd", white: "#e5e5e5", brightBlack: "#666666", brightRed: "#f14c4c",
      brightGreen: "#23d18b", brightYellow: "#f5f543", brightBlue: "#3b8eea",
      brightMagenta: "#d670d6", brightCyan: "#29b8db", brightWhite: "#ffffff",
    },
  });
  const fit = new FitAddon();
  terminal.loadAddon(fit);
  // Shell output can render text and ANSI styles. Consume clipboard requests.
  terminal.parser.registerOscHandler(52, () => true);
  terminal.open(host);
  fit.fit();
  return { terminal, fit };
}


function select(view: SessionView) {
  if (active) {
    active.pane.inert = true;
    active.row.classList.remove("active");
    active.select.removeAttribute("aria-current");
  }
  active = view;
  empty.hidden = true;
  view.pane.inert = false;
  view.row.classList.add("active");
  view.select.setAttribute("aria-current", "true");
  view.fit.fit();
  profile.textContent = view.label;
  status.textContent = view.message;
  if (view.id !== undefined) {
    localStorage.setItem(activeKey, view.id);
    view.terminal.focus();
  }
}
new ResizeObserver(() => active?.fit.fit()).observe(host);

function setStatus(view: SessionView, message: string) {
  view.message = message;
  view.row.title = message;
  if (active === view) status.textContent = message;
}

function createView(label: string): SessionView {
  const row = template.content.firstElementChild!.cloneNode(true) as HTMLElement;
  const selectButton = row.querySelector<HTMLButtonElement>(".select-session")!;
  const close = row.querySelector<HTMLButtonElement>(".close-session")!;
  selectButton.querySelector("span")!.textContent = label;
  close.title = `Close ${label}`;
  close.setAttribute("aria-label", close.title);
  close.disabled = true;
  const pane = document.createElement("div");
  pane.className = "terminal-pane";
  pane.setAttribute("aria-label", label);
  host.append(pane);
  list.append(row);
  const view = { label, pane, row, select: selectButton, close, ...mountTerminal(pane), message: "Opening…" };
  selectButton.onclick = () => select(view);
  close.onclick = () => void closeView(view);
  views.push(view);
  select(view);
  return view;
}

async function endSession(view: SessionView, message: string) {
  const id = view.id;
  if (id === undefined) return;
  view.id = undefined;
  view.close.disabled = true;
  view.terminal.options.disableStdin = true;
  view.terminal.options.cursorBlink = false;
  setStatus(view, "Closing…");
  try {
    await invoke("close_session", { id });
    setStatus(view, message);
  } catch (error) {
    view.id = id;
    setStatus(view, `Close failed: ${error}`);
    throw error;
  } finally {
    view.close.disabled = false;
  }
}

async function closeView(view: SessionView) {
  try { await endSession(view, "Closed"); } catch { return; }
  if (view.info) forgetSession(view.info.id);
  removeView(view);
}

function removeView(view: SessionView) {
  const index = views.indexOf(view);
  if (index < 0) return;
  views.splice(index, 1);
  view.terminal.dispose();
  view.pane.remove();
  view.row.remove();
  if (active !== view) return;
  selectNeighbor(index);
}

function selectNeighbor(index: number) {
  active = undefined;
  const next = views.slice(index).find(item => !item.row.hidden) ?? views.slice(0, index).reverse().find(item => !item.row.hidden);
  if (next) select(next);
  else {
    profile.textContent = "";
    status.textContent = "No active session";
    empty.hidden = false;
    openEmpty.focus();
  }
}

async function receive(view: SessionView, id: string, fresh: boolean) {
  // A new shell starts at byte zero so xterm can answer its startup queries.
  let cursor: number | null = fresh ? 0 : null;
  let connected = false;
  try {
    while (view.id === id) {
      const bytes: ArrayBuffer = await invoke("read_session", { id, cursor });
      if (view.id !== id) return;
      const frame = new DataView(bytes);
      const flags = frame.getUint8(0);
      const cols = frame.getUint16(1, true);
      const rows = frame.getUint16(3, true);
      cursor = Number(frame.getBigUint64(5, true));
      view.replaying = Boolean(flags & 1);
      if (view.replaying) {
        view.terminal.reset();
        view.terminal.resize(cols, rows);
      }
      if (bytes.byteLength > 13) {
        await new Promise<void>(done => view.terminal.write(new Uint8Array(bytes, 13), done));
      }
      if (view.id !== id) return;
      const restored = view.replaying;
      view.replaying = false;
      if (restored) view.fit.fit();
      if (flags & 2) {
        forgetSession(id);
        if (view.row.hidden) { removeView(view); return; }
        for (const button of view.row.querySelectorAll<HTMLButtonElement>(".rename-session, .archive-session")) button.hidden = true;
        view.id = undefined;
        view.terminal.options.disableStdin = true;
        view.terminal.options.cursorBlink = false;
        setStatus(view, `${shell} exited`);
        return;
      }
      if (!connected) {
        connectResize(view, id, { cols, rows });
        view.terminal.options.disableStdin = false;
        view.terminal.options.cursorBlink = true;
        setStatus(view, "Local session");
        if (active === view) view.terminal.focus();
        connected = true;
      }
    }
  } catch (error) {
    if (view.id === id) {
      view.replaying = false;
      view.terminal.options.disableStdin = true;
      setStatus(view, `Disconnected: ${error}`);
    }
  }
}

function connectInput(view: SessionView, id: string) {
  const { terminal } = view;
  let pending = "";
  let writing = false;
  terminal.onData(async data => {
    if (view.id !== id || view.replaying) return;
    if (pending.length + data.length > 256 * 1024) {
      setStatus(view, "Input buffer full. Send a smaller paste.");
      return;
    }
    pending += data;
    if (writing) return;
    writing = true;
    try {
      while (pending && view.id === id) {
        let end = Math.min(8192, pending.length);
        const last = pending.charCodeAt(end - 1);
        if (end < pending.length && last >= 0xd800 && last <= 0xdbff) end--;
        const chunk = pending.slice(0, end);
        pending = pending.slice(end);
        await invoke("write_session", { id, data: chunk });
      }
    } catch (error) {
      if (view.id === id) setStatus(view, `Input failed: ${error}`);
    } finally {
      writing = false;
    }
  });
}


function connectResize(view: SessionView, id: string, initial: {cols: number, rows: number}) {
  const { terminal } = view;
  let resizing = false;
  let resized = initial;
  const resize = async () => {
    if (resizing || view.replaying) return;
    resizing = true;
    try {
      while (view.id === id && (resized.cols !== terminal.cols || resized.rows !== terminal.rows)) {
        resized = { cols: terminal.cols, rows: terminal.rows };
        await invoke("resize_session", { id, ...resized });
      }
    } catch (error) {
      if (view.id === id) setStatus(view, `Resize failed: ${error}`);
    } finally {
      resizing = false;
    }
  };
  terminal.onResize(resize);
  void resize();
}

function updateLabel(view: SessionView, name: string) {
  view.label = name;
  view.select.querySelector("span")!.textContent = name;
  view.select.title = name;
  view.pane.setAttribute("aria-label", name);
  for (const [selector, action] of [[".rename-session", "Rename"], [".archive-session", "Archive"], [".close-session", "Close"]]) {
    const button = view.row.querySelector<HTMLButtonElement>(selector)!;
    button.title = `${action} ${name}`;
    button.setAttribute("aria-label", button.title);
  }
  if (active === view) profile.textContent = name;
}

function hideView(view: SessionView) {
  view.row.hidden = true;
  view.pane.inert = true;
  view.row.classList.remove("active");
  view.select.removeAttribute("aria-current");
  if (active === view) selectNeighbor(views.indexOf(view));
}

function restoreView(info: SessionInfo) {
  const view = views.find(item => item.id === info.id) ?? attach(info, false);
  view.row.hidden = false;
  select(view);
}

function attach(info: SessionInfo, fresh: boolean) {
  const view = createView(savedName(info.id) ?? `${shell} ${info.number}`);
  view.info = info;
  const rename = view.row.querySelector<HTMLButtonElement>(".rename-session")!;
  const archive = view.row.querySelector<HTMLButtonElement>(".archive-session")!;
  rename.hidden = archive.hidden = false;
  updateLabel(view, view.label);
  rename.onclick = () => {
    if (view.id) renameSession(view.id, view.label, name => updateLabel(view, name));
  };
  archive.onclick = () => {
    if (!view.id) return;
    setArchived(view.id, true);
    hideView(view);
  };
  view.id = info.id;
  view.close.disabled = false;
  connectInput(view, info.id);
  if (fresh) view.terminal.options.disableStdin = false;
  void receive(view, info.id, fresh);
  return view;
}

async function openSession() {
  if (add.disabled) return;
  add.disabled = true;
  try {
    const info = await invoke<SessionInfo>("open_session", {
      cols: active?.terminal.cols ?? 80, rows: active?.terminal.rows ?? 24,
    });
    select(attach(info, true));
  } catch (error) {
    status.textContent = `Could not open ${shell}: ${error}`;
  } finally {
    add.disabled = false;
  }
}

async function startDesktop() {
  try {
    const [name, sessions] = await Promise.all([
      invoke<string>("shell_name"), invoke<SessionInfo[]>("begin_workspace"),
    ]);
    shell = name;
    setupArchive(shell, () => invoke<SessionInfo[]>("begin_workspace"), restoreView, async (id, restored) => {
      const view = views.find(item => item.id === id);
      if (!view?.info) {
        if (restored) {
          try {
            const live = await invoke<SessionInfo[]>("begin_workspace");
            const info = live.find(item => item.id === id);
            if (info && !isArchived(id) && !views.some(item => item.id === id)) {
              const before = active;
              restoreView(info);
              if (before && !before.row.hidden) select(before);
            }
          } catch (error) { status.textContent = `Could not restore session: ${error}`; }
        }
        return;
      }
      updateLabel(view, savedName(id) ?? `${shell} ${view.info.number}`);
      if (isArchived(id)) hideView(view);
      else if (view.row.hidden) { view.row.hidden = false; if (!active) select(view); }
    });
    add.disabled = false;
    add.onclick = openEmpty.onclick = () => void openSession();
    if (sessions.length) {
      const selected = localStorage.getItem(activeKey);
      const restored = sessions.filter(info => !isArchived(info.id)).map(info => attach(info, false));
      if (restored.length) select(restored.find(view => view.id === selected) ?? restored[0]);
      else selectNeighbor(0);
    } else {
      await openSession();
    }
  } catch (error) {
    status.textContent = `Could not initialize terminal: ${error}`;
  }
}

if (isTauri()) {
  void startDesktop();
} else {
  const preview = createView("Preview");
  preview.close.hidden = true;
  setStatus(preview, "Read-only preview");
  preview.terminal.writeln("Open Terminal Workbench on Windows or macOS to start a local session.");
}
