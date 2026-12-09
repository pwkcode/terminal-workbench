"""Benchmark the shipped local workbench keeper using its own synthetic zsh sessions.

Run only on macOS against the released app executable. No CLI accounts, user
directories, remote hooks, or existing sockets are used. Does not launch the GUI.
"""
import contextlib
import json
import os
from pathlib import Path
import select
import shlex
import socket
import statistics
import struct
import subprocess
import sys
import tempfile
import threading
import time


def clock_seconds(text):
    clock, _, days = text.rpartition("-")
    fields = [float(n) for n in days.split(":")]
    return sum(n * 60**i for i, n in enumerate(reversed(fields))) + (86400 * int(clock) if clock else 0)


def snapshot(keepers):
    all_procs = {}
    for line in subprocess.check_output(
        ["/bin/ps", "-ax", "-o", "pid=,ppid=,rss=,time="], text=True
    ).splitlines():
        pid, parent, rss, cpu = line.split()
        all_procs[int(pid)] = (int(parent), int(rss), clock_seconds(cpu))
    roots = {k.proc.pid for k in keepers}
    if roots - all_procs.keys():
        raise RuntimeError("A keeper exited during the benchmark")
    members = set(roots)
    while True:
        newer = {pid for pid, facts in all_procs.items() if facts[0] in members}
        if newer.issubset(members):
            break
        members.update(newer)
    return {
        "elapsed": time.monotonic(),
        "host_mib": sum(all_procs[p][1] for p in roots) / 1024,
        "total_mib": sum(all_procs[p][1] for p in members) / 1024,
        "host_cpu_s": sum(all_procs[p][2] for p in roots),
        "children": len(members - roots),
        "cursor": sum(k.cursor for k in keepers),
    }


def exact(sock, n):
    data = bytearray()
    while len(data) < n:
        chunk = sock.recv(n - len(data))
        if not chunk:
            raise EOFError("Incomplete keeper reply")
        data.extend(chunk)
    return data


class Keeper:
    def __init__(self, binary, work, number):
        self.cursor = 0
        self.err = None
        self.stop = threading.Event()
        env = {"HOME": str(work), "ZDOTDIR": str(work), "LANG": "en_US.UTF-8",
               "PATH": "/usr/bin:/bin:/usr/sbin:/sbin", "TERM": "xterm-256color"}
        self.proc = subprocess.Popen([binary, "--session-host-v1"], cwd=work, env=env,
                                     stdin=subprocess.PIPE, stdout=subprocess.PIPE, start_new_session=True)
        try:
            self.proc.stdin.write(json.dumps(dict(root=str(work), number=number, cols=100, rows=30, cwd=str(work))).encode())
            self.proc.stdin.close()
            if not select.select([self.proc.stdout], [], [], 10)[0]:
                raise TimeoutError("Keeper did not start")
            self.endpoint = json.loads(self.proc.stdout.readline())["Ok"]
            self.sockpath = "/tmp/terminal-workbench-" + self.endpoint["info"]["id"].replace("-", "") + ".sock"
            self.thread = threading.Thread(target=self.drain, daemon=True)
            self.thread.start()
        except Exception:
            self.proc.kill()
            self.proc.wait()
            raise

    def call(self, op):
        req = json.dumps(dict(token=self.endpoint["token"], op=op)).encode()
        with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as sock:
            sock.settimeout(6)
            sock.connect(self.sockpath)
            sock.sendall(struct.pack("<I", len(req)) + req)
            status, n = struct.unpack("<BI", exact(sock, 5))
            if n > 32 * 1024 * 1024:
                raise RuntimeError("Unbounded benchmark reply")
            data = exact(sock, n)
            sock.sendall(b"\x01")
            if status != 0:
                raise RuntimeError("Keeper rejected the benchmark request")
            return data

    def drain(self):
        try:
            while not self.stop.is_set():
                data = self.call({"Read": {"cursor": self.cursor}})
                self.cursor = struct.unpack_from("<Q", data, 5)[0]
                if data[0] & 2:
                    raise RuntimeError("Unexpected shell exit")
        except Exception as error:
            if not self.stop.is_set():
                self.err = error

    def close(self):
        self.stop.set()
        self.thread.join(timeout=8)
        try:
            self.call("Close")
            self.proc.wait(timeout=8)
        finally:
            if self.proc.poll() is None:
                self.proc.kill()
                self.proc.wait()


def run_phase(label, keepers, seconds, interval):
    snapshots = [snapshot(keepers)]
    start = time.monotonic()
    while len(snapshots) == 1 or time.monotonic() - start < seconds - 0.1:
        time.sleep(max(0, min(interval, seconds - (time.monotonic() - start))))
        if any(k.err for k in keepers):
            raise RuntimeError("A test reader disconnected: " + repr(next(k.err for k in keepers if k.err)))
        snapshots.append(snapshot(keepers))
    first, last = snapshots[0], snapshots[-1]
    duration = last["elapsed"] - first["elapsed"]
    print(json.dumps(dict(phase=label, rooms=len(keepers), seconds=round(duration),
          zsh_and_children=last["children"], start_mib=round(first["total_mib"], 2),
          end_mib=round(last["total_mib"], 2), median_mib=round(statistics.median(s["total_mib"] for s in snapshots), 2),
          max_mib=round(max(s["total_mib"] for s in snapshots), 2), host_end_mib=round(last["host_mib"], 2),
          host_core_pct=round(100 * (last["host_cpu_s"] - first["host_cpu_s"]) / duration, 3),
          output_mib=round((last["cursor"] - first["cursor"]) / (1024*1024), 2),
          rss_samples_mib=[round(s["total_mib"], 2) for s in snapshots])), flush=True)
    return last["cursor"]-first["cursor"]


def main():
    binary = str(Path(sys.argv[1]).resolve())
    idle = int(os.environ.get("BENCH_IDLE_SECONDS", "35"))
    busy = int(os.environ.get("BENCH_BUSY_SECONDS", "720"))
    python = shlex.quote(sys.executable)
    with tempfile.TemporaryDirectory(prefix="twb-soak-") as tmp, contextlib.ExitStack() as stack:
        work = Path(tmp)
        keepers = []
        for count in (1, 4, 12):
            while len(keepers) < count:
                keeper = Keeper(binary, work, len(keepers) + 1)
                stack.callback(keeper.close)
                keepers.append(keeper)
            time.sleep(2)
            run_phase("idle", keepers, idle, 10)
        # Two active panes generate 8 KiB/s each; ten other zsh rooms are idle.
        workload = work / "synthetic.py"
        workload.write_text("import os,time,sys\ntext=(b'0123456789abcdef'*7+b'\\n')*72\n"
                            "for _ in range(int(sys.argv[1])):\n os.write(1,text)\n time.sleep(1)\n")
        for keeper in keepers[:2]:
            keeper.call({"Write": f"{python} {shlex.quote(str(workload))} {busy + 10}\r"})
        time.sleep(5)
        n = run_phase("12 rooms, output in 2", keepers, busy, min(30, busy))
        if n < busy * 10000:
            raise RuntimeError("Insufficient data reached the benchmark readers")
    print(json.dumps({"cleanup":"all 12 keepers were closed"}))


if __name__ == "__main__":
    main()
