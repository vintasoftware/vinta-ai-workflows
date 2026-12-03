//! The "notifier present" record maestro's run jobs read
//! (`src/attention/notifier-record.ts`): this app's pid and the real paths of
//! the projects it has open. A job for one of those projects stays quiet,
//! because the app raises that project's notifications; every other project's
//! jobs notify by themselves. Paths and a pid only — no token, no content.

use serde::Serialize;
use std::fs;
use std::path::PathBuf;

/// Must match maestro's `NOTIFIER_RECORD_ENV`.
const RECORD_ENV: &str = "VINTA_AI_MAESTRO_NOTIFIER_RECORD";

#[derive(Serialize)]
struct Record<'a> {
    pid: u32,
    projects: &'a [String],
}

pub fn path() -> Option<PathBuf> {
    if let Ok(path) = std::env::var(RECORD_ENV) {
        if !path.is_empty() {
            return Some(PathBuf::from(path));
        }
    }
    let home = std::env::var_os("HOME").or_else(|| std::env::var_os("USERPROFILE"))?;
    Some(PathBuf::from(home).join(".vinta-ai-maestro").join("notifier.json"))
}

/// Writes the record, or removes it when no project is open.
pub fn write(open_projects: &[String]) {
    let Some(path) = path() else { return };
    if open_projects.is_empty() {
        remove();
        return;
    }
    if let Some(dir) = path.parent() {
        let _ = fs::create_dir_all(dir);
    }
    let Ok(text) = serde_json::to_string(&Record { pid: std::process::id(), projects: open_projects }) else {
        return;
    };
    let temp = path.with_extension("json.tmp");
    if fs::write(&temp, text).is_ok() {
        let _ = fs::rename(&temp, &path);
    }
}

/// On exit. A crash leaves it behind, and maestro ignores a record whose pid is gone.
pub fn remove() {
    if let Some(path) = path() {
        let _ = fs::remove_file(path);
    }
}
