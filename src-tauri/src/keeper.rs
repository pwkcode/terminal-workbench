use interprocess::local_socket::{
    ListenerOptions, Name,
    tokio::{Stream, prelude::*},
};
use serde::{Deserialize, Serialize};
use std::{
    collections::VecDeque,
    fs::{self, File, OpenOptions},
    io::{self, BufRead, Read, Write},
    path::{Path, PathBuf},
    process::{Command, Stdio},
    sync::{Arc, Mutex},
    time::Duration,
};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::sync::watch;
use uuid::Uuid;

#[cfg(windows)]
use crate::conpty::Session;
#[cfg(target_os = "macos")]
use crate::macpty::Session;

const HISTORY: usize = 1024 * 1024;
const CHUNK: usize = 16 * 1024;
const MAX_REQUEST: usize = 512 * 1024;
const MAX_RESPONSE: usize = 32 * 1024 * 1024;
const SNAPSHOT: u8 = 1;
pub const EOF: u8 = 2;

#[derive(Clone, Serialize, Deserialize)]
pub struct Info {
    pub id: Uuid,
    pub number: u32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub start_dir: Option<PathBuf>,
}

#[derive(Clone, Serialize, Deserialize)]
pub struct Endpoint {
    pub info: Info,
    token: Uuid,
}

#[derive(Serialize, Deserialize)]
struct Launch {
    root: PathBuf,
    number: u32,
    cols: u16,
    rows: u16,
    #[serde(default)]
    cwd: Option<PathBuf>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    claude_id: Option<Uuid>,
}

#[derive(Serialize, Deserialize)]
pub enum Operation {
    Read {
        cursor: Option<u64>,
    },
    Write(String),
    Resize {
        cols: u16,
        rows: u16,
    },
    Close,
    BindClaude(crate::claude::Binding),
    #[cfg(target_os = "macos")]
    CurrentDir,
}
#[derive(Serialize, Deserialize)]
struct Request {
    token: Uuid,
    op: Operation,
}

#[cfg(windows)]
fn socket_name(id: Uuid) -> io::Result<Name<'static>> {
    format!("terminal-workbench-v1-{}", id.simple())
        .to_ns_name::<interprocess::local_socket::GenericNamespaced>()
}
#[cfg(target_os = "macos")]
fn socket_name(id: Uuid) -> io::Result<Name<'static>> {
    format!("/tmp/terminal-workbench-{}.sock", id.simple())
        .to_fs_name::<interprocess::local_socket::GenericFilePath>()
}
fn record(root: &Path, id: Uuid, ext: &str) -> PathBuf {
    root.join(format!("{id}.{ext}"))
}

pub fn prepare(root: &Path) -> io::Result<()> {
    let mut dir = fs::DirBuilder::new();
    dir.recursive(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::DirBuilderExt;
        dir.mode(0o700);
    }
    dir.create(root)
}

pub fn list(root: &Path) -> io::Result<Vec<Endpoint>> {
    let mut found = Vec::new();
    for entry in fs::read_dir(root)? {
        let path = entry?.path();
        if path.extension().and_then(|v| v.to_str()) != Some("json") {
            continue;
        }
        let Some(id) = path
            .file_stem()
            .and_then(|v| v.to_str())
            .and_then(|s| Uuid::parse_str(s).ok())
        else {
            continue;
        };
        let lock_path = record(root, id, "alive");
        let lock = match File::open(&lock_path) {
            Ok(file) => file,
            Err(e) if e.kind() == io::ErrorKind::NotFound => continue,
            Err(e) => return Err(e),
        };
        match lock.try_lock() {
            Ok(()) => {
                // The kernel releases this lock when the host dies, including on reboot.
                let _ = fs::remove_file(&path);
                drop(lock);
                let _ = fs::remove_file(lock_path);
                continue;
            }
            Err(fs::TryLockError::WouldBlock) => {}
            Err(fs::TryLockError::Error(e)) => return Err(e),
        }
        let bytes = match fs::read(path) {
            Ok(v) => v,
            Err(e) if e.kind() == io::ErrorKind::NotFound => continue,
            Err(e) => return Err(e),
        };
        let endpoint: Endpoint = serde_json::from_slice(&bytes)?;
        if endpoint.info.id != id {
            return Err(io::Error::other("Invalid session record"));
        }
        found.push(endpoint);
    }
    found.sort_by_key(|v| v.info.number);
    Ok(found)
}

pub fn spawn(root: &Path, cols: u16, rows: u16, cwd: Option<PathBuf>, claude_id: Option<Uuid>) -> io::Result<Endpoint> {
    let lock = OpenOptions::new()
        .create(true)
        .truncate(false)
        .read(true)
        .write(true)
        .open(root.join("create.lock"))?;
    lock.lock()?;
    let number = list(root)?
        .last()
        .map_or(0, |s| s.info.number)
        .checked_add(1)
        .ok_or_else(|| io::Error::other("Session number exhausted"))?;
    let mut cmd = Command::new(std::env::current_exe()?);
    cmd.arg("--session-host-v1")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        use windows_sys::Win32::System::Threading::{CREATE_NEW_PROCESS_GROUP, DETACHED_PROCESS};
        cmd.creation_flags(DETACHED_PROCESS | CREATE_NEW_PROCESS_GROUP);
    }
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        unsafe {
            cmd.pre_exec(|| {
                if libc::setsid() < 0 {
                    Err(io::Error::last_os_error())
                } else {
                    Ok(())
                }
            });
        }
    }
    let mut child = cmd.spawn()?;
    let result = (|| {
        serde_json::to_writer(
            child.stdin.take().unwrap(),
            &Launch {
                root: root.into(),
                number,
                cols,
                rows,
                cwd,
                claude_id,
            },
        )?;
        let mut line = String::new();
        io::BufReader::new(child.stdout.take().unwrap()).read_line(&mut line)?;
        let reply: Result<Endpoint, String> = serde_json::from_str(&line)?;
        reply.map_err(io::Error::other)
    })();
    // Reap a host which finishes while its original GUI process is still up.
    std::thread::spawn(move || {
        let _ = child.wait();
    });
    result
}

pub async fn call(endpoint: &Endpoint, op: Operation) -> io::Result<Vec<u8>> {
    let mut stream = Stream::connect(socket_name(endpoint.info.id)?).await?;
    let req = serde_json::to_vec(&Request {
        token: endpoint.token,
        op,
    })?;
    if req.len() > MAX_REQUEST {
        return Err(io::Error::other("Request too large"));
    }
    stream.write_u32_le(req.len() as u32).await?;
    stream.write_all(&req).await?;
    let status = stream.read_u8().await?;
    let n = stream.read_u32_le().await? as usize;
    if n > MAX_RESPONSE {
        return Err(io::Error::other("Invalid session response"));
    }
    let mut payload = vec![0; n];
    stream.read_exact(&mut payload).await?;
    let _ = stream.write_u8(1).await;
    if status != 0 {
        return Err(io::Error::other(
            String::from_utf8_lossy(&payload).into_owned(),
        ));
    }
    Ok(payload)
}

struct Output {
    bytes: VecDeque<u8>,
    end: u64,
    parser: vt100::Parser,
    resized: bool,
    eof: bool,
}
impl Output {
    fn push(&mut self, bytes: &[u8]) {
        self.parser.process(bytes);
        self.end += bytes.len() as u64;
        let discard = (self.bytes.len() + bytes.len()).saturating_sub(HISTORY);
        self.bytes.drain(..discard);
        self.bytes.extend(bytes);
    }

    fn screen_snapshot(&mut self) -> Vec<u8> {
        let screen = self.parser.screen_mut();
        let (rows, cols) = screen.size();
        let mut out = String::new();
        // Restore scrollback above the active screen, then repaint its colors and caret.
        let mut left = screen.scrollback_len();
        while left > 0 {
            screen.set_scrollback(left);
            let take = left.min(usize::from(rows.get()));
            for line in screen.rows(0, cols.get()).take(take) {
                out.push_str(&line);
                out.push_str("\r\n");
            }
            left -= take;
        }
        screen.set_scrollback(0);
        if !out.is_empty() {
            for _ in 1..rows.get() {
                out.push_str("\r\n");
            }
        }
        if screen.alternate_screen() {
            out.push_str("\x1b[?1049h");
        }
        out.push_str(&screen.state_formatted());
        out.into_bytes()
    }

    fn frame(&mut self, cursor: Option<u64>, heartbeat: bool) -> Option<Vec<u8>> {
        let first = self.end - self.bytes.len() as u64;
        let snapshot = cursor.is_none_or(|n| n < first || n > self.end);
        let offset = cursor.unwrap_or(0);
        if !snapshot && offset == self.end && !self.eof && !heartbeat {
            return None;
        }
        let (payload, next) = if snapshot {
            let bytes = if first == 0 && !self.resized {
                self.bytes.iter().copied().collect()
            } else {
                self.screen_snapshot()
            };
            (bytes, self.end)
        } else {
            let start = (offset - first) as usize;
            let n = (self.bytes.len() - start).min(CHUNK);
            (
                self.bytes.range(start..start + n).copied().collect(),
                offset + n as u64,
            )
        };
        let (rows, cols) = self.parser.screen().size();
        let mut reply = Vec::with_capacity(13 + payload.len());
        reply.push(
            (if snapshot { SNAPSHOT } else { 0 })
                | (if self.eof && next == self.end { EOF } else { 0 }),
        );
        reply.extend(cols.get().to_le_bytes());
        reply.extend(rows.get().to_le_bytes());
        reply.extend(next.to_le_bytes());
        reply.extend(payload);
        Some(reply)
    }
}

struct Host {
    binding: PathBuf,
    binding_changed: std::sync::atomic::AtomicBool,
    pty: Arc<Session>,
    output: Mutex<Output>,
    changed: watch::Sender<u64>,
    closing: tokio::sync::Mutex<bool>,
}
impl Host {
    async fn read(&self, cursor: Option<u64>) -> Vec<u8> {
        let mut changed = self.changed.subscribe();
        loop {
            let linked = self.binding_changed.swap(false, std::sync::atomic::Ordering::AcqRel);
            if let Some(mut frame) = self.output.lock().unwrap().frame(cursor, linked) {
                if linked { frame[0] |= 4; }
                return frame;
            }
            if tokio::time::timeout(Duration::from_secs(25), changed.changed())
                .await
                .is_err()
            {
                return self.output.lock().unwrap().frame(cursor, true).unwrap();
            }
        }
    }

    async fn close(&self) -> io::Result<()> {
        let mut closed = self.closing.lock().await;
        if !*closed {
            let pty = self.pty.clone();
            tokio::task::spawn_blocking(move || pty.close()).await??;
            *closed = true;
        }
        Ok(())
    }
}

async fn handle(
    mut stream: Stream,
    token: Uuid,
    host: Arc<Host>,
    stop: watch::Sender<bool>,
) -> io::Result<()> {
    let req: Request = tokio::time::timeout(Duration::from_secs(3), async {
        let size = stream.read_u32_le().await? as usize;
        if size > MAX_REQUEST {
            return Err(io::Error::other("Invalid request size"));
        }
        let mut buf = vec![0; size];
        stream.read_exact(&mut buf).await?;
        Ok::<_, io::Error>(serde_json::from_slice(&buf)?)
    })
    .await??;
    if req.token != token {
        return Err(io::Error::other("Unauthorized local client"));
    }
    let closing = matches!(req.op, Operation::Close);
    let result = match req.op {
        Operation::Read { cursor } => Ok(host.read(cursor).await),
        Operation::Write(data) => {
            let pty = host.pty.clone();
            tokio::task::spawn_blocking(move || pty.write(data.as_bytes()))
                .await?
                .map(|_| Vec::new())
        }
        Operation::Resize { cols, rows } => {
            let h = host.clone();
            tokio::task::spawn_blocking(move || {
                h.pty.resize(cols, rows)?;
                let mut out = h.output.lock().unwrap();
                if out.parser.screen().size()
                    != (rows.try_into().unwrap(), cols.try_into().unwrap())
                {
                    out.parser
                        .set_size(rows.try_into().unwrap(), cols.try_into().unwrap());
                    out.resized = true;
                }
                Ok(Vec::new())
            })
            .await?
        }
        Operation::BindClaude(link) => {
            let path = host.binding.clone();
            tokio::task::spawn_blocking(move || link.save(&path)).await??;
            host.binding_changed.store(true, std::sync::atomic::Ordering::Release);
            host.changed.send_modify(|n| *n = n.wrapping_add(1));
            Ok(Vec::new())
        }
        Operation::Close => host.close().await.map(|_| Vec::new()),
        #[cfg(target_os = "macos")]
        Operation::CurrentDir => {
            let cwd = host
                .pty
                .current_dir()
                .and_then(|dir| dir.into_os_string().into_string().ok());
            serde_json::to_vec(&cwd).map_err(io::Error::from)
        }
    };
    let (status, bytes) = match result {
        Ok(b) => (0, b),
        Err(e) => (1, e.to_string().into_bytes()),
    };
    let reply = tokio::time::timeout(Duration::from_secs(5), async {
        stream.write_u8(status).await?;
        stream.write_u32_le(bytes.len() as u32).await?;
        stream.write_all(&bytes).await?;
        stream.read_u8().await
    })
    .await;
    if closing && status == 0 {
        stop.send_replace(true);
    }
    reply??;
    Ok(())
}

async fn serve(launch: Launch, mut ready: impl Write) -> io::Result<()> {
    let id = Uuid::new_v4();
    let endpoint = Endpoint {
        info: Info {
            id,
            number: launch.number,
            start_dir: launch.cwd.clone(),
        },
        token: Uuid::new_v4(),
    };
    let opts = ListenerOptions::new().name(socket_name(id)?);
    #[cfg(windows)]
    let opts = {
        use interprocess::os::windows::{
            local_socket::ListenerOptionsExt, security_descriptor::SecurityDescriptor,
        };
        opts.security_descriptor(SecurityDescriptor::deserialize(widestring::u16cstr!(
            "D:P(A;;GA;;;OW)"
        ))?)
    };
    #[cfg(windows)]
    let listener = opts.create_tokio()?;
    #[cfg(target_os = "macos")]
    let listener = {
        // This host still has one thread. Restore the user's umask before spawning zsh.
        let prior = unsafe { libc::umask(0o177) };
        let listener = opts.create_tokio();
        unsafe {
            libc::umask(prior);
        }
        listener?
    };
    let alive = record(&launch.root, id, "alive");
    let manifest = record(&launch.root, id, "json");
    let state = crate::prompt::file(&launch.root, id);
    let _claude_settings = crate::claude::Settings::prepare(&manifest)?;
    #[cfg(target_os = "macos")]
    let shell = Session::open_with_claude(launch.cols, launch.rows, launch.cwd.as_deref(), launch.claude_id, Some(&state))?;
    #[cfg(windows)]
    let shell = Session::open_in(launch.cols, launch.rows, launch.cwd.as_deref(), Some(&state), launch.claude_id)?;
    let session = Arc::new(shell);
    let lock = File::create_new(&alive)?;
    lock.lock()?;
    let result = async {
        let output = Output {
            bytes: VecDeque::new(),
            end: 0,
            resized: false,
            eof: false,
            parser: vt100::Parser::new(
                launch.rows.try_into().unwrap(),
                launch.cols.try_into().unwrap(),
                1000,
            ),
        };
        let host = Arc::new(Host {
            binding: crate::claude::binding_path(&launch.root, id),
            binding_changed: std::sync::atomic::AtomicBool::new(false),
            pty: session.clone(),
            output: Mutex::new(output),
            changed: watch::channel(0).0,
            closing: tokio::sync::Mutex::new(false),
        });
        let (stop, mut stopped) = watch::channel(false);
        let (ended, mut exited) = watch::channel(false);
        let staging = record(&launch.root, id, "tmp");
        fs::write(&staging, serde_json::to_vec(&endpoint)?)?;
        fs::rename(staging, &manifest)?;
        let reader = host.clone();
        let advertised = manifest.clone();
        std::thread::spawn(move || {
            while let Ok(bytes) = reader.pty.read() {
                if bytes.is_empty() {
                    break;
                }
                reader.output.lock().unwrap().push(&bytes);
                reader
                    .changed
                    .send_modify(|revision| *revision = revision.wrapping_add(1));
            }
            let _ = fs::remove_file(advertised);
            reader.output.lock().unwrap().eof = true;
            reader
                .changed
                .send_modify(|revision| *revision = revision.wrapping_add(1));
            ended.send_replace(true);
        });
        writeln!(
            ready,
            "{}",
            serde_json::to_string(&Ok::<_, String>(&endpoint))?
        )?;
        ready.flush()?;
        let permits = Arc::new(tokio::sync::Semaphore::new(32));
        // Give attached renderers time to consume the last bytes after a natural exit.
        let drain = async {
            let _ = exited.changed().await;
            tokio::time::sleep(Duration::from_secs(15)).await;
        };
        tokio::pin!(drain);
        loop {
            tokio::select! {
                _ = stopped.changed() => break,
                _ = &mut drain => break,
                connection = listener.accept() => {
                    let connection = connection?;
                    if let Ok(permit) = permits.clone().try_acquire_owned() {
                        let host = host.clone();
                        let stop = stop.clone();
                        let token = endpoint.token;
                        tokio::spawn(async move {
                            let _permit = permit;
                            let _ = handle(connection, token, host, stop).await;
                        });
                    }
                }
            }
        }
        host.close().await
    }
    .await;
    if result.is_err() {
        let _ = session.close();
    }
    let _ = fs::remove_file(manifest);
    drop(lock);
    let _ = fs::remove_file(alive);
    result
}

pub fn run_host() -> io::Result<()> {
    let launch: Launch = serde_json::from_reader(io::stdin().take(64 * 1024))?;
    tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()?
        .block_on(serve(launch, io::stdout()))
}
#[cfg(test)]
mod tests {
    use super::*;
    #[tokio::test]
    async fn twenty_shells_report_independent_prompt_directories() {
        let root = std::env::temp_dir().join(format!("tw-many-{}", Uuid::new_v4()));
        prepare(&root).unwrap();
        #[cfg(target_os = "macos")]
        let root = root.canonicalize().unwrap();
        let mut tasks = Vec::new();
        let start = std::time::Instant::now();
        for number in 1..=20 {
            let dir = root.join(format!("project {number}"));
            fs::create_dir_all(dir.join("sub")).unwrap();
            tasks.push(tokio::spawn(serve(
                Launch { root: root.clone(), number, cols: 110, rows: 24, cwd: Some(dir), claude_id: None },
                io::sink(),
            )));
        }
        // Windows may report an expanded path for the runner's 8.3 TEMP alias.
        // Compare real directories, retaining the check for each distinct host.
        let matches_dir = |h: &Endpoint, expected: &Path| {
            crate::prompt::directory(&root, h.info.id)
                .and_then(|p| p.canonicalize().ok())
                .is_some_and(|p| p == expected.canonicalize().unwrap())
        };
        let mut reported = false;
        let ready = tokio::time::timeout(Duration::from_secs(90), async {
            loop {
                let hosts = list(&root).unwrap();
                if !reported && start.elapsed().as_secs() >= 25 {
                    reported = true;
                    eprintln!("{} hosts, {} prompt records", hosts.len(), hosts.iter()
                        .filter(|h| crate::prompt::time(&root, h.info.id).is_some()).count());
                    if let Some(h) = hosts.iter().find(|h| !matches_dir(h, h.info.start_dir.as_ref().unwrap())) {
                        let state = fs::read_to_string(crate::prompt::file(&root, h.info.id));
                        eprintln!("Expected {:?}, recorded {:?}", h.info.start_dir, state);
                        if let Ok(frame) = call(h, Operation::Read { cursor: None }).await {
                            eprintln!("Test shell startup: {:?}", String::from_utf8_lossy(&frame[13..]).chars().take(512).collect::<String>());
                        }
                    }
                }
                if hosts.len() == 20 && hosts.iter().all(|h|
                    matches_dir(h, h.info.start_dir.as_ref().unwrap())
                ) {
                    break hosts;
                }
                tokio::time::sleep(Duration::from_millis(100)).await;
            }
        }).await.expect("20 prompts");
        eprintln!("20 shells ready in {:?}", start.elapsed());
        let sent = std::time::Instant::now();
        for host in &ready {
            call(host, Operation::Write("cd sub\r".into())).await.unwrap();
        }
        tokio::time::timeout(Duration::from_secs(30), async {
            loop {
                if ready.iter().all(|h|
                    matches_dir(h, &h.info.start_dir.as_ref().unwrap().join("sub"))
                ) { break; }
                tokio::time::sleep(Duration::from_millis(25)).await;
            }
        }).await.expect("20 distinct updated working directories");
        eprintln!("20 cd commands returned to prompt in {:?}", sent.elapsed());
        for host in &ready {
            call(host, Operation::Close).await.unwrap();
        }
        for task in tasks {
            task.await.unwrap().unwrap();
        }
        assert!(list(&root).unwrap().is_empty());
        for host in &ready {
            assert!(matches_dir(host, &host.info.start_dir.as_ref().unwrap().join("sub")));
        }
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn original_session_record_remains_readable() {
        let id = Uuid::new_v4();
        let old = serde_json::json!({"id": id, "number": 1});
        let info: Info = serde_json::from_value(old).unwrap();
        assert_eq!(info.id, id);
        assert!(info.start_dir.is_none());
    }

    #[test]
    fn replay_after_eviction_then_continue_from_saved_cursor() {
        let mut output = Output {
            bytes: VecDeque::new(),
            end: 0,
            resized: false,
            eof: false,
            parser: vt100::Parser::new(6.try_into().unwrap(), 40.try_into().unwrap(), 1000),
        };
        for _ in 0..=HISTORY / CHUNK {
            output.push(&[b' '; CHUNK]);
        }
        output.push("\r\n\u{1b}[31mสวัสดี\u{1b}[0m".as_bytes());
        let frame = output.frame(Some(1), false).unwrap();
        assert_eq!(frame[0], SNAPSHOT);
        let mut display = vt100::Parser::new(6.try_into().unwrap(), 40.try_into().unwrap(), 1000);
        display.process(&frame[13..]);
        assert_eq!(
            display.screen().contents(),
            output.parser.screen().contents()
        );
        let cursor = u64::from_le_bytes(frame[5..13].try_into().unwrap());
        assert!(output.frame(Some(cursor), false).is_none());
        output.push(b"-continued");
        output.eof = true;
        let delta = output.frame(Some(cursor), false).unwrap();
        assert_eq!(delta[0], EOF);
        assert_eq!(&delta[13..], b"-continued");
        assert_eq!(output.bytes.len(), HISTORY);
    }

    #[tokio::test]
    async fn local_shell_is_discoverable_and_runs_between_clients() {
        let root = std::env::temp_dir().join(format!("tw-test-{}", Uuid::new_v4()));
        prepare(&root).unwrap();
        let host = tokio::spawn(serve(
            Launch {
                root: root.clone(),
                number: 1,
                cols: 100,
                rows: 25,
                cwd: None,
                claude_id: None,
            },
            io::sink(),
        ));
        let first = tokio::time::timeout(Duration::from_secs(15), async {
            loop {
                if let Some(entry) = list(&root).unwrap().pop() {
                    break entry;
                }
                assert!(!host.is_finished(), "Session host failed to start");
                tokio::time::sleep(Duration::from_millis(25)).await;
            }
        })
        .await
        .unwrap();
        #[cfg(windows)]
        let command = "$twKeep='persist'; Start-Sleep -Milliseconds 100; Write-Output ('OFFLINE'+'='+$twKeep+'-'+$PID)\r";
        #[cfg(target_os = "macos")]
        let command =
            "twKeep=persist; sleep 0.1; printf 'OFF%s=%s-%s\\n' LINE \"$twKeep\" \"$$\"\r";
        call(&first, Operation::Write(command.into()))
            .await
            .unwrap();
        let original_id = first.info.id;
        let session_id = Uuid::new_v4();
        let path = crate::claude::binding_path(&root, original_id);
        let link = crate::claude::Binding {
            id: session_id, event: Uuid::new_v4(), cwd: root.clone(), title: Some("งาน".into()),
        };
        call(&first, Operation::BindClaude(link)).await.unwrap();
        let frame = call(&first, Operation::Read { cursor: None }).await.unwrap();
        assert_ne!(frame[0] & 4, 0);
        assert_eq!(crate::claude::Binding::load(&path).unwrap().unwrap().id, session_id);
        fs::remove_file(path).unwrap();
        tokio::time::sleep(Duration::from_millis(300)).await;
        let restored = list(&root).unwrap().pop().unwrap();
        assert_eq!(restored.info.id, original_id);
        let result = tokio::time::timeout(Duration::from_secs(15), async {
            let mut cursor = None;
            let mut output = Vec::new();
            loop {
                let frame = call(&restored, Operation::Read { cursor }).await.unwrap();
                cursor = Some(u64::from_le_bytes(frame[5..13].try_into().unwrap()));
                output.extend_from_slice(&frame[13..]);
                if String::from_utf8_lossy(&output).contains("OFFLINE=persist-") {
                    break;
                }
            }
        })
        .await;
        call(&restored, Operation::Close).await.unwrap();
        host.await.unwrap().unwrap();
        assert!(list(&root).unwrap().is_empty());
        let _ = fs::remove_file(crate::prompt::file(&root, original_id));
        fs::remove_dir(&root).unwrap();
        result.expect("Output from the disconnected shell");
    }
}
