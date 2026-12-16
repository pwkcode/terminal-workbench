import { invoke, isTauri } from "@tauri-apps/api/core";
import { getCurrentWebview } from "@tauri-apps/api/webview";
import { modifiedEnterSequence } from "./modified-enter";
import { formatPosixDrop, isInsideDropPane } from "./path-drop";
import { Terminal } from "@xterm/xterm";
import { SearchAddon } from "@xterm/addon-search";
import { FitAddon } from "@xterm/addon-fit";
import "@xterm/xterm/css/xterm.css";
import "./styles.css";
import { type Room, type SessionInfo, savedName, isArchived, editSession, forgetStyle, sessionStyle, type SessionStyle, setupSessionSearch } from "./session-library";
import { directoryCommand, projectPath as isProjectPath, setupQuickAccess } from "./quick-access";
import { setupAbout, watchCommand, announce } from "./about";
import { arrange, markOutput, reveal, setupOrdering } from "./sidebar";

const host = document.querySelector<HTMLElement>("#terminal")!;
const status = document.querySelector<HTMLElement>(".mode")!;
const profile = document.querySelector<HTMLElement>(".profile")!;
const list = document.querySelector<HTMLUListElement>("#session-list")!;
const template = document.querySelector<HTMLTemplateElement>("#session-row")!;
const add = document.querySelector<HTMLButtonElement>("#new-session")!;
const projectDialog = document.querySelector<HTMLDialogElement>("#project-dialog")!;
const projectForm = document.querySelector<HTMLFormElement>("#project-form")!;
const projectPath = document.querySelector<HTMLInputElement>("#project-path")!;
const projectError = document.querySelector<HTMLElement>("#project-error")!;
const projectCancel = document.querySelector<HTMLButtonElement>("#cancel-project")!;
const projectSubmit = document.querySelector<HTMLButtonElement>("#submit-project")!;
const findBar = document.querySelector<HTMLElement>(".terminal-find-bar")!;
const findQuery = document.querySelector<HTMLInputElement>("#terminal-query")!;
const findStatus = document.querySelector<HTMLElement>("#terminal-find-status")!;
const empty = document.querySelector<HTMLElement>(".empty")!;
const openEmpty = document.querySelector<HTMLButtonElement>("#open-empty")!;

interface SessionView {
  label: string;
  style: SessionStyle;
  wake?: () => void;
  cancelNotice?: () => void;
  pane: HTMLElement;
  row: HTMLElement;
  select: HTMLButtonElement;
  actions: HTMLButtonElement;
  terminalHost: HTMLElement;
  renderer?: ReturnType<typeof mountTerminal>;
  cancelWrite?: () => void;
  message: string;
  id?: string;
  replaying?: boolean;
  room?: Room;
  stopped: HTMLElement;
  resume: HTMLButtonElement;
  reopen: HTMLButtonElement;
  badge: HTMLElement;
  saving?: boolean;
  archiving?: boolean;
  linkTitle?: string;
  syncAfterSave?: boolean;
  linkCheck?: number;
  inputListener?: { dispose(): void };
  resizeListener?: { dispose(): void };
}
const sessionMenu = document.querySelector<HTMLElement>("#session-menu")!;
const renameItem = document.querySelector<HTMLButtonElement>("#rename-session")!;
const archiveItem = document.querySelector<HTMLButtonElement>("#archive-session")!;
const closeItem = document.querySelector<HTMLButtonElement>("#close-session")!;
const linkItem = document.querySelector<HTMLButtonElement>("#link-claude")!;
const deleteItem = document.querySelector<HTMLButtonElement>("#delete-room")!;
const allMenuItems = [renameItem, archiveItem, linkItem, closeItem, deleteItem];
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
  if (!view.room || view.saving) { dismissSessionMenu(); return; }
  renameItem.hidden = false;
  archiveItem.hidden = keeperScanFailed && !view.id;
  linkItem.hidden = false;
  closeItem.hidden = !view.id;
  deleteItem.hidden = Boolean(view.id) || keeperScanFailed;
  sessionMenu.setAttribute("aria-label", `Actions for ${view.label}`);
  view.actions.setAttribute("aria-expanded", "true");
  sessionMenu.hidden = false;
  const anchor = view.actions.getBoundingClientRect();
  const { width, height } = sessionMenu.getBoundingClientRect();
  const edge = 6;
  sessionMenu.style.left = `${Math.max(edge, Math.min(anchor.right - width, innerWidth - width - edge))}px`;
  const below = anchor.bottom + 4;
  sessionMenu.style.top = `${below + height <= innerHeight - edge ? below : Math.max(edge, anchor.top - height - 4)}px`;
  const visibleItems = allMenuItems.filter(item => !item.hidden);
  (last ? visibleItems[visibleItems.length - 1] : renameItem).focus({ preventScroll: true });
}

sessionMenu.addEventListener("keydown", event => {
  const items = allMenuItems.filter(item => !item.hidden);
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
  if (!view?.room) return;
  const groups = new Set(views.map(item => item.style.group).filter(Boolean));
  const follow = document.querySelector<HTMLInputElement>("#follow-claude")!;
  const nameField = document.querySelector<HTMLInputElement>("#session-name")!;
  const automatic = view.linkTitle ?? "";
  document.querySelector<HTMLElement>("#follow-label")!.hidden = !automatic;
  follow.checked = Boolean(automatic && !hasCustomName(view.room));
  follow.onchange = () => { if (follow.checked) nameField.value = automatic; };
  nameField.oninput = () => { nameField.setCustomValidity(""); follow.checked = false; };
  editSession(view.room.id, view.label, groups, async (name, style) => {
    if (!view.room) return;
    const custom_name = follow.checked && name === automatic ? false :
      name !== view.label || hasCustomName(view.room);
    await saveRoom(view, { name, custom_name });
    view.style = style;
    updateLabel(view, name);
    arrange(views);
    reveal(view);
  });
};
archiveItem.onclick = () => {
  const view = menuView;
  dismissSessionMenu();
  if (view) void endSession(view, "archive");
};
closeItem.onclick = () => {
  const view = menuView;
  dismissSessionMenu(true);
  if (view) void endSession(view, "stop");
};

const claudeDialog = document.querySelector<HTMLDialogElement>("#claude-dialog")!;
const claudeForm = document.querySelector<HTMLFormElement>("#claude-form")!;
const claudeId = document.querySelector<HTMLInputElement>("#claude-id")!;
const claudeFolder = document.querySelector<HTMLInputElement>("#claude-folder")!;
const claudeError = document.querySelector<HTMLElement>("#claude-error")!;
const unlink = document.querySelector<HTMLButtonElement>("#claude-unlink")!;
const deleteDialog = document.querySelector<HTMLDialogElement>("#delete-room-dialog")!;
const deleteForm = document.querySelector<HTMLFormElement>("#delete-room-form")!;
const deleteError = document.querySelector<HTMLElement>("#delete-room-error")!;
let dialogRoom: SessionView | undefined;
function setDialogBusy(dialog: HTMLDialogElement, busy: boolean) {
  for (const control of dialog.querySelectorAll<HTMLInputElement | HTMLButtonElement>("input, button")) control.disabled = busy;
}
for (const dialog of [claudeDialog, deleteDialog]) {
  dialog.addEventListener("cancel", event => { if (dialogRoom?.saving) event.preventDefault(); });
}
document.querySelector<HTMLButtonElement>("#claude-cancel")!.onclick = () => claudeDialog.close();
document.querySelector<HTMLButtonElement>("#delete-room-cancel")!.onclick = () => deleteDialog.close();
linkItem.onclick = async () => {
  const view = menuView;
  dismissSessionMenu(true);
  if (!view?.room) return;
  dialogRoom = view;
  claudeError.textContent = "";
  unlink.hidden = !view.room.claude_id;
  claudeId.value = view.room.claude_id ?? "";
  claudeFolder.placeholder = shell === "zsh" ? "/Users/me/project" : "C:\\Projects\\App";
  claudeFolder.value = view.room.cwd ?? "";
  claudeDialog.showModal();
  claudeId.focus();
  if (!claudeFolder.value && view.id) {
    const cwd = await invoke<string | null>("session_cwd", { id: view.id }).catch(() => null);
    if (cwd && claudeDialog.open && dialogRoom === view && !claudeFolder.value) claudeFolder.value = cwd;
  }
};
async function editClaude(clear = false) {
  const view = dialogRoom;
  if (!view?.room || view.saving) return;
  const id = claudeId.value.trim();
  const cwd = claudeFolder.value.trim();
  claudeError.textContent = "";
  if (!clear && (!/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(id) || !isProjectPath(cwd, shell === "zsh"))) {
    claudeError.textContent = "Enter a full Claude session ID (UUID) and an absolute project folder.";
    return;
  }
  setDialogBusy(claudeDialog, true);
  try {
    await saveRoom(view, clear ? { claude_id: null } : { claude_id: id.toLowerCase(), cwd });
    view.linkTitle = undefined;
    claudeDialog.close();
  } catch (error) { claudeError.textContent = String(error); }
  finally { setDialogBusy(claudeDialog, false); }
}
claudeForm.onsubmit = event => { event.preventDefault(); void editClaude(); };
unlink.onclick = () => void editClaude(true);
deleteItem.onclick = () => {
  const view = menuView;
  dismissSessionMenu(true);
  if (!view?.room || view.id) return;
  dialogRoom = view;
  deleteError.textContent = "";
  document.querySelector<HTMLElement>("#delete-room-description")!.textContent =
    `Remove “${view.label}” from Workbench? This does not delete its Claude conversation.`;
  deleteDialog.showModal();
};
deleteForm.onsubmit = async event => {
  event.preventDefault();
  const view = dialogRoom;
  if (!view?.room || view.id || view.saving || view.actions.disabled) return;
  setDialogBusy(deleteDialog, true);
  try {
    await saveRoom(view, { deleted: true, name: "Deleted room", cwd: null, claude_id: null });
    forgetStyle(view.room.id);
    deleteDialog.close();
    removeView(view);
  } catch (error) { deleteError.textContent = String(error); }
  finally { setDialogBusy(deleteDialog, false); }
};

const views: SessionView[] = [];
let active: SessionView | undefined;
let highestRoom = 0;
let keeperScanFailed = false;

async function saveRoom(view: SessionView, patch: Partial<Room>) {
  if (!view.room || view.saving) throw Error("A room update is already in progress.");
  const room = { ...view.room, ...patch };
  view.saving = true;
  try {
    await invoke("save_room", { room });
    view.room = room;
    updateRoomControls(view);
  } finally {
    view.saving = false;
    if (view.syncAfterSave) {
      view.syncAfterSave = false;
      void syncClaude(view);
    }
  }
}

interface ClaudeBinding { event: string; id: string; title: string | null; cwd: string }

function hasCustomName(room: Room) {
  return room.custom_name ?? room.name !== shell + " " + room.number;
}

async function syncClaude(view: SessionView, finalRead = false) {
  const id = view.room?.host_id;
  if (!id || view.room?.deleted) return;
  const check = view.linkCheck = (view.linkCheck ?? 0) + 1;
  try {
    const link = await invoke<ClaudeBinding | null>("claude_binding", { id });
    if (view.archiving && !finalRead) return;
    if (!link || check !== view.linkCheck || view.room?.host_id !== id || view.room.deleted || !views.includes(view)) return;
    if (view.saving) { view.syncAfterSave = true; return; }
    const original = view.room;
    const project = link.cwd.split(/[\\/]/).filter(Boolean).pop() || "Claude";
    const title = Array.from(link.title || (Array.from(project).slice(0, 60).join("") + " · " + link.id.slice(0, 8))).slice(0, 80).join("");
    if (original.claude_event === link.event) {
      if (original.claude_id === link.id) view.linkTitle = title;
      return;
    }
    const custom = hasCustomName(original);
    const name = custom ? original.name : title;
    await saveRoom(view, {
      name, custom_name: custom, claude_id: link.id, cwd: link.cwd, claude_event: link.event,
    });
    view.linkTitle = title;
    updateLabel(view, name);
  } catch (error) {
    if (finalRead) throw error;
    if (view.room?.host_id === id) setStatus(view, "Could not sync Claude link: " + String(error));
  }
}

function updateRoomControls(view: SessionView) {
  const stopped = Boolean(view.room && !view.id);
  view.stopped.hidden = view.badge.hidden = !stopped;
  view.resume.hidden = !(stopped && view.room?.claude_id);
  view.row.classList.toggle("claude-linked", Boolean(view.room?.claude_id));
  if (stopped && keeperScanFailed) {
    view.badge.textContent = "Unknown";
    view.stopped.firstElementChild!.textContent = "Could not check the shell. Your room is saved. Reopen Workbench to retry.";
    view.reopen.disabled = view.resume.disabled = true;
  }
}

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
  for (const view of views) if (view.renderer) view.renderer.terminal.options.theme = currentTheme();
}

function showFind() {
  if (!active?.renderer) return;
  findBar.hidden = false;
  findQuery.focus();
  findQuery.select();
}

function closeFind(restoreFocus = false) {
  if (findBar.hidden) return;
  findBar.hidden = true;
  active?.renderer?.search.clearDecorations();
  active?.renderer?.terminal.clearSelection();
  findStatus.textContent = "";
  if (restoreFocus) active?.renderer?.terminal.focus();
}

function findOutput(previous = false, incremental = false) {
  const renderer = active?.renderer;
  if (!renderer) return;
  const query = findQuery.value;
  if (!query) {
    renderer.search.clearDecorations();
    renderer.terminal.clearSelection();
    findStatus.textContent = "";
    return;
  }
  const found = previous
    ? renderer.search.findPrevious(query)
    : renderer.search.findNext(query, { incremental });
  findStatus.textContent = found ? "" : "No matches";
}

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

const sizeKey = "terminal-workbench.font-size";
let fontSize = Number(localStorage.getItem(sizeKey));
if (!Number.isInteger(fontSize) || fontSize < 10 || fontSize > 28) fontSize = 14;
const sizeButton = document.querySelector<HTMLButtonElement>("#reset-size")!;
function setFontSize(value: number) {
  fontSize = Math.max(10, Math.min(28, value));
  sizeButton.textContent = fontSize + "px";
  localStorage.setItem(sizeKey, String(fontSize));
  for (const view of visibleViews()) {
    if (!view.renderer) continue;
    view.renderer.terminal.options.fontSize = fontSize;
    view.renderer.fit.fit();
  }
  active?.renderer?.terminal.focus();
}
sizeButton.textContent = fontSize + "px";
sizeButton.onclick = () => setFontSize(14);
document.querySelector<HTMLButtonElement>("#smaller")!.onclick = () => setFontSize(fontSize - 1);
document.querySelector<HTMLButtonElement>("#larger")!.onclick = () => setFontSize(fontSize + 1);

function mountTerminal(host: HTMLElement) {
  const terminal = new Terminal({
    disableStdin: true,
    cursorBlink: false,
    fontFamily: 'Menlo, Monaco, "Cascadia Mono", Consolas, monospace',
    fontSize,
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
  for (const view of visible) {
    markOutput(view, false);
    view.wake?.();
    if (!view.renderer) continue;
    if (view.renderer.terminal.options.fontSize !== fontSize) view.renderer.terminal.options.fontSize = fontSize;
    view.renderer.fit.fit();
  }
}

function select(view: SessionView, focus = true) {
  if (view.row.hidden) return;
  reveal(view);
  if (active !== view) {
    closeFind();
    dropStoppedRenderer(active);
  }
  active = view;
  empty.hidden = true;
  renderLayout();
  profile.textContent = view.label;
  status.textContent = view.message;
  if (view.id !== undefined) {
    if (focus) view.renderer?.terminal.focus();
  } else if (focus && view.room) {
    (view.resume.hidden ? view.reopen : view.resume).focus({ preventScroll: true });
  }
  if (view.room) localStorage.setItem(activeKey, view.room.id);
}
new ResizeObserver(() => {
  for (const view of visibleViews()) view.renderer?.fit.fit();
}).observe(host);

function setStatus(view: SessionView, message: string) {
  view.message = message;
  view.row.title = message;
  if (active === view) status.textContent = message;
}

function createView(label: string, style: SessionStyle = { group: "", pinned: false, color: "" }): SessionView {
  const row = template.content.firstElementChild!.cloneNode(true) as HTMLElement;
  const selectButton = row.querySelector<HTMLButtonElement>(".select-session")!;
  const actions = row.querySelector<HTMLButtonElement>(".session-actions")!;
  selectButton.querySelector("span")!.textContent = label;
  const pane = document.createElement("div");
  pane.className = "terminal-pane";
  pane.setAttribute("aria-label", label);
  host.append(pane);
  list.append(row);
  const terminalHost = document.createElement("div");
  terminalHost.style.height = "100%";
  const stopped = document.createElement("div");
  stopped.className = "room-stopped";
  stopped.hidden = true;
  const text = document.createElement("div");
  text.textContent = "The shell has stopped. The room is saved.";
  const resume = document.createElement("button");
  resume.type = "button";
  resume.textContent = "Resume Conversation";
  const reopen = document.createElement("button");
  reopen.type = "button";
  reopen.textContent = "Reopen Shell";
  stopped.append(text, resume, reopen);
  pane.append(terminalHost, stopped);
  const badge = row.querySelector<HTMLElement>(".room-state")!;
  const view: SessionView = { style, label, pane, row, select: selectButton, actions, terminalHost, stopped, resume, reopen, badge, message: "Opening…" };
  resume.onclick = () => void openSession({ roomView: view, resume: true });
  reopen.onclick = () => void openSession({ roomView: view });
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
  return view;
}

function disposeRenderer(view: SessionView) {
  view.cancelNotice?.();
  view.inputListener?.dispose();
  view.resizeListener?.dispose();
  view.wake?.();
  // xterm may never call a queued write callback after disposal.
  view.cancelWrite?.();
  view.renderer?.terminal.dispose();
  view.renderer = undefined;
}

function dropStoppedRenderer(view: SessionView | undefined) {
  if (view?.room && !view.id) disposeRenderer(view);
}

function markStopped(view: SessionView, id: string) {
  if (view.id !== id) return;
  view.wake?.();
  view.cancelNotice?.();
  view.id = undefined;
  view.replaying = false;
  view.cancelWrite?.();
  view.inputListener?.dispose();
  view.resizeListener?.dispose();
  forgetSplit(id);
  if (menuView === view) dismissSessionMenu(true);
  if (view.renderer) {
    view.renderer.terminal.options.disableStdin = true;
    view.renderer.terminal.options.cursorBlink = false;
  }
  // Leave the selected room's last output visible until the user switches away.
  // Stopped background rooms have no renderer; live background rooms are unchanged.
  if (active !== view) dropStoppedRenderer(view);
  setStatus(view, "Shell stopped");
  updateRoomControls(view);
  renderLayout();
}

async function endSession(view: SessionView, action: "stop" | "archive") {
  const id = view.id;
  const renderer = view.renderer;
  if (!view.room || view.actions.disabled || view.saving || view.row.hidden) return;
  if (!id && (action === "stop" || keeperScanFailed)) return;
  view.archiving = action === "archive";
  view.actions.disabled = view.resume.disabled = view.reopen.disabled = true;
  try {
    if (id) {
      if (renderer) renderer.terminal.options.disableStdin = true;
      setStatus(view, "Stopping shell…");
      await invoke("close_session", { id });
      markStopped(view, id);
    }
    if (action === "archive") {
      // The last SessionStart event may still be queued when the PTY closes.
      // Keep host_id for the saved binding and working directory.
      await syncClaude(view, true);
      await saveRoom(view, { archived: true });
      setStatus(view, "Shell stopped");
      hideView(view);
      if (document.activeElement === document.body) active?.renderer?.terminal.focus();
    }
  } catch (error) {
    if (id && view.id === id && renderer && view.renderer === renderer) {
      renderer.terminal.options.disableStdin = false;
    }
    setStatus(view, `${action === "archive" ? "Archive" : "Stop"} failed: ${error}`);
  } finally {
    view.archiving = false;
    view.actions.disabled = false;
    view.resume.disabled = view.reopen.disabled = keeperScanFailed;
    if (!view.id && !view.row.hidden && active === view) {
      (view.resume.hidden ? view.reopen : view.resume).focus();
    }
  }
}

function removeView(view: SessionView) {
  const index = views.indexOf(view);
  if (index < 0) return;
  if (active === view) closeFind();
  if (menuView === view) dismissSessionMenu();
  const hadRowFocus = view.row.contains(document.activeElement);
  views.splice(index, 1);
  disposeRenderer(view);
  view.pane.remove();
  view.row.remove();
  arrange(views);
  if (active !== view) {
    renderLayout();
    if (hadRowFocus) active?.renderer?.terminal.focus();
    return;
  }
  selectNeighbor(index);
}

function selectNeighbor(index: number) {
  closeFind();
  dropStoppedRenderer(active);
  active = undefined;
  const next = views.slice(index).find(item => !item.row.hidden) ?? views.slice(0, index).reverse().find(item => !item.row.hidden);
  if (next) select(next);
  else {
    renderLayout();
    profile.textContent = "";
    status.textContent = "No active session";
    empty.hidden = false;
    openEmpty.focus();
  }
}

function yieldBackground(view: SessionView, delay: number) {
  return new Promise<void>(resolve => {
    const timer = window.setTimeout(resume, delay);
    function resume() {
      window.clearTimeout(timer);
      view.wake = undefined;
      resolve();
    }
    view.wake = resume;
  });
}

async function receive(view: SessionView, id: string, fresh: boolean) {
  const renderer = view.renderer;
  if (!renderer) return;
  // A new shell starts at byte zero so xterm can answer its startup queries.
  let cursor: number | null = fresh ? 0 : null;
  let connected = false;
  try {
    while (view.id === id && view.renderer === renderer) {
      const bytes: ArrayBuffer = await invoke("read_session", { id, cursor });
      if (view.id !== id || view.renderer !== renderer) return;
      const frame = new DataView(bytes);
      const flags = frame.getUint8(0);
      if ((flags & 4) && !view.archiving) void syncClaude(view);
      const cols = frame.getUint16(1, true);
      const rows = frame.getUint16(3, true);
      cursor = Number(frame.getBigUint64(5, true));
      view.replaying = Boolean(flags & 1);
      if (view.replaying) {
        renderer.terminal.reset();
        renderer.terminal.resize(cols, rows);
      }
      if (bytes.byteLength > 13) {
        if (view.pane.inert && connected) markOutput(view, true);
        await new Promise<void>((resolve, reject) => {
          const done = () => {
            if (view.cancelWrite === done) view.cancelWrite = undefined;
            resolve();
          };
          view.cancelWrite = done;
          try { renderer.terminal.write(new Uint8Array(bytes, 13), done); }
          catch (error) {
            if (view.cancelWrite === done) view.cancelWrite = undefined;
            reject(error);
          }
        });
      }
      if (view.id !== id || view.renderer !== renderer) return;
      const restored = view.replaying;
      view.replaying = false;
      if (restored) renderer.fit.fit();
      if (flags & 2) {
        markStopped(view, id);
        return;
      }
      if (!connected && !view.archiving) {
        connectResize(view, id, { cols, rows });
        renderer.terminal.options.disableStdin = false;
        renderer.terminal.options.cursorBlink = true;
        setStatus(view, "Local session");
        if (active === view) renderer.terminal.focus();
        connected = true;
      }
      if (view.pane.inert && bytes.byteLength > 13) {
        await yieldBackground(view, bytes.byteLength >= 16384 + 13 ? 80 : 250);
      }
    }
  } catch (error) {
    if (view.id === id && view.renderer === renderer) {
      view.replaying = false;
      renderer.terminal.options.disableStdin = true;
      const current = await invoke<SessionInfo[]>("begin_workspace").catch(() => null);
      if (view.id !== id || view.renderer !== renderer) return;
      if (current && !current.some(info => info.id === id)) markStopped(view, id);
      else setStatus(view, `Disconnected: ${error}`);
    }
  }
}

function connectInput(view: SessionView, id: string) {
  const terminal = view.renderer?.terminal;
  if (!terminal) return;
  let pending = "";
  let writing = false;
  view.inputListener?.dispose();
  view.inputListener = terminal.onData(async data => {
    if (view.id !== id || view.replaying) return;
    if (pending.length + data.length > 256 * 1024) {
      setStatus(view, "Input buffer full. Send a smaller paste.");
      return;
    }
    if (data.includes("\r") && !terminal.options.disableStdin) {
      view.cancelNotice?.();
      view.cancelNotice = watchCommand(id, () => {
        if (view.id !== id || (!view.pane.inert && document.hasFocus())) return;
        announce(view.label, () => { if (views.includes(view)) select(view); });
      });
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
  const terminal = view.renderer?.terminal;
  if (!terminal) return;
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
  view.resizeListener?.dispose();
  view.resizeListener = terminal.onResize(resize);
  void resize();
}

function updateLabel(view: SessionView, name: string) {
  view.label = name;
  view.select.querySelector("span")!.textContent = name;
  view.select.title = name;
  view.select.setAttribute("aria-label", name + (view.select.classList.contains("unread") ? ", new output" : ""));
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
  disposeRenderer(view);
  markOutput(view, false);
  arrange(views);
  view.pane.inert = true;
  view.row.classList.remove("active");
  view.select.removeAttribute("aria-current");
  if (active === view) selectNeighbor(views.indexOf(view));
  else renderLayout();
}

async function activateRoom(room: Room) {
  const view = views.find(item => item.room?.id === room.id);
  if (!view?.room) return;
  if (view.room.archived) {
    // Only older archives can still have a running host.
    const live = view.id ? await invoke<SessionInfo[]>("begin_workspace") : [];
    const info = live.find(item => item.id === view.id);
    await saveRoom(view, { archived: false });
    view.row.hidden = false;
    void syncClaude(view);
    if (info) attachHost(view, info, false);
    else if (view.id) markStopped(view, view.id);
    arrange(views);
  }
  setTimeout(() => select(view), 0);
}

function mountRoom(room: Room, info?: SessionInfo, fresh = false) {
  const view = createView(room.name, sessionStyle(room.id));
  view.room = room;
  view.actions.hidden = false;
  view.row.hidden = room.archived;
  updateLabel(view, room.name);
  if (!fresh) void syncClaude(view);
  if (info && room.archived) view.id = info.id;
  else if (info) attachHost(view, info, fresh);
  else setStatus(view, keeperScanFailed ? "Shell state unavailable" : "Shell stopped");
  updateRoomControls(view);
  return view;
}

function attachHost(view: SessionView, info: SessionInfo, fresh: boolean) {
  disposeRenderer(view);
  view.renderer = mountTerminal(view.terminalHost);
  view.id = info.id;
  setStatus(view, "Connecting…");
  updateRoomControls(view);
  connectInput(view, info.id);
  if (fresh) view.renderer.terminal.options.disableStdin = false;
  void receive(view, info.id, fresh);
}

function roomFor(info: SessionInfo, migrate = false): Room {
  const number = migrate ? info.number : highestRoom + 1;
  highestRoom = Math.max(highestRoom, number);
  return {
    id: info.id, number, name: (migrate ? savedName(info.id) : null) || `${shell} ${number}`,
    archived: migrate && isArchived(info.id), host_id: info.id, cwd: info.start_dir ?? null,
    claude_id: null, custom_name: migrate && Boolean(savedName(info.id)), deleted: false,
  };
}

async function openSession(options: {cwd?: string; pairWith?: SessionView; dialog?: boolean; roomView?: SessionView; resume?: boolean} = {}) {
  if (opening || add.disabled) return;
  const reopening = options.roomView;
  if (reopening && (keeperScanFailed || !reopening.room || reopening.id || reopening.actions.disabled || reopening.saving || reopening.row.hidden)) return;
  const initial = reopening ?? options.pairWith ?? active;
  const cwd = options.cwd ?? reopening?.room?.cwd ?? undefined;
  const claudeId = options.resume ? reopening?.room?.claude_id : undefined;
  if (options.resume && !claudeId) return;
  opening = true;
  add.disabled = true;
  projectSubmit.disabled = projectCancel.disabled = true;
  if (reopening) reopening.actions.disabled = reopening.resume.disabled = reopening.reopen.disabled = true;
  renderLayout();
  let info: SessionInfo | undefined;
  try {
    info = await invoke<SessionInfo>("open_session", {
      cols: initial?.renderer?.terminal.cols ?? 80, rows: initial?.renderer?.terminal.rows ?? 24,
      ...(cwd === undefined ? {} : { cwd }),
      ...(claudeId ? { claudeId } : {}),
      ...(reopening?.room?.host_id && !claudeId ? { restoreHost: reopening.room.host_id } : {}),
    });
    let view: SessionView;
    if (reopening) {
      await saveRoom(reopening, { host_id: info.id,
        ...(reopening.room?.claude_id ? {} : { cwd: info.start_dir ?? null }),
      });
      attachHost(reopening, info, true);
      view = reopening;
      void syncClaude(view);
    } else {
      const room = roomFor(info);
      await invoke("save_room", { room });
      view = mountRoom(room, info, true);
      arrange(views);
    }
    const left = options.pairWith;
    if (left?.id && views.includes(left) && !left.row.hidden) {
      forgetSplit(left.id);
      splitPairs.push([left.id, info.id]);
      saveSplits();
    }
    if (options.dialog) projectDialog.close();
    select(view);
  } catch (error) {
    if (info && !views.some(view => view.id === info!.id)) {
      await invoke("close_session", { id: info.id }).catch(() => {});
    }
    const message = `Could not open ${shell}: ${error}`;
    if (options.dialog) projectError.textContent = message;
    else if (reopening) setStatus(reopening, message);
    else status.textContent = message;
  } finally {
    opening = false;
    add.disabled = false;
    if (reopening) reopening.actions.disabled = reopening.resume.disabled = reopening.reopen.disabled = false;
    projectSubmit.disabled = projectCancel.disabled = false;
    renderLayout();
  }
}

function insertShortcut(value: string) {
  const view = active;
  const terminal = view?.renderer?.terminal;
  if (!view?.id || !terminal || terminal.options.disableStdin || view.replaying) {
    status.textContent = "Open a shell before inserting a shortcut.";
    return;
  }
  if (!value || /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/u.test(value)) {
    setStatus(view, "Only single-line shortcuts are supported.");
    return;
  }
  terminal.focus();
  terminal.paste(value);
}

function resumeShortcut() {
  const view = active;
  if (!view?.room?.claude_id) { insertShortcut("claude --resume"); return; }
  if (!view.id) { void openSession({ roomView: view, resume: true }); return; }
  const { cwd, claude_id } = view.room;
  const mac = shell === "zsh";
  if (!cwd || !isProjectPath(cwd, mac) || !/^[0-9a-f-]{36}$/i.test(claude_id)) {
    setStatus(view, "Check the linked folder and session ID.");
    return;
  }
  const cd = directoryCommand(cwd, mac);
  const resume = "claude --resume " + claude_id;
  insertShortcut(mac ? cd + " && " + resume : "if (" + cd + " -PassThru -ErrorAction Stop) { " + resume + " }");
}

function showProjectDialog() {
  if (opening || splitting || projectDialog.open) return;
  projectPath.value = "";
  projectError.textContent = "";
  projectDialog.showModal();
  projectPath.focus();
}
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
      ? visibleViews().find(item => item.id !== undefined && !item.replaying && item.renderer && !item.renderer.terminal.options.disableStdin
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
    view.renderer?.terminal.paste(text);
  });
}

interface RoomScan { rooms: Room[]; skipped_ids: string[]; unreadable_count: number }

async function startDesktop() {
  try {
    const [name, found, scan] = await Promise.all([
      invoke<string>("shell_name"), invoke<SessionInfo[]>("begin_workspace").catch(() => null), invoke<RoomScan>("list_rooms"),
    ]);
    keeperScanFailed = found === null;
    const sessions = found ?? [];
    shell = name;
    macPalette = (localStorage.getItem(themeKey) ?? (name === "zsh" ? "mac-cli" : "vs-code")) === "mac-cli";
    applyTheme();
    const live = new Set(sessions.map(info => info.id));
    splitPairs = splitPairs.filter(pair => pair.every(id => live.has(id)));
    if (!keeperScanFailed) saveSplits();
    window.addEventListener("keydown", event => {
      const mac = name === "zsh";
      const shortcut = mac ? event.metaKey && !event.ctrlKey : event.ctrlKey && event.shiftKey && !event.metaKey;
      if (!shortcut || event.altKey || event.isComposing || document.querySelector("dialog[open]")) return;
      const key = event.key.toLowerCase();
      if (mac && event.shiftKey && key === "o") showProjectDialog();
      else if (mac && event.shiftKey) return;
      else if (key === "d" && active?.id) void toggleSplit();
      else if (key === "f" && active?.renderer) showFind();
      else if (key === "t" && !add.disabled && !splitting) void openSession();
      else if (mac && key === "k" && active?.renderer && findBar.hidden && active.pane.contains(document.activeElement)) active.renderer.terminal.clear();
      else return;
      event.preventDefault();
      event.stopPropagation();
    }, true);
    if (name === "zsh") {
      void enableFinderDrop().catch(error => {
        console.warn("Finder drag-and-drop is unavailable:", error);
      });
    }
    const selected = localStorage.getItem(activeKey);
    const stored = scan.rooms;
    const seen = new Set([...scan.skipped_ids, ...stored.flatMap(room => [room.id, room.host_id])]);
    const warning = document.querySelector<HTMLElement>("#room-storage-warning")!;
    let importErrors = 0;
    const showStorageWarning = () => {
      const messages: string[] = [];
      if (scan.unreadable_count) messages.push(`${scan.unreadable_count} saved room file(s) could not be read and were left unchanged.`);
      if (importErrors) messages.push(`${importErrors} running session(s) could not be added to the room list.`);
      warning.textContent = messages.join(" ");
      warning.hidden = messages.length === 0;
    };
    highestRoom = stored.reduce((max, room) => Math.max(max, room.number), 0);
    for (const room of stored) {
      if (!room.deleted) mountRoom(room, sessions.find(info => info.id === room.host_id));
    }
    for (const info of sessions) {
      if (seen.has(info.id)) continue;
      const room = roomFor(info, stored.length === 0);
      if (stored.length !== 0) {
        room.name = savedName(info.id) ?? room.name;
        room.custom_name = Boolean(savedName(info.id));
        room.archived = isArchived(info.id);
      }
      try {
        await invoke("save_room", { room });
        mountRoom(room, info);
      } catch { importErrors++; }
    }
    showStorageWarning();
    setupAbout();
    setupQuickAccess(shell === "zsh", {
      folder: async () => {
        const view = active;
        if (!view?.id) return view?.room?.cwd ?? null;
        return (await invoke<string | null>("session_cwd", { id: view.id }).catch(() => null)) ?? view.room?.cwd ?? null;
      },
      selection: () => active?.renderer?.terminal.getSelection() ?? "",
      insert: insertShortcut,
      open: cwd => { if (!splitting) void openSession({ cwd }); },
      resume: resumeShortcut,
    });
    setupOrdering(views);
    arrange(views);
    document.querySelector<HTMLElement>("#text-size")!.hidden = false;
    setupSessionSearch(shell, () => views.flatMap(view =>
      view.room ? [{ room: view.room, running: Boolean(view.id) }] : []), activateRoom);
    add.disabled = false;
    add.onclick = openEmpty.onclick = () => { if (!splitting) void openSession(); };
    const visible = views.filter(view => !view.row.hidden);
    if (visible.length) select(visible.find(view => view.room?.id === selected || view.id === selected) ?? visible[0]);
    else if (keeperScanFailed || scan.unreadable_count || importErrors || stored.length || views.length) selectNeighbor(0);
    else await openSession();
  } catch (error) {
    status.textContent = `Could not initialize terminal: ${error}`;
  }
}

if (isTauri()) {
  void startDesktop();
} else {
  const preview = createView("Preview");
  preview.renderer = mountTerminal(preview.terminalHost);
  select(preview);
  setStatus(preview, "Read-only preview");
  preview.renderer.terminal.writeln("Open Terminal Workbench on Windows or macOS to start a local session.");
}
