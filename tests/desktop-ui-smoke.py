"""Exercise the desktop UI with mock Tauri IPC; requires Python Playwright and a running Vite server."""
import os
from playwright.sync_api import sync_playwright, expect

MOCK = r"""(() => {
  const callbacks = new Map(), listeners = new Map();
  const live = new Map(JSON.parse(sessionStorage.getItem("mock-live") ?? "[]"));
  const rooms = JSON.parse(sessionStorage.getItem("mock-rooms") ?? "[]");
  const remember = () => sessionStorage.setItem("mock-live", JSON.stringify([...live]));
  let seq = 0, sessions = Math.max(0, ...[...live.values()].map(info => info.number));
  window.writes = []; window.starts = []; window.closedSessions = [];
  window.drag = (event, x, y, paths) => callbacks.get(listeners.get("tauri://drag-" + event))(
    {event, payload: {position: {x, y}, paths}}
  );
  window.isTauri = true;
  window.__TAURI_INTERNALS__ = {
    metadata: {currentWindow: {label: "main"}, currentWebview: {label: "main"}},
    transformCallback(fn) { callbacks.set(++seq, fn); return seq; },
    async invoke(cmd, a = {}) {
      if (cmd === "plugin:event|listen") { listeners.set(a.event, a.handler); return seq; }
      if (cmd === "shell_name") return sessionStorage.getItem("shell") || "zsh";
      if (cmd === "claude_binding") return JSON.parse(sessionStorage.getItem("binding:" + a.id) || "null");
      if (cmd === "prompt_time") {
        window.checkedPrompt = a.id;
        return Date.now();
      }
      if (cmd === "begin_workspace") return [...live.values()];
      if (cmd === "list_rooms") return {rooms, skipped_ids: [], unreadable_count: 0};
      if (cmd === "save_room") {
        const index = rooms.findIndex(room => room.id === a.room.id);
        if (index < 0) rooms.push(a.room);
        else rooms[index] = a.room;
        sessionStorage.setItem("mock-rooms", JSON.stringify(rooms));
        return;
      }
      if (cmd === "session_cwd") return "/tmp/งาน โปรเจกต์/sub";
      if (cmd === "open_session") {
        window.starts.push(a);
        if (a.cwd === "/tmp/missing") throw new Error("Project folder does not exist");
        const info = {number: ++sessions, id: "session-" + sessions};
        live.set(info.id, info); remember();
        return info;
      }
      if (cmd === "read_session") {
        if (a.cursor !== 0 && a.cursor !== null) return new Promise(() => {});
        const out = new TextEncoder().encode("\u001b[38;2;176;187;255mClaude CLI\u001b[0m  ทดสอบงาน\r\nzsh % ");
        const buf = new ArrayBuffer(out.length + 13), data = new DataView(buf);
        if (a.cursor === null) data.setUint8(0, 1);
        data.setUint16(1, 80, true); data.setUint16(3, 24, true);
        data.setBigUint64(5, BigInt(out.length), true);
        new Uint8Array(buf, 13).set(out);
        return buf;
      }
      if (cmd === "write_session") { window.writes.push(a); return; }
      if (cmd === "close_session") { live.delete(a.id); remember(); window.closedSessions.push(a.id); return; }
      if (cmd === "resize_session") return;
      throw new Error(cmd);
    }
  };
})()"""

with sync_playwright() as playwright:
    executable = os.environ.get("CHROMIUM_BIN")
    browser = playwright.chromium.launch(executable_path=executable, args=["--no-sandbox"])
    page = browser.new_page(viewport={"width": 920, "height": 620}, device_scale_factor=2)
    page.add_init_script(MOCK)
    errors = []
    page.on("pageerror", lambda error: errors.append(str(error)))
    page.goto(os.environ.get("WORKBENCH_URL", "http://localhost:1420"))
    expect(page.locator(".mode")).to_have_text("Local session")
    expect(page.locator(".bar button")).to_have_count(0)
    expect(page.locator("html")).to_have_class("mac-cli")
    expect(page.get_by_role("button", name="Find sessions")).to_be_enabled()
    expect(page.get_by_role("button", name="New session")).to_be_enabled()
    page.wait_for_function("() => { try { drag('leave',0,0,[]); return true; } catch { return false; } }")
    page.keyboard.press("Meta+Shift+o")
    path = page.locator("#project-path")
    expect(path).to_be_focused()
    path.fill("relative")
    path.press("Enter")
    expect(page.locator("#project-error")).to_contain_text("absolute")
    assert page.evaluate("starts.length") == 1
    path.fill("/tmp/missing")
    path.press("Enter")
    expect(page.locator("#project-error")).to_contain_text("does not exist")
    dialog = page.locator("#project-dialog").bounding_box()
    page.evaluate("([x,y])=>drag('drop', x, y, ['/tmp/งาน โปรเจกต์'])", [dialog["x"]+10, dialog["y"]+10])
    expect(path).to_have_value("/tmp/งาน โปรเจกต์")
    assert page.evaluate("writes.length") == 0
    path.press("Enter")
    expect(page.locator(".profile")).to_have_text("zsh 2")
    assert page.evaluate("starts[2].cwd") == "/tmp/งาน โปรเจกต์"
    page.keyboard.press("Meta+d")
    expect(page.locator(".profile")).to_have_text("zsh 3")
    assert page.evaluate("starts[3].cwd") == "/tmp/งาน โปรเจกต์/sub"
    visible = page.locator(".terminal-pane:not([inert])")
    expect(visible).to_have_count(2)
    left_pane = page.locator(".left-pane")
    right_pane = page.locator(".right-pane")
    left, right = left_pane.bounding_box(), right_pane.bounding_box()
    assert left["x"] < right["x"] and left["x"] + left["width"] <= right["x"] + 1
    page.evaluate("drag('drop', 25, 130, ['/tmp/sidebar'])")
    assert page.evaluate("writes.length") == 0
    page.evaluate("([x,y])=>drag('enter',x,y,['/tmp/path'])", [left["x"]+15, 130])
    expect(left_pane).to_have_class("terminal-pane left-pane finder-drop-target")
    page.evaluate("([x,y])=>drag('drop',x,y,['/tmp/งาน 1', \"/tmp/it's here\"])", [left["x"]+15, 130])
    page.wait_for_function("writes.length === 1")
    assert page.evaluate("writes[0]") == {"id": "session-2", "data": r"'/tmp/งาน 1' '/tmp/it'\''s here'"}
    expect(page.locator(".profile")).to_have_text("zsh 2")
    page.keyboard.press("Control+c")
    page.wait_for_function("writes.length === 2")
    assert page.evaluate("writes[1]") == {"id": "session-2", "data": "\x03"}
    page.locator(".right-pane .xterm").click(position={"x": 20, "y": 20})
    expect(page.locator(".profile")).to_have_text("zsh 3")
    page.keyboard.press("Meta+f")
    query = page.locator("#terminal-query")
    expect(query).to_be_focused()
    query.fill("not found")
    expect(page.locator("#terminal-find-status")).to_have_text("No matches")
    query.fill("Claude CLI")
    expect(page.locator(".right-pane .xterm-selection > div").first).to_be_attached()
    query.press("Escape")
    for chord, expected in [
        ("Control+Enter", "\x1b[13;2u"),
        ("Shift+Enter", "\x1b[13;2u"),
        ("Control+j", "\n"),
        ("Enter", "\r"),
    ]:
        before = page.evaluate("writes.length")
        page.keyboard.press(chord)
        page.wait_for_function("count => writes.length > count", arg=before)
        assert page.evaluate("index => writes.slice(index)", before) == [{"id": "session-3", "data": expected}]
    page.reload()
    expect(page.locator(".profile")).to_have_text("zsh 3")
    expect(page.locator(".mode")).to_have_text("Local session")
    expect(visible).to_have_count(2)
    page.keyboard.press("Meta+d")
    expect(visible).to_have_count(1)
    assert page.evaluate("closedSessions.length") == 0
    expect(page.locator(".session-row")).to_have_count(3)
    page.keyboard.press("Meta+t")
    expect(page.locator(".profile")).to_have_text("zsh 4")
    page.get_by_role("button", name="Actions for zsh 4", exact=True).click()
    page.get_by_role("menuitem", name="Stop Shell", exact=True).click()
    expect(page.get_by_text("Shell stopped", exact=True)).to_be_visible()
    assert page.evaluate("closedSessions") == ["session-4"]
    page.evaluate("localStorage.setItem('terminal-workbench.theme','vs-code')")
    page.reload()
    expect(page.get_by_text("Shell stopped", exact=True)).to_be_visible()
    expect(page.locator("html")).not_to_have_class("mac-cli")
    expect(page.locator(".bar button")).to_have_count(0)
    page.get_by_role("button", name="Reopen Shell").click()
    expect(page.locator(".mode")).to_have_text("Local session")
    assert page.evaluate("starts[0].restoreHost") == "session-4"
    assert page.evaluate("writes.length") == 0
    page.locator("#about").click()
    page.locator("#notify-commands").check()
    page.keyboard.press("Escape")
    page.locator(".terminal-pane:not([inert]) .xterm").click(position={"x": 20, "y": 20})
    page.keyboard.press("Enter")
    page.wait_for_function("writes.length === 1")
    page.locator(".select-session").first.click()
    toast = page.locator("#command-finished")
    expect(toast).to_be_hidden()
    expect(toast).to_have_text("Command finished · zsh 4", timeout=12000)
    assert page.evaluate("checkedPrompt === writes[0].id")
    toast.click()
    expect(page.locator(".profile")).to_have_text("zsh 4")
    expect(toast).to_be_hidden()
    assert not errors, errors
    print("PASS: folder validation, shell start CWD, split inheritance, pane focus, safe drops, Ctrl+C, newline shortcuts, Cmd+F, unsplit, toolbar removal, and preservation of saved palette")

    # Two linked conversations in the same directory must never get mixed up.
    ids = ["12345678-1234-4123-8123-123456789012", "87654321-1234-4123-8123-123456789012"]
    def link(host, session, title, cwd="/tmp/project"):
        page.evaluate("""([host, id, title, cwd]) => sessionStorage.setItem("binding:session-" + host,
            JSON.stringify({id, event: crypto.randomUUID(), title, cwd}))""", [host,session,title,cwd])
    link(1, ids[0], "งาน Claude")
    link(2, ids[1], None)
    page.reload()
    expect(page.get_by_title("งาน Claude", exact=True)).to_be_visible()
    expect(page.get_by_title("project · 87654321", exact=True)).to_be_visible()
    page.get_by_title("งาน Claude", exact=True).click()
    page.locator("#resume-claude").click()
    page.wait_for_function("writes.length === 1")
    assert page.evaluate("writes[0].data") == "builtin cd -- '/tmp/project' && claude --resume " + ids[0]
    page.get_by_role("button", name="Actions for งาน Claude").click()
    page.locator("#rename-session").click()
    page.locator("#session-name").fill("My own room")
    page.locator("#rename-form .primary").click()
    expect(page.locator(".profile")).to_have_text("My own room")
    link(1, ids[1], "Next conversation")
    page.reload()
    expect(page.locator(".profile")).to_have_text("My own room")
    page.wait_for_function("() => JSON.parse(sessionStorage.getItem('mock-rooms')).find(r=>r.host_id==='session-1').claude_id.startsWith('87654321')")
    page.get_by_role("button", name="Actions for My own room").click()
    page.locator("#rename-session").click()
    page.locator("#follow-claude").check()
    page.locator("#rename-form .primary").click()
    expect(page.locator(".profile")).to_have_text("Next conversation")

    for platform, folder, expected in [
        ("zsh", "/tmp/it's งาน", r"builtin cd -- '/tmp/it'\''s งาน'"),
        ("PowerShell", r"C:\it's [งาน]", r"Set-Location -LiteralPath 'C:\it''s [งาน]'")
    ]:
        page.evaluate("shell=>{sessionStorage.setItem('shell',shell);localStorage.removeItem('terminal-workbench.quick-access.v1')}", platform)
        page.reload()
        expect(page.locator(".mode")).to_have_text("Local session")
        page.locator("#add-favorite").click()
        page.locator("#quick-label").fill("My project")
        page.locator("#quick-value").fill(folder)
        page.locator("#quick-form .primary").click()
        page.locator("#add-command").click()
        page.locator("#quick-example").click()
        expect(page.locator("#quick-risk")).to_be_visible()
        page.locator("#quick-form .primary").click()
        page.reload()
        expect(page.locator(".mode")).to_have_text("Local session")
        assert page.evaluate("writes.length") == 0
        page.locator(".quick-project").click()
        page.wait_for_function("writes.length === 1")
        assert page.evaluate("writes[0].data") == expected
        page.locator(".quick-command").click()
        page.wait_for_function("writes.length === 2")
        assert page.evaluate("writes[1].data") == "claude --dangerously-skip-permissions"
        page.get_by_role("button", name="Open My project in new session").click()
        page.wait_for_function("starts.length === 1")
        assert page.evaluate("starts[0].cwd") == folder
        page.get_by_role("button", name="Edit My project").click()
        page.locator("#quick-delete").click()
        expect(page.locator(".quick-project")).to_have_count(0)

        # A new SessionStart was saved just before Archive, without a read notification.
        room_name = platform + " archive test"
        page.locator(".session-row.active .session-actions").click()
        page.locator("#rename-session").click()
        page.locator("#session-name").fill(room_name)
        page.locator("#rename-form .primary").click()
        expect(page.locator(".profile")).to_have_text(room_name)
        lookup = "name => JSON.parse(sessionStorage.getItem('mock-rooms')).find(r => r.name === name)"
        saved = page.evaluate(lookup, room_name)
        host_id = saved["host_id"]
        claude = page.get_by_role("button", name="Claude", exact=True)
        claude.click()
        page.wait_for_function("writes.length >= 3")
        assert page.evaluate("writes.slice(2)") == [
            {"id": host_id, "data": "claude --dangerously-skip-permissions"}
        ]
        link(host_id.split("-")[-1], ids[0], "Late title", folder)
        page.get_by_role("button", name="Actions for " + room_name).click()
        page.locator("#archive-session").click()
        expect(page.get_by_title(room_name, exact=True)).to_be_hidden()
        assert page.evaluate("closedSessions") == [host_id]
        archived = page.evaluate(lookup, room_name)
        assert archived["archived"] and archived["id"] == saved["id"]
        assert archived["claude_id"] == ids[0] and archived["cwd"] == folder
        page.locator("#find-archived").click()
        page.locator("#search-archived").click()
        page.locator("#archive-results button").get_by_text(room_name, exact=True).click()
        expect(page.locator(".profile")).to_have_text(room_name)
        expect(page.locator(".mode")).to_have_text("Shell stopped")
        claude.click()
        expect(page.locator(".mode")).to_have_text("Open a shell before inserting a shortcut.")
        assert page.evaluate("writes.length") == 3
        assert page.evaluate("starts.length") == 1
        page.get_by_role("button", name="Resume Conversation", exact=True).click()
        expect(page.locator(".mode")).to_have_text("Local session")
        assert page.evaluate("starts.map(a => [a.cwd, a.claudeId])") == [[folder, None], [folder, ids[0]]]
        resumed = page.evaluate(lookup, room_name)
        assert resumed["id"] == saved["id"] and resumed["host_id"] != host_id and not resumed["archived"]
    print("PASS: Archive stops the selected shell, captures the last Claude link and resumes the renamed room on zsh and PowerShell")
    assert not errors, errors
    print("PASS: exact Claude links, manual names, quick access, literal project paths and no implicit Enter")
