use std::ffi::c_void;
use std::io::{self, PipeReader, PipeWriter, Read, Write};
use std::mem::{size_of, size_of_val};
use std::os::windows::ffi::OsStrExt;
use std::os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle};
use std::path::{Path, PathBuf};
use std::ptr::{null, null_mut};
use std::sync::{Arc, Mutex};
use std::thread::{self, JoinHandle};

use windows_sys::Win32::Foundation::HANDLE;
use windows_sys::Win32::System::{Console::*, JobObjects::*, Threading::*};

fn check(ok: i32) -> io::Result<()> {
    if ok == 0 {
        Err(io::Error::last_os_error())
    } else {
        Ok(())
    }
}

fn check_hresult(result: i32) -> io::Result<()> {
    if result < 0 {
        Err(io::Error::other(format!("ConPTY HRESULT 0x{result:08X}")))
    } else {
        Ok(())
    }
}

fn size(cols: u16, rows: u16) -> io::Result<COORD> {
    if !(1..=1000).contains(&cols) || !(1..=1000).contains(&rows) {
        return Err(io::Error::other(
            "Terminal size must be 1–1000 cells per axis",
        ));
    }
    Ok(COORD {
        X: cols as i16,
        Y: rows as i16,
    })
}

struct Console(HPCON);

impl Drop for Console {
    fn drop(&mut self) {
        unsafe { ClosePseudoConsole(self.0) };
    }
}

fn create_job() -> io::Result<OwnedHandle> {
    unsafe {
        let handle = CreateJobObjectW(null(), null());
        if handle.is_null() {
            return Err(io::Error::last_os_error());
        }
        let job = OwnedHandle::from_raw_handle(handle);
        let mut limits = JOBOBJECT_EXTENDED_LIMIT_INFORMATION::default();
        limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
        check(SetInformationJobObject(
            handle,
            JobObjectExtendedLimitInformation,
            (&raw const limits).cast(),
            size_of_val(&limits) as u32,
        ))?;
        Ok(job)
    }
}

// The job and pseudoconsole are assigned atomically at process creation, before
// PowerShell can start a child. The unnamed job handle stays in this process.
fn spawn_shell(console: &Console, job: &OwnedHandle, cwd: Option<&Path>, state: Option<&Path>, claude_id: Option<uuid::Uuid>) -> io::Result<OwnedHandle> {
    let root =
        std::env::var_os("SystemRoot").ok_or_else(|| io::Error::other("Missing SystemRoot"))?;
    let exe = PathBuf::from(root).join(r"System32\WindowsPowerShell\v1.0\powershell.exe");
    let application: Vec<u16> = exe.as_os_str().encode_wide().chain([0]).collect();
    let directory = cwd.map(|p| p.as_os_str().encode_wide().chain([0]).collect::<Vec<_>>());
    let mut args = String::from("powershell.exe -NoLogo -NoProfile");
    if let Some(path) = state {
        // Only the app-owned UUID file appears in this literal. The working
        // directory is passed to CreateProcessW separately and never evaluated.
        let path = path.to_str().ok_or_else(|| io::Error::other("Invalid data path"))?;
        args.push_str(" -NoExit -Command \"$global:twbOriginalPrompt = $function:prompt; function global:prompt { \
            $label = & $global:twbOriginalPrompt; \
            try { if ($PWD.Provider.Name -eq 'FileSystem') { [IO.File]::WriteAllText('");
        args.push_str(&path.replace('\'', "''"));
        args.push_str("', $PWD.Path) } } catch {}; \
            $label }; $global:twbSettings = '");
        let settings = Path::new(path).with_extension("claude.json");
        args.push_str(&settings.to_string_lossy().replace('\'', "''"));
        args.push_str("'; function global:claude { \
            $cli = Get-Command claude -CommandType Application,ExternalScript -ErrorAction SilentlyContinue | Select-Object -First 1; \
            if (!$cli) { Write-Error 'Claude Code was not found on PATH.'; return }; \
            if (($args -match '^(-p|--print|--settings(=.*)?|--help|-h|--version|-v|--)$') -or \
                $args[0] -in @('auth','mcp','agents','plugin','update','doctor','install','config','remote-control','setup-token')) { \
                & $cli @args \
            } else { & $cli @args --settings $global:twbSettings } \
        }");
        if let Some(id) = claude_id {
            args.push_str(&format!("; claude --resume {id}"));
        }
        args.push('"');
    }
    let mut command: Vec<u16> = args
        .encode_utf16()
        .chain([0])
        .collect();
    let mut bytes = 0;
    unsafe {
        InitializeProcThreadAttributeList(null_mut(), 2, 0, &mut bytes);
        if bytes == 0 {
            return Err(io::Error::last_os_error());
        }
        let mut storage = vec![0usize; bytes.div_ceil(size_of::<usize>())];
        let list = storage.as_mut_ptr().cast();
        check(InitializeProcThreadAttributeList(list, 2, 0, &mut bytes))?;
        // All attribute values and their backing allocation outlive this guard.
        struct Attributes(*mut c_void);
        impl Drop for Attributes {
            fn drop(&mut self) {
                unsafe { DeleteProcThreadAttributeList(self.0) };
            }
        }
        let job_handle = job.as_raw_handle();
        let _attributes = Attributes(list);
        check(UpdateProcThreadAttribute(
            list,
            0,
            PROC_THREAD_ATTRIBUTE_PSEUDOCONSOLE as usize,
            console.0 as *const c_void,
            size_of::<HPCON>(),
            null_mut(),
            null(),
        ))?;
        check(UpdateProcThreadAttribute(
            list,
            0,
            PROC_THREAD_ATTRIBUTE_JOB_LIST as usize,
            (&raw const job_handle).cast(),
            size_of::<HANDLE>(),
            null_mut(),
            null(),
        ))?;
        let mut startup = STARTUPINFOEXW::default();
        startup.StartupInfo.cb = size_of::<STARTUPINFOEXW>() as u32;
        // Null standard handles bind to ConPTY even when cargo's own streams
        // were redirected by an IDE or a test runner.
        startup.StartupInfo.dwFlags = STARTF_USESTDHANDLES;
        startup.lpAttributeList = list;
        let mut info = PROCESS_INFORMATION::default();
        check(CreateProcessW(
            application.as_ptr(),
            command.as_mut_ptr(),
            null(),
            null(),
            0,
            EXTENDED_STARTUPINFO_PRESENT,
            null(),
            directory.as_ref().map_or(null(), |value| value.as_ptr()),
            &startup.StartupInfo,
            &mut info,
        ))?;
        drop(OwnedHandle::from_raw_handle(info.hThread));
        Ok(OwnedHandle::from_raw_handle(info.hProcess))
    }
}

struct Lifetime {
    job: Mutex<Option<OwnedHandle>>,
    console: Mutex<Option<Console>>,
}

#[cfg(test)]
mod tests;

pub struct Session {
    input: Mutex<PipeWriter>,
    output: Mutex<PipeReader>,
    lifetime: Arc<Lifetime>,
    waiter: Mutex<Option<JoinHandle<()>>>,
}

impl Session {
    #[cfg(test)]
    pub fn open(cols: u16, rows: u16) -> io::Result<Self> {
        Self::open_in(cols, rows, None, None, None)
    }

    pub fn open_in(cols: u16, rows: u16, cwd: Option<&Path>, state: Option<&Path>, claude_id: Option<uuid::Uuid>) -> io::Result<Self> {
        let dimensions = size(cols, rows)?;
        let job = create_job()?;
        let (input_read, input) = io::pipe()?;
        let (output, output_write) = io::pipe()?;
        let mut handle = 0;
        check_hresult(unsafe {
            CreatePseudoConsole(
                dimensions,
                input_read.as_raw_handle(),
                output_write.as_raw_handle(),
                0,
                &mut handle,
            )
        })?;
        let console = Console(handle);
        let process = spawn_shell(&console, &job, cwd, state, claude_id)?;
        drop((input_read, output_write));
        let lifetime = Arc::new(Lifetime {
            job: Mutex::new(Some(job)),
            console: Mutex::new(Some(console)),
        });
        let monitor = lifetime.clone();
        let waiter = thread::spawn(move || {
            unsafe { WaitForSingleObject(process.as_raw_handle(), INFINITE) };
            monitor.job.lock().unwrap().take();
            let console = monitor.console.lock().unwrap().take();
            // Older Windows may block here until the other thread drains the pipe.
            drop(console);
        });
        Ok(Self {
            input: Mutex::new(input),
            output: Mutex::new(output),
            lifetime,
            waiter: Mutex::new(Some(waiter)),
        })
    }

    pub fn write(&self, data: &[u8]) -> io::Result<()> {
        if data.len() > 64 * 1024 {
            return Err(io::Error::other("Input chunk too large"));
        }
        self.input.lock().unwrap().write_all(data)
    }

    pub fn resize(&self, cols: u16, rows: u16) -> io::Result<()> {
        let dimensions = size(cols, rows)?;
        let guard = self.lifetime.console.lock().unwrap();
        let console = guard
            .as_ref()
            .ok_or_else(|| io::Error::other("Session has exited"))?;
        check_hresult(unsafe { ResizePseudoConsole(console.0, dimensions) })
    }

    // The OS pipe supplies backpressure. The renderer pulls one chunk only
    // after xterm has consumed the previous one.
    pub fn read(&self) -> io::Result<Vec<u8>> {
        let mut chunk = vec![0; 16 * 1024];
        let count = self.output.lock().unwrap().read(&mut chunk)?;
        chunk.truncate(count);
        Ok(chunk)
    }

    pub fn close(&self) -> io::Result<()> {
        self.lifetime.job.lock().unwrap().take();
        let result = io::copy(&mut *self.output.lock().unwrap(), &mut io::sink());
        if let Some(waiter) = self.waiter.lock().unwrap().take() {
            waiter
                .join()
                .map_err(|_| io::Error::other("Session monitor failed"))?;
        }
        result.map(|_| ())
    }
}
