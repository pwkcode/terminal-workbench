use std::collections::HashSet;
use std::fs::File;
use std::io::{self, Read, Write};
use std::os::fd::{AsRawFd, FromRawFd};
use std::os::unix::{ffi::OsStrExt, process::CommandExt};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::ptr::null_mut;
use std::sync::Mutex;

fn syscall(result: i32) -> io::Result<i32> {
    if result < 0 {
        Err(io::Error::last_os_error())
    } else {
        Ok(result)
    }
}

fn dimensions(cols: u16, rows: u16) -> io::Result<libc::winsize> {
    if !(1..=1000).contains(&cols) || !(1..=1000).contains(&rows) {
        return Err(io::Error::other(
            "Terminal size must be 1–1000 cells per axis",
        ));
    }
    Ok(libc::winsize {
        ws_col: cols,
        ws_row: rows,
        ws_xpixel: 0,
        ws_ypixel: 0,
    })
}

fn kill_if_present(pid: libc::pid_t) -> io::Result<()> {
    match syscall(unsafe { libc::kill(pid, libc::SIGKILL) }) {
        Err(e) if e.raw_os_error() == Some(libc::ESRCH) => Ok(()),
        result => result.map(|_| ()),
    }
}

fn session_jobs(sid: libc::pid_t) -> io::Result<Vec<libc::pid_t>> {
    let mut pids = vec![0; 1024];
    loop {
        let count = syscall(unsafe {
            libc::proc_listallpids(pids.as_mut_ptr().cast(), size_of_val(&pids[..]) as i32)
        })? as usize;
        if count < pids.len() {
            pids.truncate(count);
            pids.retain(|&pid| pid > 0 && pid != sid && unsafe { libc::getsid(pid) } == sid);
            return Ok(pids);
        }
        pids.resize(pids.len() * 2, 0);
    }
}

// The session leader stays unreaped until job cleanup ends, reserving its SID.
// Interactive zsh creates separate process groups for foreground/background jobs.
fn stop_jobs(sid: libc::pid_t) -> io::Result<()> {
    let mut signalled = HashSet::new();
    loop {
        let mut found = false;
        for pid in session_jobs(sid)? {
            if signalled.insert(pid) && unsafe { libc::getsid(pid) } == sid {
                kill_if_present(pid)?;
                found = true;
            }
        }
        if !found {
            return Ok(());
        }
    }
}

const CLAUDE_RESUME: &str = r#"if whence -p claude >/dev/null; then
  claude --resume "$1" || print -u2 'Could not resume this Claude conversation.'
else
  print -u2 'Claude Code was not found on PATH.'
fi
if [[ -n "$_twb_state" ]]; then
  if (( ${+ZDOTDIR} )); then export TWB_ORIGINAL_ZDOTDIR=$ZDOTDIR; fi
  export ZDOTDIR="${_twb_state%.cwd}.startup"
fi
exec /bin/zsh -il"#;

pub struct Session {
    master: File,
    child: Mutex<Option<Child>>,
    _startup: Option<crate::prompt::Startup>,
}

impl Session {
    #[cfg(test)]
    pub fn open(cols: u16, rows: u16, cwd: Option<&Path>) -> io::Result<Self> {
        Self::open_with_claude(cols, rows, cwd, None, None)
    }

    pub fn open_with_claude(cols: u16, rows: u16, cwd: Option<&Path>, claude_id: Option<uuid::Uuid>, state: Option<&Path>) -> io::Result<Self> {
        let mut size = dimensions(cols, rows)?;
        let (mut master, mut slave) = (-1, -1);
        syscall(unsafe {
            libc::openpty(&mut master, &mut slave, null_mut(), null_mut(), &mut size)
        })?;
        let master = unsafe { File::from_raw_fd(master) };
        let slave = unsafe { File::from_raw_fd(slave) };
        for fd in [&master, &slave] {
            syscall(unsafe { libc::fcntl(fd.as_raw_fd(), libc::F_SETFD, libc::FD_CLOEXEC) })?;
        }
        let flags = syscall(unsafe { libc::fcntl(master.as_raw_fd(), libc::F_GETFL) })?;
        syscall(unsafe {
            libc::fcntl(master.as_raw_fd(), libc::F_SETFL, flags | libc::O_NONBLOCK)
        })?;
        let mut cmd = Command::new("/bin/zsh");
        let startup = state.map(crate::prompt::Startup::prepare).transpose()?;
        if let Some(config) = &startup {
            config.configure(&mut cmd);
        }
        cmd.arg("-il");
        if let Some(id) = claude_id {
            // Fixed program/flags, with parsed UUID passed as an argument.
            // Keep an ordinary shell on screen if Claude exits or cannot resume.
            cmd.args(["-c", CLAUDE_RESUME, "workbench-claude"]).arg(id.to_string());
        }
        cmd.env("TERM", "xterm-256color")
            .env("COLORTERM", "truecolor")
            .stdin(Stdio::from(slave.try_clone()?))
            .stdout(Stdio::from(slave.try_clone()?))
            .stderr(Stdio::from(slave));
        if let Some(cwd) = cwd {
            cmd.current_dir(cwd);
        } else if let Some(home) = std::env::var_os("HOME") {
            cmd.current_dir(home);
        }
        if std::env::var_os("LANG").is_none() {
            cmd.env("LANG", "en_US.UTF-8");
        }
        unsafe {
            // Stdio has already been installed. Only fork-safe syscalls run here.
            cmd.pre_exec(|| {
                syscall(libc::setsid())?;
                syscall(libc::ioctl(0, libc::TIOCSCTTY.into(), 0))?;
                Ok(())
            });
        }
        Ok(Self {
            master,
            child: Mutex::new(Some(cmd.spawn()?)),
            _startup: startup,
        })
    }

    // Query only this session's zsh leader, not an arbitrary process or a
    // foreground child whose CWD may differ. Keep the child reserved while
    // querying so its PID cannot be reused during this lookup.
    pub fn current_dir(&self) -> Option<PathBuf> {
        let guard = self.child.lock().ok()?;
        let pid = guard.as_ref()?.id() as libc::pid_t;
        let mut info = std::mem::MaybeUninit::<libc::proc_vnodepathinfo>::zeroed();
        let size = size_of::<libc::proc_vnodepathinfo>() as i32;
        let written = unsafe {
            libc::proc_pidinfo(
                pid,
                libc::PROC_PIDVNODEPATHINFO,
                0,
                info.as_mut_ptr().cast(),
                size,
            )
        };
        if written != size {
            return None;
        }
        let info = unsafe { info.assume_init() };
        let raw = &info.pvi_cdir.vip_path;
        // The C array is contiguous bytes, though libc may represent the
        // elements as fixed-size chunks. Keep the read within the field.
        let bytes =
            unsafe { std::slice::from_raw_parts(raw.as_ptr().cast::<u8>(), size_of_val(raw)) };
        let end = bytes.iter().position(|&c| c == 0)?;
        let path = PathBuf::from(std::ffi::OsStr::from_bytes(&bytes[..end]));
        path.is_absolute().then_some(path)
    }

    fn finish(child: &mut Option<Child>) -> io::Result<()> {
        if let Some(shell) = child.as_mut() {
            let sid = shell.id() as libc::pid_t;
            kill_if_present(sid)?;
            let jobs = stop_jobs(sid);
            shell.wait()?;
            *child = None;
            jobs?;
        }
        Ok(())
    }

    fn exited(&self) -> io::Result<bool> {
        let mut guard = self.child.lock().unwrap();
        let Some(shell) = guard.as_ref() else {
            return Ok(true);
        };
        let mut info = unsafe { std::mem::zeroed::<libc::siginfo_t>() };
        syscall(unsafe {
            libc::waitid(
                libc::P_PID,
                shell.id(),
                &mut info,
                libc::WEXITED | libc::WNOHANG | libc::WNOWAIT,
            )
        })?;
        if info.si_pid == 0 {
            return Ok(false);
        }
        Self::finish(&mut guard)?;
        Ok(true)
    }

    fn ready(&self, event: i16, timeout: i32) -> io::Result<bool> {
        let mut fd = libc::pollfd {
            fd: self.master.as_raw_fd(),
            events: event,
            revents: 0,
        };
        loop {
            match syscall(unsafe { libc::poll(&mut fd, 1, timeout) }) {
                Err(e) if e.kind() == io::ErrorKind::Interrupted => continue,
                result => return result.map(|n| n > 0),
            }
        }
    }

    pub fn read(&self) -> io::Result<Vec<u8>> {
        let mut bytes = vec![0; 16 * 1024];
        loop {
            let exited = self.exited()?;
            if self.ready(libc::POLLIN, if exited { 0 } else { 200 })? {
                match (&self.master).read(&mut bytes) {
                    Ok(n) => {
                        bytes.truncate(n);
                        return Ok(bytes);
                    }
                    Err(e) if e.raw_os_error() == Some(libc::EIO) => return Ok(Vec::new()),
                    Err(e)
                        if matches!(
                            e.kind(),
                            io::ErrorKind::WouldBlock | io::ErrorKind::Interrupted
                        ) => {}
                    Err(e) => return Err(e),
                }
            }
            if exited {
                return Ok(Vec::new());
            }
        }
    }

    pub fn write(&self, mut data: &[u8]) -> io::Result<()> {
        if data.len() > 64 * 1024 {
            return Err(io::Error::other("Input chunk too large"));
        }
        while !data.is_empty() {
            if self.exited()? {
                return Err(io::Error::other("Session has exited"));
            }
            if !self.ready(libc::POLLOUT, 200)? {
                continue;
            }
            match (&self.master).write(data) {
                Ok(0) => return Err(io::ErrorKind::WriteZero.into()),
                Ok(n) => data = &data[n..],
                Err(e)
                    if matches!(
                        e.kind(),
                        io::ErrorKind::WouldBlock | io::ErrorKind::Interrupted
                    ) => {}
                Err(e) => return Err(e),
            }
        }
        Ok(())
    }

    pub fn resize(&self, cols: u16, rows: u16) -> io::Result<()> {
        let size = dimensions(cols, rows)?;
        syscall(unsafe { libc::ioctl(self.master.as_raw_fd(), libc::TIOCSWINSZ, &size) })?;
        Ok(())
    }

    pub fn close(&self) -> io::Result<()> {
        Self::finish(&mut self.child.lock().unwrap())
    }
}

#[cfg(test)]
mod tests {
    #[test]
    fn resume_passes_only_the_bound_uuid_to_the_local_cli() {
        use std::os::unix::fs::PermissionsExt;
        let dir = std::env::temp_dir().join(format!("twb-claude-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir(&dir).unwrap();
        let exe = dir.join("claude");
        std::fs::write(&exe, "#!/bin/sh\nprintf '%s\\n' \"$@\"\nexit 19\n").unwrap();
        std::fs::set_permissions(&exe, std::fs::Permissions::from_mode(0o700)).unwrap();
        // Isolated PATH and no real Claude binary, account, network or startup RC.
        let script = CLAUDE_RESUME.split("exec /bin/zsh").next().unwrap();
        for id in [uuid::Uuid::new_v4(), uuid::Uuid::new_v4()] {
            let result = std::process::Command::new("/bin/zsh")
                .args(["-f", "-c", script, "workbench-claude"])
                .arg(id.to_string()).env("PATH", &dir).current_dir(&dir)
                .output().unwrap();
            assert!(result.status.success());
            assert_eq!(String::from_utf8(result.stdout).unwrap(), format!("--resume\n{id}\n"));
            assert!(String::from_utf8(result.stderr).unwrap().contains("Could not resume"));
        }
        std::fs::remove_dir_all(dir).unwrap();
    }

    use super::*;
    use std::time::{Duration, Instant};

    fn expect(shell: &Session, expected: &[u8]) {
        let deadline = Instant::now() + Duration::from_secs(15);
        let mut output = Vec::new();
        while Instant::now() < deadline {
            if shell.ready(libc::POLLIN, 100).unwrap() {
                // Do not call the production blocking read loop inside a
                // deadline-bound test; a spurious readiness event must not
                // bypass the test deadline.
                let mut buffer = [0; 4096];
                match (&shell.master).read(&mut buffer) {
                    Ok(0) => panic!("Early EOF"),
                    Ok(n) => output.extend_from_slice(&buffer[..n]),
                    Err(e) if matches!(e.kind(), io::ErrorKind::WouldBlock | io::ErrorKind::Interrupted) => continue,
                    Err(e) => panic!("PTY read: {e}"),
                }
                if output.windows(expected.len()).any(|w| w == expected) {
                    return;
                }
                assert!(output.len() < 512 * 1024, "Expected output missing");
            }
        }
        panic!(
            "Timed out waiting for {:?}; received {:?}",
            String::from_utf8_lossy(expected),
            String::from_utf8_lossy(&output[output.len().saturating_sub(2048)..])
        );
    }

    #[test]
    fn zsh_starts_in_the_project_and_reports_live_directory() {
        let root = std::env::temp_dir().join(format!("tw-test โปรเจกต์ {}", uuid::Uuid::new_v4()));
        let child = root.join("sub folder");
        std::fs::create_dir_all(&child).unwrap();
        let root = root.canonicalize().unwrap();
        let child = child.canonicalize().unwrap();
        let shell = Session::open(100, 30, Some(&root)).unwrap();
        struct Cleanup<'a>(&'a Session, &'a Path);
        impl Drop for Cleanup<'_> {
            fn drop(&mut self) {
                let _ = self.0.close();
                let _ = std::fs::remove_dir_all(self.1);
            }
        }
        let _cleanup = Cleanup(&shell, &root);
        shell
            .write(b"unset HISTFILE; printf 'READY%s\\n' CWD\r")
            .unwrap();
        expect(&shell, b"READYCWD");
        assert_eq!(shell.current_dir().as_ref(), Some(&root));
        shell
            .write(b"cd -- 'sub folder' && printf 'CHILD%s\\n' CWD\r")
            .unwrap();
        expect(&shell, b"CHILDCWD");
        assert_eq!(shell.current_dir().as_ref(), Some(&child));
    }

    #[test]
    fn zsh_interactive_lifecycle() {
        let shell = Session::open(100, 30, None).unwrap();
        struct Cleanup<'a>(&'a Session);
        impl Drop for Cleanup<'_> {
            fn drop(&mut self) {
                let _ = self.0.close();
            }
        }
        let _cleanup = Cleanup(&shell);
        shell
            .write("unset HISTFILE; printf '\\033[31m%s%s\\033[0m\\n' สวัสดี ครับ\r".as_bytes())
            .unwrap();
        expect(&shell, "\x1b[31mสวัสดีครับ\x1b[0m".as_bytes());
        shell.resize(93, 27).unwrap();
        shell.write(b"stty size\r").unwrap();
        expect(&shell, b"27 93");
        // Wait for the foreground child, not a marker printed by zsh before
        // the child exists. Wait for zsh's prompt before entering the next command.
        shell.write(b"PROMPT='TWB-R''EADY> '\r").unwrap();
        expect(&shell, b"TWB-READY> ");
        shell
            .write(b"/bin/sh -c 'printf \"SLEEP%s\\n\" ING; exec /bin/sleep 60'\r")
            .unwrap();
        expect(&shell, b"SLEEPING");
        eprintln!("foreground child active; interrupting");
        shell.write(b"\x03").unwrap();
        expect(&shell, b"TWB-READY> ");
        shell.write(b"printf 'AFTER%s\\n' BREAK\r").unwrap();
        expect(&shell, b"AFTERBREAK");
        eprintln!("zsh prompt usable after Ctrl+C");
        shell
            .write(b"sleep 90 & while true; do printf 'BUSY%s\\n' OUTPUT; /bin/sleep 0.02; done\r")
            .unwrap();
        expect(&shell, b"BUSYOUTPUT");
        let sid = shell.child.lock().unwrap().as_ref().unwrap().id() as i32;
        assert!(!session_jobs(sid).unwrap().is_empty());
        shell.close().unwrap();
        let deadline = Instant::now() + Duration::from_secs(3);
        while !session_jobs(sid).unwrap().is_empty() {
            assert!(Instant::now() < deadline, "Session jobs survived close");
            std::thread::sleep(Duration::from_millis(20));
        }
    }
}
