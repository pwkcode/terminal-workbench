"""Optional UI smoke: serve dist at 127.0.0.1:1432; pip install playwright.
Set CHROMIUM to a local Chromium binary, or run playwright install chromium.
Native IPC is mocked; the native catalog and zsh tests run in macOS CI.
"""
import os
from playwright.sync_api import sync_playwright, expect

bootstrap = r"""(() => {
 const liveKey = "mock-hosts", diskKey = "mock-rooms";
 const state = (key, fallback) => JSON.parse(localStorage.getItem(key) ?? JSON.stringify(fallback));
 const set = (key, value) => localStorage.setItem(key, JSON.stringify(value));
 const original = [
   {id:"00000000-0000-4000-a000-000000000001", number:1, start_dir:"/tmp/project"},
   {id:"00000000-0000-4000-a000-000000000002", number:2, start_dir:"/tmp/project"}
 ];
 const list = () => state(liveKey, original);
 const skipped = "00000000-0000-4000-a000-000000000003";
 window.enableDamagedRoom = () => {
   localStorage.setItem("mock-damaged", "1");
   set(liveKey, [{id: skipped, number: 3, start_dir:"/tmp/project"}]);
 };
 window.roomChatId = n=>`ba686e35-9278-4d0a-a42c-${String(n).padStart(12,"0")}`;
 window.seedStopped = () => {
   localStorage.clear();
   set(liveKey, []);
   localStorage.setItem("mock-lazy", "1");
   set(diskKey, Array.from({length:12}, (_,i)=>({
     id:`saved-room-${i+1}`, number:i+1, name:`Saved ${i+1}`, host_id:null, cwd:"/tmp/project",
     claude_id:window.roomChatId(i+1), archived:i===11, deleted:false
   })));
 };
 window.calls = [];
 window.stopAll = () => set(liveKey, []);
 window.isTauri = true;
 window.__TAURI_INTERNALS__ = {
   metadata: {currentWindow:{label:"main"},currentWebview:{label:"main"}},
   transformCallback: () => 1,
   invoke: async (cmd, args={}) => {
     window.calls.push({cmd,args});
     switch (cmd) {
       case "begin_workspace": return list();
       case "list_rooms": return {
         rooms: state(diskKey, []),
         skipped_ids: localStorage.getItem("mock-damaged") ? [skipped] : [],
         unreadable_count: localStorage.getItem("mock-damaged") ? 1 : 0,
       };
       case "save_room": {
         if (window.failArchive && args.room.archived) throw Error("archive write refused");
         const data=state(diskKey,[]);
         set(diskKey, [...data.filter(r=>r.id!==args.room.id), structuredClone(args.room)].sort((a,b)=>a.number-b.number));
         return;
       }
       case "shell_name": return "zsh";
       case "claude_binding": return null;
       case "session_cwd": return "/tmp/project";
       case "close_session":
         if (window.failClose) throw Error("close refused");
         set(liveKey, list().filter(s=>s.id!==args.id)); return;
       case "open_session": {
         const room = {id:crypto.randomUUID(),number: list().length+1,start_dir:args.cwd};
         set(liveKey,[...list(),room]); return room;
       }
       case "read_session": {
         if (!localStorage.getItem("mock-lazy")) return new Promise(()=>{});
         await new Promise(resolve=>setTimeout(resolve,args.cursor===0?20:140));
         // Deliberately allow old replies to arrive after a room is stopped.
         const data=new TextEncoder().encode("synthetic shell output\r\n");
         const frame=new ArrayBuffer(13+data.length), header=new DataView(frame);
         header.setUint16(1,80,true); header.setUint16(3,24,true);
         header.setBigUint64(5,BigInt((args.cursor??0)+data.length),true);
         new Uint8Array(frame,13).set(data);
         return frame;
       }
       case "resize_session":
       case "plugin:event|listen": return;
       default: throw Error(cmd);
     }
   }
 };
})()"""

with sync_playwright() as p:
    binary = os.environ.get("CHROMIUM")
    browser = p.chromium.launch(executable_path=binary, args=["--no-sandbox"])
    page = browser.new_page()
    page.add_init_script(bootstrap)
    errors = []
    page.on("pageerror", lambda error: errors.append(str(error)))
    page.goto("http://127.0.0.1:1432/")
    expect(page.locator("#about")).to_have_text("v0.2.3")
    page.locator("#about").click()
    expect(page.locator("#notify-commands")).not_to_be_checked()
    page.locator("#notify-commands").check()
    page.route("https://api.github.com/repos/pwkcode/terminal-workbench/releases/latest",
               lambda route: route.fulfill(json={"tag_name": "v9.1.0"}, headers={"Access-Control-Allow-Origin": "*"}))
    page.locator("#check-updates").click()
    expect(page.locator("#update-status")).to_contain_text("Update available")
    page.keyboard.press("Escape")
    rows = page.locator(".select-session")
    rows.first.drag_to(rows.last, target_position={"x": 10, "y": 26})
    expect(rows.first).to_have_attribute("title", "zsh 2")
    page.reload()
    expect(rows.first).to_have_attribute("title", "zsh 2")
    expect(page.locator("#notify-commands")).to_be_checked()
    rows.first.press("Alt+ArrowDown")
    expect(rows.first).to_have_attribute("title", "zsh 1")
    first = page.get_by_role("button", name="Actions for zsh 1", exact=True)
    first.click()
    page.get_by_role("menuitem", name="Rename…").click()
    page.locator("#session-name").fill("งานหลัก")
    page.locator("#session-group").fill("Development")
    page.locator("#session-pin").check()
    page.get_by_role("radio", name="Blue").check()
    page.get_by_role("button", name="Save", exact=True).click()
    first = page.get_by_role("button", name="Actions for งานหลัก", exact=True)
    second = page.get_by_role("button", name="Actions for zsh 2", exact=True)
    expect(page.locator(".group-toggle").first).to_have_text("Pinned")
    page.reload()
    expect(page.locator(".group-toggle").first).to_have_text("Pinned")
    expect(page.locator(".select-session svg").first).to_have_css("color", "rgb(100, 181, 255)")
    first.click()
    page.get_by_role("menuitem", name="Rename…").click()
    page.locator("#session-pin").uncheck()
    page.get_by_role("button", name="Save", exact=True).click()
    page.get_by_role("button", name="Development", exact=True).click()
    expect(first).to_be_hidden()
    page.get_by_role("button", name="Find sessions").click()
    page.locator("#archive-results button").get_by_text("งานหลัก", exact=True).click()
    expect(first).to_be_visible()
    ids = ("fa686e35-9278-4d0a-a42c-1d6e8eeea117", "8de6159f-c8df-4b78-bb01-6f40af71014d")
    for button, session_id in zip((first, second), ids):
        button.click()
        page.get_by_role("menuitem", name="Link Claude Chat…").click()
        expect(page.locator("#claude-folder")).to_have_value("/tmp/project")
        page.locator("#claude-id").fill(session_id)
        page.get_by_role("button", name="Link", exact=True).click()
        expect(page.locator("#claude-dialog")).to_be_hidden()
    # A failed close must leave the shell accessible and the catalog unchanged.
    disk = "JSON.parse(localStorage.getItem('mock-rooms'))"
    original = page.evaluate(disk)
    page.evaluate("window.failClose = true")
    first.click()
    page.locator("#archive-session").click()
    expect(page.locator(".mode")).to_contain_text("Archive failed")
    expect(first).to_be_enabled()
    expect(page.locator(".xterm")).to_have_count(2)
    assert page.evaluate(disk) == original
    page.evaluate("() => { window.failClose = false; window.failArchive = true; window.calls = []; }")

    # Closing a background shell succeeds even when the archive write fails.
    second.click()
    page.locator("#archive-session").click()
    expect(second).to_be_enabled()
    expect(page.locator(".xterm")).to_have_count(1)
    assert page.evaluate(disk) == original
    assert page.evaluate("JSON.parse(localStorage.getItem('mock-hosts')).map(s=>s.id)") == [original[0]["host_id"]]
    page.evaluate("window.failArchive = false")
    second.click()
    page.get_by_role("menuitem", name="Archive", exact=True).click()
    expect(second).to_be_hidden()
    assert page.evaluate("calls.filter(c=>c.cmd==='close_session').map(c=>c.args.id)") == [original[1]["host_id"]]
    assert page.evaluate(disk) == [original[0], dict(original[1], archived=True)]
    expect(page.locator(".profile")).to_have_text("งานหลัก")
    # Simulate relaunch with new WebView state and no keepers left, keeping only disk records.
    page.evaluate("""() => { const disk=localStorage.getItem("mock-rooms");
            localStorage.clear(); localStorage.setItem("mock-rooms", disk); stopAll(); }""")
    page.evaluate("enableDamagedRoom()")
    page.reload()
    expect(page.locator("#room-storage-warning")).to_contain_text("1 saved room file(s) could not be read")
    assert page.evaluate("calls.filter(x=>x.cmd==='save_room').length") == 0
    expect(first).to_be_visible()
    expect(page.locator(".profile")).to_have_text("งานหลัก")
    expect(page.get_by_text("Shell stopped", exact=True)).to_be_visible()
    assert page.evaluate("calls.filter(x=>x.cmd==='open_session').length") == 0
    page.get_by_role("button", name="Resume Conversation", exact=True).click()
    expect(page.get_by_text("Connecting…", exact=True)).to_be_visible()
    launched = page.evaluate("calls.find(x=>x.cmd==='open_session').args")
    assert launched["claudeId"] == ids[0] and launched["cwd"] == "/tmp/project"
    first.click()
    page.get_by_role("menuitem", name="Stop Shell", exact=True).click()
    expect(first).to_be_visible()
    expect(page.get_by_text("Shell stopped", exact=True)).to_be_visible()
    page.get_by_role("button", name="Find sessions").click()
    page.get_by_role("tab", name="Archived").click()
    page.get_by_role("searchbox").fill("ZSH 2")
    page.locator("#archive-results button").get_by_text("zsh 2", exact=True).click()
    expect(second).to_be_visible()
    expect(page.locator(".profile")).to_have_text("zsh 2")
    assert page.evaluate("calls.filter(x=>x.cmd==='open_session').length") == 1
    page.get_by_role("button", name="Resume Conversation", exact=True).click()
    expect(page.get_by_text("Connecting…", exact=True)).to_be_visible()
    assert page.evaluate("calls.filter(x=>x.cmd==='open_session').map(x=>x.args.claudeId)") == list(ids)
    page.reload()
    expect(second).to_be_visible()
    expect(page.locator(".profile")).to_have_text("zsh 2")
    assert page.evaluate("calls.filter(x=>x.cmd==='open_session').length") == 0
    first.click()
    page.get_by_role("menuitem", name="Delete Room…").click()
    page.get_by_role("button", name="Cancel", exact=True).click()
    expect(first).to_be_visible()
    assert not errors, errors
    print("PASS: room survives stopped keepers and reload, two exact Claude links in one folder, archive/restore, stop, and reattach without duplicate launch")

    page.evaluate("seedStopped()")
    page.reload()
    expect(page.locator(".session-row")).to_have_count(12)
    expect(page.locator(".xterm")).to_have_count(0)
    first_saved=page.locator(".select-session").filter(has_text="Saved 1").first
    second_saved=page.get_by_title("Saved 2", exact=True)
    first_saved.click()
    expect(page.locator(".xterm")).to_have_count(0)
    assert page.evaluate("calls.filter(x=>x.cmd==='open_session').length") == 0
    page.get_by_role("button", name="Find sessions").click()
    page.get_by_role("tab",name="Archived").click()
    page.get_by_role("searchbox").fill("Saved 12")
    page.locator("#archive-results button").get_by_text("Saved 12",exact=True).click()
    expect(page.locator(".profile")).to_have_text("Saved 12")
    expect(page.locator(".xterm")).to_have_count(0)
    saved_menu=page.get_by_role("button",name="Actions for Saved 12",exact=True)
    for _ in range(3):
        page.get_by_role("button",name="Resume Conversation",exact=True).click()
        expect(page.locator(".xterm")).to_have_count(1)
        expect(page.get_by_text("Local session",exact=True)).to_be_visible()
        saved_menu.click()
        page.get_by_role("menuitem",name="Stop Shell",exact=True).click()
        expect(page.get_by_text("Shell stopped",exact=True)).to_be_visible()
        second_saved.click()
        expect(page.locator(".xterm")).to_have_count(0)
        page.get_by_title("Saved 12",exact=True).click()
    assert page.evaluate("calls.filter(x=>x.cmd==='open_session').map(x=>x.args.claudeId)") == [
        page.evaluate("roomChatId(12)")
    ] * 3
    assert not errors, errors
    print("PASS: 12 stopped room rows and archived restore without xterm, repeated resume/stop with late replies")
