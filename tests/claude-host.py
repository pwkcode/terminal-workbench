"""Exercise a real local PTY, the shell wrapper and the native hook with a fake CLI."""
from contextlib import ExitStack
import json
import os
from pathlib import Path
import shlex
import shutil
import socket
import subprocess
import sys
import tempfile
import time
import uuid

windows = os.name == "nt"


def lock_cli(file):
    # The OS releases this lock when the fixture process exits.
    if windows:
        import msvcrt
        msvcrt.locking(file.fileno(), msvcrt.LK_NBLCK, 1)
    else:
        import fcntl
        fcntl.flock(file, fcntl.LOCK_EX | fcntl.LOCK_NB)


def close_host(endpoint):
    # Send the same local Close request used by close_session, only to this test host.
    key = uuid.UUID(endpoint["info"]["id"]).hex
    with ExitStack() as stack:
        if windows:
            stream = stack.enter_context(open(r"\\.\pipe\terminal-workbench-v1-" + key, "r+b", buffering=0))
        else:
            client = stack.enter_context(socket.socket(socket.AF_UNIX))
            client.settimeout(15)
            client.connect("/tmp/terminal-workbench-" + key + ".sock")
            stream = stack.enter_context(client.makefile("rwb", buffering=0))
        request = json.dumps({"token": endpoint["token"], "op": "Close"}).encode()
        stream.write(len(request).to_bytes(4, "little") + request)
        # A successful Close has status 0 and a zero-length payload.
        for _ in range(5):
            assert stream.read(1) == b"\0", "Session close failed"
        stream.write(b"\1")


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
    with (root / "cli.lock").open("w+b") as lock:
        lock_cli(lock)
        subprocess.run(launch, input=json.dumps(data).encode(), check=True, timeout=10)
        time.sleep(45)  # Stay active until the host closes the shell and its jobs.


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
        with (root / "cli.lock").open("r+b") as lock:
            try:
                lock_cli(lock)
            except (BlockingIOError, PermissionError):
                pass
            else:
                raise AssertionError("Fixture CLI exited before Close")
            close_host(response["Ok"])
            assert process.wait(timeout=15) == 0
            lock_cli(lock)
        assert json.loads(record.read_text(encoding="utf-8")) == data
        print("PASS: Close ended the running fixture CLI and host, preserving the Claude binding")
    finally:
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
