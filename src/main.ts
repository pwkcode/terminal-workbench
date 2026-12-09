import { invoke, isTauri } from "@tauri-apps/api/core";
import { getCurrentWebview } from "@tauri-apps/api/webview";
import { modifiedEnterSequence } from "./modified-enter";
import { formatPosixDrop, isInsideDropPane } from "./path-drop";
import { Terminal } from "@xterm/xterm";
import { SearchAddon } from "@xterm/addon-search";
import { FitAddon } from "@xterm/addon-fit";
import "@xterm/xterm/css/xterm.css";
import "./styles.css";
import { type SessionInfo, savedName, isArchived, setArchived, forgetSession, renameSession, setupSessionSearch } from "./session-library";


const host = document.querySelector<HTMLElement>("#terminal")!;
const status = document.querySelector<HTMLElement>(".mode")!;
const profile = document.querySelector<HTMLElement>(".profile")!;
const list = document.querySelector<HTMLUListElement>("#session-list")!;
const template = document.querySelector<HTMLTemplateElement>("#session-row")!;
const add = document.querySelector<HTMLButtonElement>("#new-session")!;
const projectButton = document.querySelector<HTMLButtonElement>("#open-project")!;
const splitButton = document.querySelector<HTMLButtonElement>("#split-terminal")!;
const projectDialog = document.querySelector<HTMLDialogElement>("#project-dialog")!;
const projectForm = document.querySelector<HTMLFormElement>("#project-form")!;
const projectPath = document.querySelector<HTMLInputElement>("#project-path")!;
const projectError = document.querySelector<HTMLElement>("#project-error")!;
const projectCancel = document.querySelector<HTMLButtonElement>("#cancel-project")!;
const projectSubmit = document.querySelector<HTMLButtonElement>("#submit-project")!;
const themeButton = document.querySelector<HTMLButtonElement>("#terminal-theme")!;
const findButton = document.querySelector<HTMLButtonElement>("#terminal-find")!;
const findBar = document.querySelector<HTMLElement>(".terminal-find-bar")!;
const findQuery = document.querySelector<HTMLInputElement>("#terminal-query")!;
const findStatus = document.querySelector<HTMLElement>("#terminal-find-status")!;
const empty = document.querySelector<HTMLElement>(".empty")!;
const openEmpty = document.querySelector<HTMLButtonElement>("#open-empty")!;

interface SessionView {
  label: string;
  pane: HTMLElement;
  row: HTMLElement;
  select: HTMLButtonElement;
  actions: HTMLButtonElement;
  terminal: Terminal;
  fit: FitAddon;
  search: SearchAddon;
  message: string;
  id?: string;
  replaying?: boolean;
  info?: SessionInfo;
}
const sessionMenu = document.querySelector<HTMLElement>("#session-menu")!;
const renameItem = document.querySelector<HTMLButtonElement>("#rename-session")!;
const archiveItem = document.querySelector<HTMLButtonElement>("#archive-session")!;
const closeItem = document.querySelector<HTMLButtonElement>("#close-session")!;
let menuView: SessionView | undefined;

function dismissSessionMenu(restoreFocus = false) {
  const anchor = menuView?.actions;
  if (!anchor) return;
  menuView = undefined;
  sessionMenu.hidden = true;
  anchor.setAttribute("aria-expanded", "false");
  if (restoreFocus && anchor.isConnected && !anchor.disabled) anchor.focus();
}

function showSessionMenu(view: SessionView, last = false) {
  if (view.actions.disabled || view.row.hidden) return;
  dismissSessionMenu();
  menuView = view;
  renameItem.hidden = archiveItem.hidden = !view.id;
  sessionMenu.setAttribute("aria-label", `Actions for ${view.label}`);
  view.actions.setAttribute("aria-expanded", "true");
  sessionMenu.hidden = false;
  const anchor = view.actions.getBoundingClientRect();
  const { width, height } = sessionMenu.getBoundingClientRect();
  const edge = 6;
  sessionMenu.style.left = `${Math.max(edge, Math.min(anchor.right - width, innerWidth - width - edge))}px`;
  const below = anchor.bottom + 4;
  sessionMenu.style.top = `${below + height <= innerHeight - edge ? below : Math.max(edge, anchor.top - height - 4)}px`;
  (last || !view.id ? closeItem : renameItem).focus({ preventScroll: true });
}

sessionMenu.addEventListener("keydown", event => {
  const items = [renameItem, archiveItem, closeItem].filter(item => !item.hidden);
  const index = items.findIndex(item => item === document.activeElement);
  switch (event.key) {
    case "Escape": dismissSessionMenu(true); break;
    case "Tab": dismissSessionMenu(true); return; // Continue tabbing from the trigger.
    case "ArrowDown": items[(index + 1) % items.length].focus(); break;
    case "ArrowUp": items[(index + items.length - 1) % items.length].focus(); break;
    case "Home": items[0].focus(); break;
    case "End": items[items.length - 1].focus(); break;
    default: return;
  }
  event.preventDefault();
  event.stopPropagation();
});

function outsideSessionMenu(event: Event) {
  if (!menuView || !(event.target instanceof Node)) return;
  if (!sessionMenu.contains(event.target) && !menuView.actions.contains(event.target)) dismissSessionMenu();
}
document.addEventListener("pointerdown", outsideSessionMenu);
document.addEventListener("focusin", outsideSessionMenu);
const dismissOnLayoutChange = () => dismissSessionMenu(sessionMenu.contains(document.activeElement));
list.addEventListener("scroll", dismissOnLayoutChange);
window.addEventListener("resize", dismissOnLayoutChange);

renameItem.onclick = () => {
  const view = menuView;
  dismissSessionMenu(true);
  if (view?.id) renameSession(view.id, view.label, name => updateLabel(view, name));
};
archiveItem.onclick = () => {
  const view = menuView;
  dismissSessionMenu();
  if (!view?.id) return;
  setArchived(view.id, true);
  hideView(view);
  if (document.activeElement === document.body) active?.terminal.focus();
};
closeItem.onclick = () => {
  const view = menuView;
  dismissSessionMenu();
  if (view) {
    view.select.focus();
    void closeView(view);
  }
};

const views: SessionView[] = [];
let active: SessionView | undefined;
const splitKey = "terminal-workbench.split-pairs";
type SessionPair = [string, string];
function readSplitPairs(): SessionPair[] {
  try {
    const stored: unknown = JSON.parse(localStorage.getItem(splitKey) ?? "[]");
    if (!Array.isArray(stored)) return [];
    const used = new Set<string>();
    return stored.filter((pair): pair is SessionPair => {
      if (!Array.isArray(pair) || pair.length !== 2 || pair[0] === pair[1]
          || pair.some(id => typeof id !== "string" || used.has(id))) return false;
      pair.forEach(id => used.add(id));
      return true;
    });
  } catch { return []; }
}
let splitPairs = readSplitPairs();
let opening = false;
let splitting = false;
const activeKey = "terminal-workbench.active";
let shell = "Terminal";

const vscodeTheme = {
      background: "#181818", foreground: "#cccccc", cursor: "#cccccc",
      selectionBackground: "#264f78", black: "#000000", red: "#cd3131",
      green: "#0dbc79", yellow: "#e5e510", blue: "#2472c8", magenta: "#bc3fbc",
      cyan: "#11a8cd", white: "#e5e5e5", brightBlack: "#666666", brightRed: "#f14c4c",
      brightGreen: "#23d18b", brightYellow: "#f5f543", brightBlue: "#3b8eea",
      brightMagenta: "#d670d6", brightCyan: "#29b8db", brightWhite: "#ffffff",
    };
const macTheme = {
  ...vscodeTheme,
  background: "#25261f", foreground: "#c7c7c5", cursor: "#e7e7e2",
  selectionBackground: "#4a4940", brightBlack: "#999999", white: "#c7c7c5",
  brightWhite: "#f6f6f4", green: "#50ba69", brightGreen: "#70cf82", brightBlue: "#b0bbff",
  blue: "#a0aaf0", magenta: "#b9a1db",
};
const themeKey = "terminal-workbench.theme";
let macPalette = false;
function currentTheme() { return macPalette ? macTheme : vscodeTheme; }

function applyTheme() {
  document.documentElement.classList.toggle("mac-cli", macPalette);
  themeButton.textContent = macPalette ? "Mac CLI" : "VS Code";
  for (const view of views) view.terminal.options.theme = currentTheme();
}

function showFind() {
  if (!active) return;
  findBar.hidden = false;
  findQuery.focus();
  findQuery.select();
}

function closeFind(restoreFocus = false) {
  if (findBar.hidden) return;
  findBar.hidden = true;
  active?.search.clearDecorations();
  active?.terminal.clearSelection();
  findStatus.textContent = "";
  if (restoreFocus) active?.terminal.focus();
}

function findOutput(previous = false, incremental = false) {
  if (!active) return;
  const query = findQuery.value;
  if (!query) {
    active.search.clearDecorations();
    active.terminal.clearSelection();
    findStatus.textContent = "";
    return;
  }
  const found = previous
    ? active.search.findPrevious(query)
    : active.search.findNext(query, { incremental });
  findStatus.textContent = found ? "" : "No matches";
}

findButton.onclick = showFind;
findQuery.addEventListener("input", () => findOutput(false, true));
findBar.addEventListener("keydown", event => {
  if (event.key === "Escape") { event.preventDefault(); closeFind(true); }
  else if (event.key === "Enter" && event.target === findQuery) {
    event.preventDefault();
    findOutput(event.shiftKey);
  }
});
document.querySelector<HTMLButtonElement>("#find-next")!.onclick = () => findOutput();
document.querySelector<HTMLButtonElement>("#find-previous")!.onclick = () => findOutput(true);
document.querySelector<HTMLButtonElement>("#close-terminal-find")!.onclick = () => closeFind(true);
themeButton.onclick = () => {
  macPalette = !macPalette;
  localStorage.setItem(themeKey, macPalette ? "mac-cli" : "vs-code");
  applyTheme();
};

function mountTerminal(host: HTMLElement) {
  const terminal = new Terminal({
    disableStdin: true,
    cursorBlink: false,
    fontFamily: 'Menlo, Monaco, "Cascadia Mono", Consolas, monospace',
    fontSize: 14,
    theme: currentTheme(),
  });
  const fit = new FitAddon();
  const search = new SearchAddon();
  terminal.loadAddon(fit);
  terminal.loadAddon(search);
  // Shell output can render text and ANSI styles. Consume clipboard requests.
  terminal.parser.registerOscHandler(52, () => true);
  if (shell === "zsh") {
    terminal.attachCustomKeyEventHandler(event => {
      const sequence = modifiedEnterSequence(event);
      if (sequence === undefined) return true;
      event.preventDefault();
      // xterm input uses the same bounded onData queue as ordinary keys.
      if (!terminal.options.disableStdin) terminal.input(sequence, true);
      return false;
    });
  }
  terminal.open(host);
  fit.fit();
  return { terminal, fit, search };
}


function pairOf(view: SessionView) {
  const id = view.id;
  return id === undefined ? undefined : splitPairs.find(pair => pair.includes(id));
}

function visibleViews(): SessionView[] {
  if (!active || active.row.hidden) return [];
  const pair = pairOf(active);
  if (!pair) return [active];
  const left = views.find(view => view.id === pair[0] && !view.row.hidden);
  const right = views.find(view => view.id === pair[1] && !view.row.hidden);
  return left && right ? [left, right] : [active];
}

function forgetSplit(id: string | undefined) {
  if (id === undefined || !splitPairs.some(pair => pair.includes(id))) return;
  splitPairs = splitPairs.filter(pair => !pair.includes(id));
  saveSplits();
}

function saveSplits() { localStorage.setItem(splitKey, JSON.stringify(splitPairs)); }

function renderLayout() {
  const visible = visibleViews();
  host.classList.toggle("has-split", visible.length === 2);
  for (const view of views) {
    const index = visible.indexOf(view);
    view.pane.inert = index < 0;
    view.pane.classList.toggle("left-pane", visible.length === 2 && index === 0);
    view.pane.classList.toggle("right-pane", visible.length === 2 && index === 1);
    view.pane.classList.toggle("focused-pane", view === active);
    view.row.classList.toggle("active", view === active);
    if (view === active) view.select.setAttribute("aria-current", "true");
    else view.select.removeAttribute("aria-current");
  }
  for (const view of visible) view.fit.fit();
  splitButton.disabled = !active?.id || opening || splitting;
  splitButton.textContent = visible.length === 2 ? "Unsplit" : "Split";
  splitButton.title = visible.length === 2
    ? "Show only the focused pane; keep both sessions running (⌘D)"
    : "Open another terminal alongside this one (⌘D)";
  projectButton.disabled = opening || splitting;
}

function select(view: SessionView, focus = true) {
  if (view.row.hidden) return;
  if (active !== view) closeFind();
  findButton.disabled = false;
  active = view;
  empty.hidden = true;
  renderLayout();
  profile.textContent = view.label;
  status.textContent = view.message;
  if (view.id !== undefined) {
    localStorage.setItem(activeKey, view.id);
    if (focus) view.terminal.focus();
  }
}
new ResizeObserver(() => {
  for (const view of visibleViews()) view.fit.fit();
}).observe(host);

function setStatus(view: SessionView, message: string) {
  view.message = message;
  view.row.title = message;
  if (active === view) status.textContent = message;
}

function createView(label: string): SessionView {
  const row = template.content.firstElementChild!.cloneNode(true) as HTMLElement;
  const selectButton = row.querySelector<HTMLButtonElement>(".select-session")!;
  const actions = row.querySelector<HTMLButtonElement>(".session-actions")!;
  selectButton.querySelector("span")!.textContent = label;
  const pane = document.createElement("div");
  pane.className = "terminal-pane";
  pane.setAttribute("aria-label", label);
  host.append(pane);
  list.append(row);
  const view = { label, pane, row, select: selectButton, actions, ...mountTerminal(pane), message: "Opening…" };
  pane.addEventListener("focusin", () => {
    if (active !== view && visibleViews().includes(view)) select(view, false);
  });
  selectButton.onclick = () => select(view);
  actions.onclick = () => {
    if (menuView === view) dismissSessionMenu(true);
    else showSessionMenu(view);
  };
  actions.onkeydown = event => {
    if (!["ArrowDown", "ArrowUp"].includes(event.key)) return;
    event.preventDefault();
    showSessionMenu(view, event.key === "ArrowUp");
  };
  views.push(view);
  select(view);
  return view;
}

async function endSession(view: SessionView, message: string) {
  const id = view.id;
  if (id === undefined) return;
  view.id = undefined;
  view.actions.disabled = true;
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
    view.actions.disabled = false;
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
  const pair = splitPairs.find(candidate => candidate.includes(view.info?.id ?? ""));
  const other = active === view && pair
    ? views.find(item => item !== view && item.id && pair.includes(item.id) && !item.row.hidden)
    : undefined;
  forgetSplit(view.info?.id);
  if (active === view) closeFind();
  if (menuView === view) dismissSessionMenu();
  const hadRowFocus = view.row.contains(document.activeElement);
  views.splice(index, 1);
  view.terminal.dispose();
  view.pane.remove();
  view.row.remove();
  if (active !== view) {
    renderLayout();
    if (hadRowFocus) active?.terminal.focus();
    return;
  }
  if (other) select(other);
  else selectNeighbor(index);
}

function selectNeighbor(index: number) {
  closeFind();
  active = undefined;
  const next = views.slice(index).find(item => !item.row.hidden) ?? views.slice(0, index).reverse().find(item => !item.row.hidden);
  if (next) select(next);
  else {
    findButton.disabled = true;
    renderLayout();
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
        forgetSplit(id);
        forgetSession(id);
        if (view.row.hidden) { removeView(view); return; }
        if (menuView === view) dismissSessionMenu(true);
        view.id = undefined;
        view.terminal.options.disableStdin = true;
        view.terminal.options.cursorBlink = false;
        setStatus(view, `${shell} exited`);
        renderLayout();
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
  view.actions.title = `Actions for ${name}`;
  view.actions.setAttribute("aria-label", view.actions.title);
  if (menuView === view) sessionMenu.setAttribute("aria-label", view.actions.title);
  if (active === view) profile.textContent = name;
}

function hideView(view: SessionView) {
  if (menuView === view) dismissSessionMenu();
  forgetSplit(view.id);
  view.row.hidden = true;
  view.pane.inert = true;
  view.row.classList.remove("active");
  view.select.removeAttribute("aria-current");
  if (active === view) selectNeighbor(views.indexOf(view));
  else renderLayout();
}

function restoreView(info: SessionInfo) {
  const view = views.find(item => item.id === info.id) ?? attach(info, false);
  view.row.hidden = false;
  select(view);
}

function attach(info: SessionInfo, fresh: boolean) {
  const view = createView(savedName(info.id) ?? `${shell} ${info.number}`);
  view.info = info;
  updateLabel(view, view.label);
  view.id = info.id;
  view.actions.hidden = false;
  connectInput(view, info.id);
  if (fresh) view.terminal.options.disableStdin = false;
  void receive(view, info.id, fresh);
  return view;
}

async function openSession(options: {cwd?: string; pairWith?: SessionView; dialog?: boolean} = {}) {
  if (opening || add.disabled) return;
  const initial = options.pairWith ?? active;
  opening = true;
  add.disabled = true;
  projectSubmit.disabled = projectCancel.disabled = true;
  renderLayout();
  try {
    const info = await invoke<SessionInfo>("open_session", {
      cols: initial?.terminal.cols ?? 80, rows: initial?.terminal.rows ?? 24,
      ...(options.cwd === undefined ? {} : { cwd: options.cwd }),
    });
    const view = attach(info, true);
    const left = options.pairWith;
    if (left?.id && views.includes(left) && !left.row.hidden) {
      forgetSplit(left.id);
      splitPairs.push([left.id, info.id]);
      saveSplits();
    }
    if (options.dialog) projectDialog.close();
    select(view);
  } catch (error) {
    const message = `Could not open ${shell}: ${error}`;
    if (options.dialog) projectError.textContent = message;
    else status.textContent = message;
  } finally {
    opening = false;
    add.disabled = false;
    projectSubmit.disabled = projectCancel.disabled = false;
    renderLayout();
  }
}

function showProjectDialog() {
  if (opening || splitting || projectDialog.open) return;
  projectPath.value = "";
  projectError.textContent = "";
  projectDialog.showModal();
  projectPath.focus();
}
projectButton.onclick = showProjectDialog;
projectCancel.onclick = () => projectDialog.close();
projectDialog.addEventListener("cancel", event => { if (opening) event.preventDefault(); });
projectForm.onsubmit = event => {
  event.preventDefault();
  const cwd = projectPath.value;
  if (formatPosixDrop([cwd]) === undefined) {
    projectError.textContent = "Enter an absolute macOS folder path (starting with /).";
    return;
  }
  projectError.textContent = "";
  void openSession({ cwd, dialog: true });
};

async function toggleSplit() {
  const left = active;
  if (!left?.id || opening || splitting) return;
  if (visibleViews().length === 2) {
    forgetSplit(left.id);
    select(left);
    return;
  }
  splitting = true;
  renderLayout();
  try {
    // Ask the existing keeper. Do not type pwd/cd into the other terminal.
    const cwd = await invoke<string | null>("session_cwd", { id: left.id }).catch(() => null);
    if (!left.id || !views.includes(left) || left.row.hidden) return;
    await openSession({ cwd: cwd ?? undefined, pairWith: left });
  } finally {
    splitting = false;
    renderLayout();
  }
}
splitButton.onclick = () => void toggleSplit();

async function enableFinderDrop() {
  await getCurrentWebview().onDragDropEvent(({payload}) => {
    // The macOS Wry backend and the DOM use AppKit/viewport points, not
    // backing pixels, at the default webview zoom.
    const position = payload.type === "leave" ? undefined : payload.position;
    const inFolderDialog = position !== undefined && projectDialog.open
      && isInsideDropPane(position, projectDialog.getBoundingClientRect());
    projectDialog.classList.toggle("finder-drop-target", Boolean(inFolderDialog && payload.type !== "drop"));
    const view = position !== undefined && !document.querySelector("dialog[open]")
      && (findBar.hidden || !isInsideDropPane(position, findBar.getBoundingClientRect()))
      ? visibleViews().find(item => item.id !== undefined && !item.replaying && !item.terminal.options.disableStdin
        && isInsideDropPane(position, item.pane.getBoundingClientRect()))
      : undefined;
    for (const item of views) {
      item.pane.classList.toggle("finder-drop-target", item === view && payload.type !== "drop");
    }
    if (payload.type !== "drop") return;
    if (inFolderDialog) {
      if (payload.paths.length === 1 && formatPosixDrop(payload.paths) !== undefined) {
        projectPath.value = payload.paths[0];
        projectError.textContent = "";
        projectPath.focus();
      } else projectError.textContent = "Drop one folder at a time.";
      return;
    }
    if (!view) return;
    const text = formatPosixDrop(payload.paths);
    if (text === undefined) {
      setStatus(view, "Could not insert these paths: unsupported filename.");
      return;
    }
    select(view);
    view.terminal.paste(text);
  });
}

async function startDesktop() {
  try {
    const [name, sessions] = await Promise.all([
      invoke<string>("shell_name"), invoke<SessionInfo[]>("begin_workspace"),
    ]);
    shell = name;
    macPalette = (localStorage.getItem(themeKey) ?? (name === "zsh" ? "mac-cli" : "vs-code")) === "mac-cli";
    themeButton.hidden = false;
    applyTheme();
    if (name === "zsh") {
      projectButton.hidden = splitButton.hidden = false;
      // Restore split IDs only after the keeper has listed the current sessions.
      const live = new Set(sessions.map(info => info.id));
      splitPairs = splitPairs.filter(pair => pair.every(id => live.has(id)));
      saveSplits();
      window.addEventListener("keydown", event => {
        if (!event.metaKey || event.ctrlKey || event.altKey || event.isComposing
            || document.querySelector("dialog[open]")) return;
        const key = event.key.toLowerCase();
        if (event.shiftKey && key === "o") showProjectDialog();
        else if (event.shiftKey) return;
        else if (key === "d" && active?.id) void toggleSplit();
        else if (key === "f" && active) showFind();
        else if (key === "t" && !add.disabled && !splitting) void openSession();
        else if (key === "k" && active && findBar.hidden && active.pane.contains(document.activeElement)) active.terminal.clear();
        else return;
        event.preventDefault();
        event.stopPropagation();
      }, true);
    }
    if (name === "zsh") {
      void enableFinderDrop().catch(error => {
        console.warn("Finder drag-and-drop is unavailable:", error);
      });
    }
    setupSessionSearch(shell, () => invoke<SessionInfo[]>("begin_workspace"), restoreView, async (id, restored) => {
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
    add.onclick = openEmpty.onclick = () => { if (!splitting) void openSession(); };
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
  setStatus(preview, "Read-only preview");
  preview.terminal.writeln("Open Terminal Workbench on Windows or macOS to start a local session.");
}
