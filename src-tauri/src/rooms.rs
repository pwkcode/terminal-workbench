use serde::{Deserialize, Serialize};
use std::{
    fs::{self, OpenOptions},
    io::{self, Write},
    path::{Path, PathBuf},
};
use uuid::Uuid;

// One record per stable room. Keeper IDs can change without changing the room.
#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
pub struct Room {
    pub id: Uuid,
    pub number: u32,
    pub name: String,
    pub archived: bool,
    pub host_id: Option<Uuid>,
    pub cwd: Option<PathBuf>,
    pub claude_id: Option<Uuid>,
    #[serde(default)]
    pub deleted: bool,
}

fn invalid() -> io::Error {
    io::Error::new(io::ErrorKind::InvalidData, "Invalid room record")
}

impl Room {
    fn validate(&self) -> io::Result<()> {
        if self.number == 0 || self.name.trim().is_empty() || self.name.len() > 320
            || self.name.chars().any(char::is_control)
            || self.cwd.as_ref().is_some_and(|p| !p.is_absolute())
            || (self.claude_id.is_some() && self.cwd.is_none())
        {
            return Err(invalid());
        }
        Ok(())
    }
}

pub fn load(dir: &Path) -> io::Result<Vec<Room>> {
    let entries = match fs::read_dir(dir) {
        Ok(entries) => entries,
        Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(Vec::new()),
        Err(e) => return Err(e),
    };
    let mut rooms = Vec::new();
    for entry in entries {
        let path = entry?.path();
        if path.extension().and_then(|v| v.to_str()) != Some("json") {
            continue;
        }
        let id = path.file_stem().and_then(|s| s.to_str())
            .and_then(|s| Uuid::parse_str(s).ok()).ok_or_else(invalid)?;
        let data = fs::read(path)?;
        if data.len() > 64 * 1024 { return Err(invalid()); }
        let room: Room = serde_json::from_slice(&data)?;
        room.validate()?;
        if room.id != id { return Err(invalid()); }
        rooms.push(room);
    }
    rooms.sort_by_key(|room| (room.number, room.id));
    Ok(rooms)
}

pub fn save(dir: &Path, room: &Room) -> io::Result<()> {
    room.validate()?;
    let mut builder = fs::DirBuilder::new();
    builder.recursive(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::DirBuilderExt;
        builder.mode(0o700);
    }
    builder.create(dir)?;
    let final_path = dir.join(format!("{}.json", room.id));
    let tmp = dir.join(format!("{}.tmp", Uuid::new_v4()));
    let data = serde_json::to_vec(room)?;
    if data.len() > 64 * 1024 { return Err(invalid()); }
    let result = (|| {
        let mut options = OpenOptions::new();
        options.write(true).create_new(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            options.mode(0o600);
        }
        let mut file = options.open(&tmp)?;
        file.write_all(&data)?;
        file.sync_all()?;
        drop(file);
        fs::rename(&tmp, final_path)?;
        #[cfg(unix)]
        fs::File::open(dir)?.sync_all()?;
        Ok(())
    })();
    if result.is_err() { let _ = fs::remove_file(tmp); }
    result
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn durable_title_archive_binding_and_host_replacement() {
        let dir = std::env::temp_dir().join(format!("twb-rooms-{}", Uuid::new_v4()));
        let mut room = Room {
            id: Uuid::new_v4(), number: 1, name: "งานเดิม".into(), archived: true,
            host_id: Some(Uuid::new_v4()), cwd: Some(std::env::temp_dir()),
            claude_id: Some(Uuid::new_v4()), deleted: false,
        };
        assert!(load(&dir).unwrap().is_empty());
        save(&dir, &room).unwrap();
        fs::write(dir.join("aborted.tmp"), b"{partial").unwrap();
        assert_eq!(load(&dir).unwrap(), vec![room.clone()]);
        room.host_id = Some(Uuid::new_v4());
        room.archived = false;
        save(&dir, &room).unwrap();
        assert_eq!(load(&dir).unwrap(), vec![room.clone()]);
        let mut bad = room.clone();
        bad.cwd = None;
        assert!(save(&dir, &bad).is_err());
        assert_eq!(load(&dir).unwrap(), vec![room]);
        fs::remove_dir_all(dir).unwrap();
    }
}
