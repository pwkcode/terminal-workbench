type Entry = { kind: "project" | "command"; name: string; value: string };
interface Actions {
  folder: () => Promise<string | null>;
  selection: () => string;
  insert: (value: string) => void;
  open: (cwd: string) => void;
  resume: () => void;
}
const claudeCommand = "claude --dangerously-skip-permissions";
const unsafeText = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/u;
export function projectPath(value: string, mac: boolean) {
  return value.length <= 4096 && !unsafeText.test(value) && (mac ? value.startsWith("/") :
    /^[a-z]:[\\/]/i.test(value) && !/[\u2018-\u201b]/u.test(value));
}

export function directoryCommand(path: string, mac: boolean) {
  if (!projectPath(path, mac)) throw Error("Choose an absolute local folder.");
  return mac ? "builtin cd -- '" + path.replace(/'/g, "'\\''") + "'" :
    "Set-Location -LiteralPath '" + path.replace(/'/g, "''") + "'";
}

export function setupQuickAccess(mac: boolean, actions: Actions) {
  const key = "terminal-workbench.quick-access.v1";
  const panel = document.querySelector<HTMLElement>("#quick-access")!;
  const list = document.querySelector<HTMLUListElement>("#quick-list")!;
  const dialog = document.querySelector<HTMLDialogElement>("#quick-dialog")!;
  const form = document.querySelector<HTMLFormElement>("#quick-form")!;
  const name = document.querySelector<HTMLInputElement>("#quick-label")!;
  const value = document.querySelector<HTMLInputElement>("#quick-value")!;
  const example = document.querySelector<HTMLButtonElement>("#quick-example")!;
  const remove = document.querySelector<HTMLButtonElement>("#quick-delete")!;
  const error = document.querySelector<HTMLElement>("#quick-error")!;
  const risk = document.querySelector<HTMLElement>("#quick-risk")!;
  let entries: Entry[] = [];
  function valid(item: Entry) {
    return item && typeof item.name === "string" && item.name.length <= 60 && !unsafeText.test(item.name)
      && typeof item.value === "string" && item.value.trim() && item.value.length <= 2048
      && !unsafeText.test(item.value) && (item.kind === "command" ||
        (item.kind === "project" && projectPath(item.value, mac)));
  }
  try {
    const saved = JSON.parse(localStorage.getItem(key) ?? "[]");
    if (Array.isArray(saved)) entries = saved.filter(valid);
  } catch { /* Ignore malformed device preferences. */ }

  function button(text: string, title: string, action: () => void) {
    const node = document.createElement("button");
    node.textContent = text;
    node.title = title;
    node.onclick = action;
    return node;
  }
  function render() {
    list.replaceChildren();
    for (const entry of entries) {
      const row = document.createElement("li");
      const folder = entry.kind === "project";
      const command = folder ? directoryCommand(entry.value, mac) : entry.value;
      const use = button(entry.name, "Insert " + command, () => actions.insert(command));
      use.className = folder ? "quick-project" : "quick-command";
      row.append(use);
      if (folder) {
        const open = button("+", "Open in new session", () => actions.open(entry.value));
        open.setAttribute("aria-label", "Open " + entry.name + " in new session");
        row.append(open);
      }
      const edit = button("⋯", "Edit shortcut", () => show(entry.kind, entry));
      edit.setAttribute("aria-label", "Edit " + entry.name);
      row.append(edit);
      list.append(row);
    }
  }

  function commit(next: Entry[]) {
    try { localStorage.setItem(key, JSON.stringify(next)); }
    catch { error.textContent = "Could not save shortcuts on this device."; return; }
    entries = next;
    render();
    dialog.close();
  }
  function show(kind: Entry["kind"], current?: Entry) {
    const folder = kind === "project";
    document.querySelector("#quick-title")!.textContent = folder ? "Favorite project" : "Save command";
    document.querySelector("#quick-kind")!.textContent = folder ? "Absolute project folder" : "Command";
    document.querySelector("#quick-hint")!.textContent = folder
      ? "Click a favorite to insert cd. Use + to open a new session there."
      : "Saved on this device as plain text. Avoid passwords and keys. Press Enter in the terminal to run.";
    error.textContent = "";
    name.value = current?.name ?? "";
    const selected = !folder && !current ? actions.selection().trim() : "";
    value.value = current?.value ?? (selected.length <= 2048 && !unsafeText.test(selected) ? selected : "");
    value.placeholder = folder ? (mac ? "/Users/me/project" : "C:\\Projects\\App") : "npm run build";
    example.hidden = folder;
    const updateRisk = () => { risk.hidden = folder || !value.value.includes("--dangerously-skip-permissions"); };
    value.oninput = updateRisk;
    example.onclick = () => { value.value = claudeCommand; updateRisk(); value.focus(); };
    updateRisk();
    remove.hidden = !current;
    remove.onclick = () => commit(entries.filter(item => item !== current));
    form.onsubmit = event => {
      event.preventDefault();
      const text = value.value.trim();
      const fallback = folder ? text.split(/[\\/]/).filter(Boolean).pop() || text : text;
      const item: Entry = { kind, name: name.value.trim() || fallback.slice(0, 60), value: text };
      if (!valid(item)) {
        error.textContent = folder ? "Choose an absolute local folder." : "Enter a single line without control characters.";
        return;
      }
      if (entries.some(other => other !== current && other.kind === kind && other.value === text)) {
        error.textContent = "This shortcut is already saved.";
        return;
      }
      commit(current ? entries.map(other => other === current ? item : other) : [...entries, item]);
    };
    dialog.showModal();
    value.focus();
    if (folder && !current) {
      const submission = form.onsubmit;
      void actions.folder().then(path => {
        if (path && dialog.open && form.onsubmit === submission && !value.value) value.value = path;
      });
    }
  }
  document.querySelector<HTMLButtonElement>("#quick-cancel")!.onclick = () => dialog.close();
  document.querySelector<HTMLButtonElement>("#add-favorite")!.onclick = () => show("project");
  document.querySelector<HTMLButtonElement>("#add-command")!.onclick = () => show("command");
  const claude = document.querySelector<HTMLButtonElement>("#new-claude")!;
  claude.title = `Insert ${claudeCommand} without pressing Enter. Skips Claude permission prompts.`;
  claude.onclick = () => actions.insert(claudeCommand);
  document.querySelector<HTMLButtonElement>("#resume-claude")!.onclick = actions.resume;
  panel.hidden = false;
  render();
}
