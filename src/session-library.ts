export interface SessionInfo { id: string; number: number; start_dir?: string }
export interface Room {
  id: string;
  number: number;
  name: string;
  archived: boolean;
  host_id: string | null;
  cwd: string | null;
  claude_id: string | null;
  claude_event?: string | null;
  custom_name?: boolean | null;
  deleted: boolean;
}
export interface SearchRoom { room: Room; running: boolean }


const namePrefix = "terminal-workbench.name.";
const stylePrefix = "terminal-workbench.style.";
const archivePrefix = "terminal-workbench.archived.";
const renameDialog = document.querySelector<HTMLDialogElement>("#rename-dialog")!;
const renameForm = document.querySelector<HTMLFormElement>("#rename-form")!;
const nameInput = document.querySelector<HTMLInputElement>("#session-name")!;
const archiveDialog = document.querySelector<HTMLDialogElement>("#archive-dialog")!;
const query = document.querySelector<HTMLInputElement>("#archive-query")!;
const results = document.querySelector<HTMLUListElement>("#archive-results")!;
const message = document.querySelector<HTMLElement>("#archive-message")!;

const groupInput = document.querySelector<HTMLInputElement>("#session-group")!;
const pinInput = document.querySelector<HTMLInputElement>("#session-pin")!;
const groupOptions = document.querySelector<HTMLDataListElement>("#session-groups")!;
const colors = { Default: "", Blue: "#64b5ff", Green: "#77d6a4", Gold: "#f1c564", Coral: "#ff8c86", Purple: "#bf9bff" };
const swatches = Object.entries(colors).map(([label, color]) => {
  const radio = document.createElement("input");
  radio.type = "radio";
  radio.name = "color";
  radio.value = color;
  radio.title = label;
  radio.setAttribute("aria-label", label);
  radio.style.setProperty("--icon-color", color);
  document.querySelector("#session-color")!.append(radio);
  return radio;
});

export interface SessionStyle { group: string; pinned: boolean; color: string }
export function sessionStyle(id: string): SessionStyle {
  const raw = localStorage.getItem(stylePrefix + id);
  if (raw) {
    try {
      const item = JSON.parse(raw);
      if (typeof item.group === "string" && typeof item.pinned === "boolean" && Object.values(colors).includes(item.color)) return item;
    } catch { /* Ignore invalid preferences from older installations. */ }
  }
  return { group: "", pinned: false, color: "" };
}

export function forgetStyle(id: string) { localStorage.removeItem(stylePrefix + id); }

export function savedName(id: string) { return localStorage.getItem(namePrefix + id); }
export function isArchived(id: string) { return localStorage.getItem(archivePrefix + id) === "1"; }
export function editSession(id: string, current: string, groups: Set<string>, apply: (name: string, style: SessionStyle) => Promise<void>) {
  const style = sessionStyle(id);
  groupOptions.replaceChildren(...Array.from(groups, group => new Option(group, group)));
  groupInput.value = style.group;
  pinInput.checked = style.pinned;
  for (const radio of swatches) radio.checked = radio.value === style.color;
  renameDialog.dataset.session = id;
  nameInput.value = current;
  nameInput.setCustomValidity("");
  renameForm.onsubmit = async event => {
    event.preventDefault();
    const name = nameInput.value.trim();
    if (!name) {
      nameInput.setCustomValidity("Enter a session name.");
      nameInput.reportValidity();
      return;
    }
    const group = groupInput.value.trim().normalize("NFC");
    const color = swatches.find(radio => radio.checked)!.value;
    const next = { group, color, pinned: pinInput.checked };
    const button = renameForm.querySelector<HTMLButtonElement>('[type="submit"]')!;
    button.disabled = true;
    try {
      await apply(name, next);
      localStorage.setItem(stylePrefix + id, JSON.stringify(next));
      renameDialog.close();
    }
    catch (error) { nameInput.setCustomValidity(String(error)); nameInput.reportValidity(); }
    finally { button.disabled = false; }
  };
  renameDialog.showModal();
  nameInput.select();
}
nameInput.oninput = () => nameInput.setCustomValidity("");
document.querySelector<HTMLButtonElement>("#cancel-rename")!.onclick = () => renameDialog.close();
document.querySelector<HTMLButtonElement>("#dismiss-search")!.onclick = () => archiveDialog.close();

export function setupSessionSearch(
  shell: string,
  getRooms: () => SearchRoom[],
  activate: (room: Room) => Promise<void>,
) {
  const find = document.querySelector<HTMLButtonElement>("#find-archived")!;
  const tabs = [
    document.querySelector<HTMLButtonElement>("#search-active")!,
    document.querySelector<HTMLButtonElement>("#search-archived")!,
  ];
  const panel = document.querySelector<HTMLElement>("#session-search-panel")!;
  let tabIndex = 0;
  const normalize = (value: string) => value.normalize("NFC").toLocaleLowerCase();
  function render() {
    const filter = normalize(query.value.trim());
    results.replaceChildren();
    const archived = tabIndex === 1;
    const matchingTab = getRooms().filter(entry => entry.room.archived === archived);
    for (const { room, running } of matchingTab) {
      const original = `${shell} ${room.number}`;
      const name = room.name;
      if (!normalize(name).includes(filter) && !normalize(original).includes(filter)) continue;
      const li = document.createElement("li");
      const button = document.createElement("button");
      const label = document.createElement("span");
      label.textContent = name;
      button.append(label);
      if (name !== original) {
        const detail = document.createElement("small");
        detail.textContent = original;
        button.append(detail);
      }
      const action = document.createElement("small");
      action.className = "search-result-action";
      action.textContent = (archived ? "Restore" : "Open") + (running ? "" : " · Stopped");
      button.append(action);
      button.title = `${action.textContent} ${name}`;
      button.onclick = async () => {
        button.disabled = true;
        try {
          await activate(room);
          archiveDialog.close();
        } catch (error) { message.textContent = String(error); }
        finally { button.disabled = false; }
      };
      li.append(button);
      results.append(li);
    }
    message.textContent = results.childElementCount ? "" : matchingTab.length
      ? "No matching sessions." : archived ? "No archived sessions." : "No active sessions.";
  }
  function selectTab(index: number, focus = false) {
    tabIndex = index;
    tabs.forEach((tab, i) => {
      tab.setAttribute("aria-selected", String(i === index));
      tab.tabIndex = i === index ? 0 : -1;
    });
    panel.setAttribute("aria-labelledby", tabs[index].id);
    query.setAttribute("aria-label", `Search ${index ? "archived" : "active"} sessions by name`);
    render();
    if (focus) tabs[index].focus();
  }
  tabs.forEach((tab, index) => {
    tab.onclick = () => selectTab(index);
    tab.onkeydown = event => {
      if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) return;
      event.preventDefault();
      selectTab(event.key === "Home" ? 0 : event.key === "End" ? 1 : 1 - index, true);
    };
  });
  find.disabled = false;
  find.onclick = () => {
    query.value = "";
    archiveDialog.showModal();
    selectTab(0);
    query.focus();
  };
  query.oninput = render;
  query.onkeydown = event => {
    if (event.isComposing) return;
    const first = results.querySelector("button");
    if (first && event.key === "ArrowDown") { event.preventDefault(); first.focus(); }
    if (first && event.key === "Enter") { event.preventDefault(); first.click(); }
  };
}
