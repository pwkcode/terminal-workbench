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

const orderKey = "terminal-workbench.room-order";
interface OrderedRow extends Row { room?: { id: string } }

export function setupOrdering(views: OrderedRow[]) {
  try {
    const ids: unknown = JSON.parse(localStorage.getItem(orderKey) ?? "[]");
    if (Array.isArray(ids)) {
      const ranks = new Map(ids.map((id, i) => [id, i]));
      const rank = (item: OrderedRow) => ranks.get(item.room?.id) ?? ids.length;
      views.sort((a, b) => rank(a) - rank(b));
    }
  } catch { /* Keep the catalog order for invalid preferences. */ }

  const sameGroup = (a: Row, b: Row) => a.style.pinned === b.style.pinned &&
    (a.style.pinned || a.style.group === b.style.group);
  function move(source: OrderedRow, target: OrderedRow, after: boolean) {
    if (source === target || !views.includes(source) || !views.includes(target) ||
        source.row.hidden || target.row.hidden || !sameGroup(source, target)) return;
    views.splice(views.indexOf(source), 1);
    views.splice(views.indexOf(target) + Number(after), 0, source);
    localStorage.setItem(orderKey, JSON.stringify(views.map(item => item.room?.id)));
    arrange(views);
    source.select.focus({ preventScroll: true });
    reveal(source);
  }

  // Pointer events work alongside native Finder file drops in the WebView.
  list.addEventListener("pointerdown", event => {
    if (event.button !== 0 || !event.isPrimary) return;
    const source = views.find(item => item.select.contains(event.target as Node));
    if (!source) return;
    let target: OrderedRow | undefined;
    let after = false;
    let dragging = false;
    const clear = () => target?.row.classList.remove("drop-before", "drop-after");
    const hover = (next: PointerEvent) => {
      if (next.pointerId !== event.pointerId) return;
      if (!dragging && Math.abs(next.clientY - event.clientY) < 5) return;
      dragging = true;
      clear();
      const node = document.elementFromPoint(next.clientX, next.clientY);
      target = views.find(item => item !== source && item.row.contains(node) && sameGroup(item, source));
      if (!target) return;
      const bounds = target.row.getBoundingClientRect();
      after = next.clientY >= bounds.top + bounds.height / 2;
      target.row.classList.add(after ? "drop-after" : "drop-before");
    };
    const finish = (end: Event) => {
      window.removeEventListener("pointermove", hover);
      window.removeEventListener("pointerup", finish);
      window.removeEventListener("pointercancel", finish);
      window.removeEventListener("blur", finish);
      clear();
      if (end.type === "pointerup" && dragging && target) move(source, target, after);
    };
    window.addEventListener("pointermove", hover);
    window.addEventListener("pointerup", finish);
    window.addEventListener("pointercancel", finish);
    window.addEventListener("blur", finish);
  });
  list.addEventListener("keydown", event => {
    if (!event.altKey || (event.key !== "ArrowUp" && event.key !== "ArrowDown")) return;
    const source = views.find(item => item.select === event.target);
    if (!source) return;
    event.preventDefault();
    const group = views.filter(item => !item.row.hidden && sameGroup(source, item));
    const down = event.key === "ArrowDown";
    const target = group[group.indexOf(source) + (down ? 1 : -1)];
    if (target) move(source, target, down);
  });
}
