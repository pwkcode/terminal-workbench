use serde::{Deserialize, Serialize};
use std::{
    fs::{self, OpenOptions},
    io::{self, Read, Write},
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
    pub claude_event: Option<Uuid>,
    #[serde(default)]
    pub custom_name: Option<bool>,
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

const MAX_RECORD_BYTES: usize = 64 * 1024;

#[derive(Default, Serialize)]
pub struct RoomScan {
    pub rooms: Vec<Room>,
    pub skipped_ids: Vec<Uuid>,
    pub unreadable_count: usize,
}

pub(crate) fn read_record(path: &Path, id: Uuid) -> io::Result<Room> {
    if !fs::symlink_metadata(path)?.file_type().is_file() {
        return Err(invalid());
    }
    let mut bytes = Vec::new();
    fs::File::open(path)?.take(MAX_RECORD_BYTES as u64 + 1).read_to_end(&mut bytes)?;
    if bytes.len() > MAX_RECORD_BYTES { return Err(invalid()); }
    let room: Room = serde_json::from_slice(&bytes)?;
    room.validate()?;
    if room.id != id { return Err(invalid()); }
    Ok(room)
}

pub fn load(dir: &Path) -> io::Result<RoomScan> {
    let entries = match fs::read_dir(dir) {
        Ok(entries) => entries,
        Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(RoomScan::default()),
        Err(e) => return Err(e),
    };
    let mut scan = RoomScan::default();
    for entry in entries {
        let path = entry?.path();
        if path.extension().and_then(|v| v.to_str()) != Some("json") {
            continue;
        }
        let id = path.file_stem().and_then(|s| s.to_str())
            .and_then(|s| Uuid::parse_str(s).ok());
        match id {
            Some(id) => match read_record(&path, id) {
                Ok(room) => scan.rooms.push(room),
                Err(_) => {
                    scan.skipped_ids.push(id);
                    scan.unreadable_count += 1;
                }
            },
            None => scan.unreadable_count += 1,
        }
    }
    scan.rooms.sort_by_key(|room| (room.number, room.id));
    scan.skipped_ids.sort_unstable();
    scan.skipped_ids.dedup();
    Ok(scan)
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
    // Refuse to replace a damaged record, even if callers missed the scan.
    // Nothing is moved, deleted, or auto-repaired.
    match fs::symlink_metadata(&final_path) {
        Ok(_) => { read_record(&final_path, room.id)?; }
        Err(e) if e.kind() == io::ErrorKind::NotFound => {}
        Err(e) => return Err(e),
    }
    let tmp = dir.join(format!("{}.tmp", Uuid::new_v4()));
    let data = serde_json::to_vec(room)?;
    if data.len() > MAX_RECORD_BYTES { return Err(invalid()); }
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
            claude_id: Some(Uuid::new_v4()), claude_event: None, custom_name: None, deleted: false,
        };
        assert!(load(&dir).unwrap().rooms.is_empty());
        save(&dir, &room).unwrap();
        fs::write(dir.join("aborted.tmp"), b"{partial").unwrap();
        assert_eq!(load(&dir).unwrap().rooms, vec![room.clone()]);
        room.host_id = Some(Uuid::new_v4());
        room.archived = false;
        save(&dir, &room).unwrap();
        assert_eq!(load(&dir).unwrap().rooms, vec![room.clone()]);
        let mut bad = room.clone();
        bad.cwd = None;
        assert!(save(&dir, &bad).is_err());
        assert_eq!(load(&dir).unwrap().rooms, vec![room]);
        fs::remove_dir_all(dir).unwrap();
    }
    #[test]
    fn malformed_record_does_not_hide_good_rooms_or_allow_overwrite() {
        let dir = std::env::temp_dir().join(format!("twb-rooms-{}", Uuid::new_v4()));
        let room = |number: u32| Room {
            id: Uuid::new_v4(), number, name: format!("ห้อง {number}"), archived: number == 2,
            host_id: None, cwd: Some(std::env::temp_dir()), claude_id: Some(Uuid::new_v4()), claude_event: None, custom_name: None, deleted: false,
        };
        let (first, second, bad) = (room(1), room(2), room(3));
        save(&dir, &first).unwrap();
        save(&dir, &second).unwrap();
        let broken_path = dir.join(format!("{}.json", bad.id));
        fs::write(&broken_path, b"{broken").unwrap();
        let scan = load(&dir).unwrap();
        assert_eq!(scan.rooms, vec![first, second]);
        assert_eq!(scan.skipped_ids, vec![bad.id]);
        assert_eq!(scan.unreadable_count, 1);
        assert!(save(&dir, &bad).is_err());
        assert_eq!(fs::read(&broken_path).unwrap(), b"{broken");
        // Failure to open the store is different from an empty store.
        assert!(load(&broken_path).is_err());
        fs::remove_dir_all(dir).unwrap();
    }

}
