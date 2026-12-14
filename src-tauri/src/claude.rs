//! A SessionStart hook is scoped to one Workbench shell. No global Claude
//! configuration, history lookup, or parsing of terminal output is needed.
use crate::keeper::{self, Endpoint, Operation};
use serde::{Deserialize, Serialize};
use std::{
    fs,
    io::{self, Read},
    path::{Path, PathBuf},
    time::Duration,
};
use uuid::Uuid;

#[derive(Deserialize)]
struct Start {
    hook_event_name: String,
    session_id: Uuid,
    cwd: PathBuf,
    session_title: Option<String>,
    source: String,
}

#[derive(Debug, Serialize, Deserialize)]
pub struct Binding {
    pub event: Uuid,
    pub id: Uuid,
    pub cwd: PathBuf,
    pub title: Option<String>,
}

impl Binding {
    fn parse(input: impl Read) -> io::Result<Option<Self>> {
        let start: Start = serde_json::from_reader(input.take(128 * 1024))?;
        if start.hook_event_name != "SessionStart"
            || !matches!(start.source.as_str(), "startup" | "resume" | "fork" | "clear")
        {
            return Ok(None);
        }
        let title = start.session_title
            .map(|s| s.split_whitespace().collect::<Vec<_>>().join(" "))
            .map(|s| s.chars().filter(|c| !c.is_control()).take(80).collect::<String>())
            .filter(|s| !s.is_empty());
        let link = Self { event: Uuid::new_v4(), id: start.session_id, cwd: start.cwd, title };
        link.validate()?;
        Ok(Some(link))
    }

    fn validate(&self) -> io::Result<()> {
        let cwd = self.cwd.to_str().unwrap_or_default();
        if self.id.is_nil() || !self.cwd.is_absolute() || cwd.is_empty() || cwd.len() > 4096
            || cwd.chars().any(char::is_control)
            || (cfg!(windows) && (cwd.starts_with(r"\\") || cwd.starts_with("//")))
            || self.title.as_ref().is_some_and(|s| s.len() > 320 || s.chars().any(char::is_control))
        {
            return Err(io::Error::other("Invalid Claude session metadata"));
        }
        Ok(())
    }

    pub fn save(&self, path: &Path) -> io::Result<()> {
        self.validate()?;
        let tmp = path.with_extension(format!("{}.tmp", Uuid::new_v4()));
        let result = (|| {
            let mut file = fs::File::create_new(&tmp)?;
            serde_json::to_writer(&mut file, self)?;
            drop(file);
            fs::rename(&tmp, path)
        })();
        if result.is_err() { let _ = fs::remove_file(tmp); }
        result
    }

    pub fn load(path: &Path) -> io::Result<Option<Self>> {
        match fs::symlink_metadata(path) {
            Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(None),
            Ok(m) if m.is_file() && m.len() <= 16 * 1024 => (),
            _ => return Err(io::Error::other("Invalid Claude metadata file")),
        }
        let link: Self = serde_json::from_reader(fs::File::open(path)?.take(16 * 1024))?;
        link.validate()?;
        Ok(Some(link))
    }
}

pub fn binding_path(root: &Path, id: Uuid) -> PathBuf {
    root.join(format!("{id}.binding"))
}

// This process reads only SessionStart metadata. The endpoint token stays in
// app-private storage, never in settings, command arguments or terminal bytes.
pub fn hook(manifest: &Path) -> io::Result<()> {
    let Some(link) = Binding::parse(io::stdin().lock())? else { return Ok(()) };
    let endpoint: Endpoint = serde_json::from_reader(fs::File::open(manifest)?.take(32768))?;
    let runtime = tokio::runtime::Builder::new_current_thread().enable_all().build()?;
    runtime.block_on(async {
        tokio::time::timeout(Duration::from_secs(3),
            keeper::call(&endpoint, Operation::BindClaude(link))).await??;
        Ok(())
    })
}

fn quote(path: &Path) -> io::Result<String> {
    let value = path.to_str().ok_or_else(|| io::Error::other("Invalid application path"))?;
    #[cfg(windows)]
    let escaped = value.replace('\'', "''");
    #[cfg(target_os = "macos")]
    let escaped = value.replace('\'', "'\\''");
    Ok(format!("'{escaped}'"))
}

pub struct Settings(PathBuf);

impl Settings {
    pub fn prepare(manifest: &Path) -> io::Result<Self> {
        let program = quote(&std::env::current_exe()?)?;
        let args = format!("{program} --twb-claude-start {}", quote(manifest)?);
        #[cfg(windows)]
        let hook = serde_json::json!({"type":"command","shell":"powershell","command":format!("& {args}"),"timeout":5});
        #[cfg(target_os = "macos")]
        let hook = serde_json::json!({"type":"command","command":args,"timeout":5});
        let settings = Self(manifest.with_extension("claude.json"));
        let config = serde_json::json!({"hooks":{"SessionStart":[{"hooks":[hook]}]}});
        serde_json::to_writer(fs::File::create_new(&settings.0)?, &config)?;
        Ok(settings)
    }
}

impl Drop for Settings {
    fn drop(&mut self) {
        let _ = fs::remove_file(&self.0);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_explicit_session_events_are_kept() {
        let root = std::env::temp_dir().join(format!("tw-claude-{}", Uuid::new_v4()));
        fs::create_dir(&root).unwrap();
        let host = Uuid::new_v4();
        let path = binding_path(&root, host);
        let id = Uuid::new_v4();
        let mut data = serde_json::json!({
            "session_id":id, "cwd":root, "source":"resume", "hook_event_name":"SessionStart",
            "session_title":"  งาน\n  UI  ", "transcript_path":"ignored", "prompt":"private"
        });
        let link = Binding::parse(data.to_string().as_bytes()).unwrap().unwrap();
        assert_eq!(link.title.as_deref(), Some("งาน UI"));
        link.save(&path).unwrap();
        let read = Binding::load(&path).unwrap().unwrap();
        assert_eq!(read.id, id);
        assert_eq!(read.event, link.event);
        assert!(!fs::read_to_string(&path).unwrap().contains("private"));
        data["source"] = "compact".into();
        assert!(Binding::parse(data.to_string().as_bytes()).unwrap().is_none());
        data["source"] = "startup".into();
        data["session_id"] = "not-a-uuid".into();
        assert!(Binding::parse(data.to_string().as_bytes()).is_err());
        fs::remove_dir_all(root).unwrap();
    }
}
