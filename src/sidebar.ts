import type { SessionStyle } from "./session-library";

interface Row {
  row: HTMLElement;
  select: HTMLButtonElement;
  style: SessionStyle;
}

const list = document.querySelector<HTMLUListElement>("#session-list")!;
const key = "terminal-workbench.collapsed.";
const headers = new Map<Row, HTMLButtonElement>();

function updateHeader(button: HTMLButtonElement) {
  const news = button.getAttribute("aria-expanded") === "false" &&
    Array.from(headers).some(([view, header]) => header === button && view.select.classList.contains("unread"));
  button.classList.toggle("unread", news);
  button.setAttribute("aria-label", button.textContent + (news ? ", new output" : ""));
}

export function markOutput(view: Row, unread: boolean) {
  if (view.select.classList.contains("unread") === unread) return;
  view.select.classList.toggle("unread", unread);
  view.select.setAttribute("aria-label", view.select.title + (unread ? ", new output" : ""));
  const header = headers.get(view);
  if (header) updateHeader(header);
}

export function reveal(view: Row) {
  if (view.row.classList.contains("folded")) headers.get(view)?.click();
  view.row.scrollIntoView({ block: "nearest" });
}

export function arrange(views: Row[]) {
  const groups = new Map<string, Row[]>();
  const pinned: Row[] = [];
  const others: Row[] = [];
  for (const view of views) {
    if (view.row.hidden) continue;
    const { group, pinned: isPinned, color } = view.style;
    view.row.style.setProperty("--icon-color", color);
    if (isPinned) pinned.push(view);
    else if (!group) others.push(view);
    else {
      if (!groups.has(group)) groups.set(group, []);
      groups.get(group)!.push(view);
    }
  }
  const items = document.createDocumentFragment();
  headers.clear();
  function section(rows: Row[], label: string, id: string) {
    if (!rows.length) return;
    if (label) {
      const li = document.createElement("li");
      const button = document.createElement("button");
      button.className = "group-toggle";
      const text = document.createElement("span");
      text.textContent = label;
      button.append(text);
      li.append(button);
      items.append(li);
      for (const view of rows) headers.set(view, button);
      function fold(collapsed: boolean) {
        for (const view of rows) view.row.classList.toggle("folded", collapsed);
        button.setAttribute("aria-expanded", String(!collapsed));
        updateHeader(button);
      }
      fold(localStorage.getItem(key + id) === "1");
      button.onclick = () => {
        const collapsed = button.getAttribute("aria-expanded") === "true";
        if (collapsed) localStorage.setItem(key + id, "1");
        else localStorage.removeItem(key + id);
        fold(collapsed);
      };
    }
    for (const view of rows) {
      if (!label) view.row.classList.remove("folded");
      view.row.classList.toggle("group-child", Boolean(label));
      items.append(view.row);
    }
  }
  section(pinned, "Pinned", "pinned");
  for (const [group, rows] of groups) section(rows, group, "group." + group);
  section(others, groups.size || pinned.length ? "Ungrouped" : "", "other");
  for (const view of views) if (view.row.hidden) items.append(view.row);
  list.replaceChildren(items);
}
