import { invoke } from "@tauri-apps/api/core";
import { version } from "../package.json";

const dialog = document.querySelector<HTMLDialogElement>("#about-dialog")!;
const check = document.querySelector<HTMLButtonElement>("#check-updates")!;
const status = document.querySelector<HTMLElement>("#update-status")!;
const notify = document.querySelector<HTMLInputElement>("#notify-commands")!;
const toast = document.querySelector<HTMLButtonElement>("#command-finished")!;
const key = "terminal-workbench.notify";
let dismiss = 0;

export function setupAbout() {
  const about = document.querySelector<HTMLButtonElement>("#about")!;
  about.textContent = "v" + version;
  about.hidden = false;
  about.onclick = () => dialog.showModal();
  document.querySelector("#build-version")!.textContent = "Installed version " + version;
  notify.checked = localStorage.getItem(key) === "1";
  notify.onchange = () => localStorage.setItem(key, notify.checked ? "1" : "0");
  document.querySelector<HTMLButtonElement>("#open-releases")!.onclick = () => {
    void invoke("open_releases").catch(() => { status.textContent = "Unable to open GitHub Releases."; });
  };
  check.onclick = async () => {
    check.disabled = true;
    status.textContent = "Checking GitHub…";
    const controller = new AbortController();
    const timeout = window.setTimeout(() => controller.abort(), 10000);
    try {
      const response = await fetch("https://api.github.com/repos/pwkcode/terminal-workbench/releases/latest", {
        credentials: "omit", cache: "no-store", signal: controller.signal,
      });
      if (!response.ok) throw Error();
      const tag = (await response.json()).tag_name;
      if (typeof tag !== "string" || !/^v?\d+\.\d+\.\d+$/.test(tag)) throw Error();
      const latest = tag.replace(/^v/, "");
      const diff = latest.split(".").map((n, i) => Number(n) - Number(version.split(".")[i])).find(n => n !== 0);
      status.textContent = (diff && diff > 0 ? "Update available" : "Latest stable release") + " · " + tag;
    } catch {
      status.textContent = "Could not check for updates. Try GitHub Releases.";
    } finally {
      clearTimeout(timeout);
      check.disabled = false;
    }
  };
}

// Start only after interactive submission. The timestamp is written by the
// shell when it returns to a prompt, never inferred from silence or PTY text.
export function watchCommand(id: string, completed: () => void) {
  if (!notify.checked) return;
  const started = Date.now();
  let cancelled = false;
  let timer = window.setTimeout(inspect, 5100);
  async function inspect() {
    if (cancelled || !notify.checked) return;
    const stamp = await invoke<number | null>("prompt_time", { id }).catch(() => null);
    if (cancelled || !notify.checked || stamp === null) return;
    if (stamp < started) {
      const delay = Date.now() - started < 60_000 ? 2000 : 10_000;
      timer = window.setTimeout(inspect, delay);
    }
    else if (stamp - started >= 5000) completed();
  }
  return () => { cancelled = true; clearTimeout(timer); };
}

export function announce(label: string, visit: () => void) {
  clearTimeout(dismiss);
  toast.textContent = "Command finished · " + label;
  toast.hidden = false;
  toast.onclick = () => { toast.hidden = true; visit(); };
  dismiss = window.setTimeout(() => { toast.hidden = true; }, 10000);
}
