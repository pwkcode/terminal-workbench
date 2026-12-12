//! Per-host prompt state. Terminal bytes are never interpreted as paths or commands.
use std::{
    fs,
    io::Read,
    path::{Path, PathBuf},
    time::UNIX_EPOCH,
};
use uuid::Uuid;

pub fn file(root: &Path, host: Uuid) -> PathBuf {
    root.join(format!("{host}.cwd"))
}

pub fn directory(root: &Path, host: Uuid) -> Option<PathBuf> {
    let path = file(root, host);
    let meta = fs::symlink_metadata(&path).ok()?;
    if !meta.is_file() || meta.len() > 4096 {
        return None;
    }
    let mut value = String::new();
    fs::File::open(path).ok()?.take(4097).read_to_string(&mut value).ok()?;
    if value.len() > 4096 || value.contains('\0') {
        return None;
    }
    #[cfg(windows)]
    if value.starts_with(r"\\") || value.starts_with("//") {
        return None;
    }
    let dir = PathBuf::from(value);
    (dir.is_absolute() && dir.is_dir()).then_some(dir)
}

pub fn time(root: &Path, host: Uuid) -> Option<u64> {
    let meta = fs::symlink_metadata(file(root, host)).ok()?;
    if !meta.is_file() || meta.len() == 0 {
        return None;
    }
    Some(meta.modified().ok()?.duration_since(UNIX_EPOCH).ok()?.as_millis() as u64)
}

#[cfg(target_os = "macos")]
pub struct Startup(PathBuf);

#[cfg(target_os = "macos")]
impl Startup {
    pub fn prepare(path: &Path) -> std::io::Result<Self> {
        use std::os::unix::fs::DirBuilderExt;
        let dir = path.with_extension("startup");
        fs::DirBuilder::new().mode(0o700).create(&dir)?;
        let startup = Self(dir);
        fs::write(startup.0.join(".zshenv"), include_str!("prompt.zsh"))?;
        Ok(startup)
    }

    pub fn configure(&self, cmd: &mut std::process::Command) {
        if let Some(original) = std::env::var_os("ZDOTDIR") {
            cmd.env("TWB_ORIGINAL_ZDOTDIR", original);
        } else {
            cmd.env_remove("TWB_ORIGINAL_ZDOTDIR");
        }
        cmd.env("ZDOTDIR", &self.0);
    }
}

#[cfg(target_os = "macos")]
impl Drop for Startup {
    fn drop(&mut self) {
        let _ = fs::remove_file(self.0.join(".zshenv"));
        let _ = fs::remove_dir(&self.0);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn restore_only_existing_absolute_directories() {
        let root = std::env::temp_dir().join(format!("tw-{}", Uuid::new_v4()));
        fs::create_dir(&root).unwrap();
        let id = Uuid::new_v4();
        let state = file(&root, id);
        for invalid in ["", ".", "not a folder", &"x".repeat(4097)] {
            fs::write(&state, invalid).unwrap();
            assert_eq!(directory(&root, id), None);
        }
        let dir = root.join("งาน ' one");
        fs::create_dir(&dir).unwrap();
        fs::write(&state, dir.to_str().unwrap()).unwrap();
        assert_eq!(directory(&root, id).as_ref(), Some(&dir));
        assert!(time(&root, id).is_some());
        fs::remove_dir(dir).unwrap();
        assert_eq!(directory(&root, id), None);
        fs::remove_file(state).unwrap();
        fs::remove_dir(root).unwrap();
    }
}
