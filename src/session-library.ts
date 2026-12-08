export interface SessionInfo { id: string; number: number }

const namePrefix = "terminal-workbench.name.";
const archivePrefix = "terminal-workbench.archived.";
const renameDialog = document.querySelector<HTMLDialogElement>("#rename-dialog")!;
const renameForm = document.querySelector<HTMLFormElement>("#rename-form")!;
const nameInput = document.querySelector<HTMLInputElement>("#session-name")!;
const archiveDialog = document.querySelector<HTMLDialogElement>("#archive-dialog")!;
const query = document.querySelector<HTMLInputElement>("#archive-query")!;
const results = document.querySelector<HTMLUListElement>("#archive-results")!;
const message = document.querySelector<HTMLElement>("#archive-message")!;

export function savedName(id: string) { return localStorage.getItem(namePrefix + id); }
export function isArchived(id: string) { return localStorage.getItem(archivePrefix + id) === "1"; }
export function setArchived(id: string, archived: boolean) {
  if (archived) localStorage.setItem(archivePrefix + id, "1");
  else localStorage.removeItem(archivePrefix + id);
}
export function forgetSession(id: string) {
  if (renameDialog.open && renameDialog.dataset.session === id) renameDialog.close();
  localStorage.removeItem(namePrefix + id);
  localStorage.removeItem(archivePrefix + id);
}

export function renameSession(id: string, current: string, apply: (name: string) => void) {
  renameDialog.dataset.session = id;
  nameInput.value = current;
  nameInput.setCustomValidity("");
  renameForm.onsubmit = event => {
    event.preventDefault();
    const name = nameInput.value.trim();
    if (!name) {
      nameInput.setCustomValidity("Enter a session name.");
      nameInput.reportValidity();
      return;
    }
    localStorage.setItem(namePrefix + id, name);
    apply(name);
    renameDialog.close();
  };
  renameDialog.showModal();
  nameInput.select();
}
nameInput.oninput = () => nameInput.setCustomValidity("");
document.querySelector<HTMLButtonElement>("#cancel-rename")!.onclick = () => renameDialog.close();
document.querySelector<HTMLButtonElement>("#dismiss-search")!.onclick = () => archiveDialog.close();

export function setupArchive(
  shell: string,
  listLive: () => Promise<SessionInfo[]>,
  restore: (info: SessionInfo) => void,
  changed: (id: string, restored: boolean) => void,
) {
  const find = document.querySelector<HTMLButtonElement>("#find-archived")!;
  let entries: SessionInfo[] = [];
  let revision = 0;
  const normalize = (value: string) => value.normalize("NFC").toLocaleLowerCase();
  function render() {
    const filter = normalize(query.value.trim());
    results.replaceChildren();
    const archived = entries.filter(info => isArchived(info.id));
    for (const info of archived) {
      const original = `${shell} ${info.number}`;
      const name = savedName(info.id) ?? original;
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
      button.title = `Restore ${name}`;
      button.onclick = async () => {
        button.disabled = true;
        const current = revision;
        try {
          const live = await listLive();
          if (!archiveDialog.open || current !== revision) return;
          entries = live;
          if (!live.some(entry => entry.id === info.id)) {
            forgetSession(info.id);
            render();
            message.textContent = "This session has exited.";
            return;
          }
          archiveDialog.close();
          setArchived(info.id, false);
          restore(info);
        } catch (error) { message.textContent = String(error); }
        finally { button.disabled = false; }
      };
      li.append(button);
      results.append(li);
    }
    message.textContent = results.childElementCount ? "" : archived.length ? "No matching sessions." : "No archived sessions.";
  }
  async function refresh() {
    const current = ++revision;
    try {
      const live = await listLive();
      if (!archiveDialog.open || current !== revision) return;
      entries = live;
      render();
    } catch (error) {
      if (archiveDialog.open && current === revision) message.textContent = String(error);
    }
  }
  find.disabled = false;
  find.onclick = () => {
    query.value = "";
    entries = [];
    results.replaceChildren();
    message.textContent = "Loading…";
    archiveDialog.showModal();
    query.focus();
    void refresh();
  };
  query.oninput = render;
  query.onkeydown = event => {
    if (event.isComposing) return;
    const first = results.querySelector("button");
    if (first && event.key === "ArrowDown") { event.preventDefault(); first.focus(); }
    if (first && event.key === "Enter") { event.preventDefault(); first.click(); }
  };
  window.addEventListener("storage", event => {
    const prefix = [namePrefix, archivePrefix].find(value => event.key?.startsWith(value));
    if (!prefix) return;
    changed(event.key!.slice(prefix.length), prefix === archivePrefix && event.newValue === null);
    if (archiveDialog.open) void refresh();
  });
}
