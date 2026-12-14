"""Exercise a real local PTY, the shell wrapper and the native hook with a fake CLI."""
import json
import os
from pathlib import Path
import shlex
import shutil
import subprocess
import sys
import tempfile
import time
import uuid

windows = os.name == "nt"


def fake_claude():
    root = Path(os.environ["TWB_FIXTURE"])
    args = sys.argv[2:]
    (root / "args").write_text(json.dumps(args), encoding="utf-8")
    assert args[:2] == ["--resume", os.environ["TWB_UUID"]]
    settings = Path(args[args.index("--settings") + 1])
    assert settings.resolve().parent == root.resolve()
    hook = json.loads(settings.read_text(encoding="utf-8"))["hooks"]["SessionStart"][0]["hooks"][0]
    command = hook["command"]
    if windows:
        assert hook["shell"] == "powershell"
        launch = [shutil.which("pwsh") or "powershell", "-NoProfile", "-Command", command]
    else:
        launch = ["/bin/bash", "-c", command]
    data = {"session_id": args[1], "session_title": "งานทดสอบ", "cwd": str(Path.cwd()),
            "source": "resume", "hook_event_name": "SessionStart"}
    subprocess.run(launch, input=json.dumps(data).encode(), check=True, timeout=10)


def exercise(root):
    exe = Path("src-tauri/target/debug") / ("terminal-workbench.exe" if windows else "terminal-workbench")
    project = root / "project one"
    project.mkdir()
    cli = root / ("claude.cmd" if windows else "claude")
    script = str(Path(__file__).resolve())
    if windows:
        cli.write_text(f'@"{sys.executable}" "{script}" --fake %*\n', encoding="utf-8")
    else:
        cli.write_text(f"#!/bin/sh\nexec {shlex.quote(sys.executable)} {shlex.quote(script)} --fake \"$@\"\n")
        cli.chmod(0o700)
    chat = str(uuid.uuid4())
    env = dict(os.environ, HOME=str(root), TWB_UUID=chat, TWB_FIXTURE=str(root),
               PATH=str(root) + os.pathsep + os.environ["PATH"])
    env.pop("ZDOTDIR", None)
    assert Path(shutil.which("claude", path=env["PATH"])).resolve() == cli.resolve()
    process = subprocess.Popen([str(exe), "--session-host-v1"], env=env, stdin=subprocess.PIPE,
                               stdout=subprocess.PIPE, stderr=subprocess.PIPE)
    try:
        process.stdin.write(json.dumps({"root": str(root), "number": 1, "cols": 100, "rows": 25,
                                        "cwd": str(project), "claude_id": chat}).encode())
        process.stdin.close()
        response = json.loads(process.stdout.readline())
        assert "Ok" in response, response.get("Err")
        host_id = response["Ok"]["info"]["id"]
        record = root / (host_id + ".binding")
        deadline = time.monotonic() + 25
        while not record.exists() and time.monotonic() < deadline:
            time.sleep(0.1)
        assert record.exists(), "No hook event. Fake CLI launched: " + str((root / "args").exists())
        data = json.loads(record.read_text(encoding="utf-8"))
        assert data["id"] == chat and data["title"] == "งานทดสอบ"
        assert Path(data["cwd"]).samefile(project)
        print("PASS: shell wrapper resumed exact UUID and local hook returned title and directory")
    finally:
        if (root / "args").exists():
            time.sleep(0.4)  # let the CLI leave its project directory
        # Only this fixture's host owns the test PTY and the child job.
        if process.poll() is None:
            process.terminate()
        process.wait(timeout=10)
        if windows:
            time.sleep(0.4)


if __name__ == "__main__":
    if "--fake" in sys.argv:
        fake_claude()
    else:
        with tempfile.TemporaryDirectory(prefix="tw hook ") as test_root:
            exercise(Path(test_root).resolve())
