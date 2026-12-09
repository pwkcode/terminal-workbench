#[cfg(windows)]
mod conpty;
#[cfg(any(windows, target_os = "macos"))]
mod keeper;
#[cfg(any(windows, target_os = "macos", test))]
mod rooms;
#[cfg(target_os = "macos")]
mod macpty;

#[cfg(any(windows, target_os = "macos"))]
mod desktop {
    use super::keeper::{self, Endpoint, Info, Operation};
    use super::rooms::{self, Room};
    use std::{collections::HashMap, io, path::PathBuf, sync::Mutex};
    use tauri::{AppHandle, Manager};
    use uuid::Uuid;
    type Sessions = Mutex<HashMap<Uuid, Endpoint>>;

    fn root(app: &AppHandle) -> Result<PathBuf, String> {
        Ok(app
            .path()
            .app_local_data_dir()
            .map_err(|e| e.to_string())?
            .join(if cfg!(debug_assertions) {
                "sessions-dev-v1"
            } else {
                "sessions-v1"
            }))
    }
    fn room_root(app: &AppHandle) -> Result<PathBuf, String> {
        Ok(root(app)?.with_file_name(if cfg!(debug_assertions) { "rooms-dev-v1" } else { "rooms-v1" }))
    }
    #[tauri::command]
    async fn list_rooms(app: AppHandle) -> Result<rooms::RoomScan, String> {
        let dir = room_root(&app)?;
        worker(move || rooms::load(&dir)).await
    }
    #[tauri::command]
    async fn save_room(app: AppHandle, room: Room) -> Result<(), String> {
        let dir = room_root(&app)?;
        worker(move || rooms::save(&dir, &room)).await
    }
    async fn worker<T: Send + 'static>(
        work: impl FnOnce() -> io::Result<T> + Send + 'static,
    ) -> Result<T, String> {
        tauri::async_runtime::spawn_blocking(work)
            .await
            .map_err(|e| e.to_string())?
            .map_err(|e| e.to_string())
    }
    async fn request(app: &AppHandle, id: Uuid, op: Operation) -> Result<Vec<u8>, String> {
        let endpoint = app
            .state::<Sessions>()
            .lock()
            .unwrap()
            .get(&id)
            .cloned()
            .ok_or("Session has closed")?;
        keeper::call(&endpoint, op).await.map_err(|e| e.to_string())
    }
    #[tauri::command]
    fn shell_name() -> &'static str {
        if cfg!(windows) { "PowerShell" } else { "zsh" }
    }
    #[tauri::command]
    async fn begin_workspace(app: AppHandle) -> Result<Vec<Info>, String> {
        let root = root(&app)?;
        let entries = worker(move || {
            keeper::prepare(&root)?;
            keeper::list(&root)
        })
        .await?;
        let mut info = Vec::new();
        let state = app.state::<Sessions>();
        let mut map = state.lock().unwrap();
        for entry in entries {
            info.push(entry.info.clone());
            map.insert(entry.info.id, entry);
        }
        Ok(info)
    }
    fn checked_start_dir(cwd: Option<String>) -> io::Result<Option<PathBuf>> {
        let Some(cwd) = cwd else { return Ok(None) };
        if cfg!(windows) {
            return Err(io::Error::other(
                "Project directories are currently supported on macOS only",
            ));
        }
        if cwd.len() > 4096 || cwd.contains('\0') {
            return Err(io::Error::new(
                io::ErrorKind::InvalidInput,
                "Invalid folder path",
            ));
        }
        let path = PathBuf::from(cwd);
        if !path.is_absolute() {
            return Err(io::Error::new(
                io::ErrorKind::InvalidInput,
                "Choose an absolute folder path",
            ));
        }
        if !path.metadata()?.is_dir() {
            return Err(io::Error::new(
                io::ErrorKind::InvalidInput,
                "The selected path is not a folder",
            ));
        }
        Ok(Some(path))
    }
    #[tauri::command]
    async fn open_session(
        app: AppHandle,
        cols: u16,
        rows: u16,
        cwd: Option<String>,
        claude_id: Option<Uuid>,
    ) -> Result<Info, String> {
        let root = root(&app)?;
        let entry = worker(move || {
            let cwd = checked_start_dir(cwd)?;
            if claude_id.is_some() && (cwd.is_none() || !cfg!(target_os = "macos")) {
                return Err(io::Error::other("Claude resume requires a macOS project folder"));
            }
            keeper::prepare(&root)?;
            keeper::spawn(&root, cols, rows, cwd, claude_id)
        })
        .await?;
        let info = entry.info.clone();
        app.state::<Sessions>()
            .lock()
            .unwrap()
            .insert(info.id, entry);
        Ok(info)
    }
    #[tauri::command]
    async fn session_cwd(app: AppHandle, id: Uuid) -> Result<Option<PathBuf>, String> {
        let endpoint = app
            .state::<Sessions>()
            .lock()
            .unwrap()
            .get(&id)
            .cloned()
            .ok_or("Session has closed")?;
        #[cfg(target_os = "macos")]
        {
            // Old keepers do not understand CurrentDir. Preserve their session
            // and fall back without writing input to the running shell.
            if let Ok(Ok(bytes)) = tokio::time::timeout(
                std::time::Duration::from_millis(750),
                keeper::call(&endpoint, Operation::CurrentDir),
            )
            .await
            {
                if let Ok(Some(dir)) = serde_json::from_slice::<Option<PathBuf>>(&bytes) {
                    return Ok(Some(dir));
                }
            }
        }
        Ok(endpoint.info.start_dir)
    }
    #[tauri::command]
    async fn read_session(
        app: AppHandle,
        id: Uuid,
        cursor: Option<u64>,
    ) -> Result<tauri::ipc::Response, String> {
        let frame = request(&app, id, Operation::Read { cursor }).await?;
        if frame[0] & keeper::EOF != 0 {
            app.state::<Sessions>().lock().unwrap().remove(&id);
        }
        Ok(tauri::ipc::Response::new(frame))
    }
    #[tauri::command]
    async fn write_session(app: AppHandle, id: Uuid, data: String) -> Result<(), String> {
        request(&app, id, Operation::Write(data)).await.map(|_| ())
    }
    #[tauri::command]
    async fn resize_session(app: AppHandle, id: Uuid, cols: u16, rows: u16) -> Result<(), String> {
        request(&app, id, Operation::Resize { cols, rows })
            .await
            .map(|_| ())
    }
    #[tauri::command]
    async fn close_session(app: AppHandle, id: Uuid) -> Result<(), String> {
        let entry = app.state::<Sessions>().lock().unwrap().get(&id).cloned();
        if let Some(entry) = entry {
            if let Err(error) = keeper::call(&entry, Operation::Close).await {
                // A simultaneous shell exit or another window may have finished closing it.
                let root = root(&app)?;
                let still_alive =
                    worker(move || Ok(keeper::list(&root)?.iter().any(|s| s.info.id == id)))
                        .await?;
                if still_alive {
                    return Err(error.to_string());
                }
            }
            app.state::<Sessions>().lock().unwrap().remove(&id);
        }
        Ok(())
    }
    pub fn run() {
        if std::env::args_os().nth(1).as_deref() == Some(std::ffi::OsStr::new("--session-host-v1"))
        {
            if let Err(e) = keeper::run_host() {
                let _ = std::io::Write::write_fmt(
                    &mut std::io::stdout(),
                    format_args!(
                        "{}\n",
                        serde_json::to_string(&Err::<(), _>(e.to_string())).unwrap()
                    ),
                );
            }
            return;
        }
        tauri::Builder::default()
            .manage(Sessions::default())
            .invoke_handler(tauri::generate_handler![
                shell_name,
                list_rooms,
                save_room,
                begin_workspace,
                open_session,
                session_cwd,
                read_session,
                write_session,
                resize_session,
                close_session
            ])
            .run(tauri::generate_context!())
            .expect("error running Terminal Workbench");
    }
}
#[cfg(any(windows, target_os = "macos"))]
pub use desktop::run;
#[cfg(not(any(windows, target_os = "macos")))]
pub fn run() {
    tauri::Builder::default()
        .run(tauri::generate_context!())
        .expect("error running Terminal Workbench");
}
