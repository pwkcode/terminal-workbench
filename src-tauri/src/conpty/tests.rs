use super::*;
use std::sync::mpsc;
use std::time::Duration;
use windows_sys::Win32::Foundation::WAIT_OBJECT_0;

// A failed assertion or a stuck read must not leave a test shell running.
fn with_shell(test: impl FnOnce(&Session) + Send + 'static) {
    let session = Arc::new(Session::open(120, 30).unwrap());
    let runner = session.clone();
    let (done, finished) = mpsc::channel();
    let task = thread::spawn(move || {
        until(&runner, "PS ");
        runner.write(b"Set-PSReadLineOption -HistorySaveStyle SaveNothing; Write-Output ('TEST'+'READY')\r").unwrap();
        until(&runner, "TESTREADY");
        test(&runner);
        done.send(()).unwrap();
    });
    match finished.recv_timeout(Duration::from_secs(30)) {
        Ok(()) => task.join().unwrap(),
        Err(mpsc::RecvTimeoutError::Disconnected) => {
            session.close().unwrap();
            task.join().unwrap();
        }
        Err(mpsc::RecvTimeoutError::Timeout) => {
            session.lifetime.job.lock().unwrap().take();
            panic!("Timed out waiting for ConPTY");
        }
    }
}

fn until(session: &Session, marker: &str) -> String {
    let mut bytes = Vec::new();
    loop {
        let chunk = session.read().unwrap();
        assert!(!chunk.is_empty(), "EOF before {marker}");
        bytes.extend(chunk);
        let text = String::from_utf8_lossy(&bytes);
        if text.contains(marker) {
            return text.into_owned();
        }
        assert!(
            bytes.len() < 256 * 1024,
            "Expected {marker} in shell output"
        );
    }
}

#[test]
fn interactive_text_color_resize_interrupt_and_exit() {
    with_shell(|session| {
        session
            .write("Write-Host ('สวัสดี'+'ครับ') -ForegroundColor Red\r".as_bytes())
            .unwrap();
        let output = until(session, "สวัสดีครับ");
        let before_text = output.split("สวัสดีครับ").next().unwrap();
        assert!(
            ["\x1b[91m", "\x1b[31m", "\x1b[38;5;9m", "\x1b[38;5;1m"]
                .iter()
                .any(|red| before_text.trim_end_matches(['\r', '\n']).ends_with(red)),
            "Expected red SGR before Thai output"
        );
        session.resize(93, 27).unwrap();
        session.write(b"$s=$Host.UI.RawUI.WindowSize; [Console]::WriteLine(('SIZE={0}x{1}' -f $s.Width,$s.Height))\r").unwrap();
        until(session, "SIZE=93x27");
        session
            .write(b"Write-Output ('SLEEP'+'ING'); Start-Sleep 120\r")
            .unwrap();
        until(session, "SLEEPING");
        session.write(b"\x03").unwrap();
        until(session, "PS ");
        session
            .write(b"Write-Output ('AFTER'+'BREAK'); exit\r")
            .unwrap();
        until(session, "AFTERBREAK");
        while !session.read().unwrap().is_empty() {}
        session.close().unwrap();
    });
}

fn watch_process(pid: u32) -> OwnedHandle {
    let handle = unsafe { OpenProcess(PROCESS_SYNCHRONIZE, 0, pid) };
    assert!(!handle.is_null(), "Expected a running process {pid}");
    unsafe { OwnedHandle::from_raw_handle(handle) }
}

#[test]
fn closing_with_backpressure_reaps_shell_and_child() {
    with_shell(|session| {
        session.write(b"$p=Start-Process powershell -NoNewWindow -ArgumentList '-NoProfile -Command Start-Sleep 120' -PassThru\r").unwrap();
        session.write(b"[Console]::WriteLine(('PROC|{0}|{1}|READY' -f $PID,$p.Id)); while ($true) { [Console]::WriteLine('x'*240) }\r").unwrap();
        let output = until(session, "|READY\r");
        let pids = output
            .rsplit_once("PROC|")
            .unwrap()
            .1
            .split('|')
            .take(2)
            .map(|value| watch_process(value.parse().unwrap()))
            .collect::<Vec<_>>();
        assert_eq!(pids.len(), 2);
        // Let the bounded output pipe fill without a consumer.
        thread::sleep(Duration::from_millis(200));
        session.close().unwrap();
        for process in pids {
            assert_eq!(
                unsafe { WaitForSingleObject(process.as_raw_handle(), 3000) },
                WAIT_OBJECT_0
            );
        }
    });
}
