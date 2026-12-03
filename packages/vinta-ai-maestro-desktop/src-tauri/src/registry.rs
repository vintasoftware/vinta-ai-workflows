//! The app's project list: paths and choices, nothing else (no token, no project content).
//! One JSON file in the app's data directory, written atomically.

use serde::{Deserialize, Serialize};
use std::fs;
use std::path::{Path, PathBuf};

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ProjectEntry {
    pub id: String,
    pub name: String,
    /// The project's real path, as canonicalized when it was added.
    pub path: String,
    /// Milliseconds since the epoch.
    pub last_opened: Option<u64>,
    /// Where its `ui` runs. Lists written before 0.11 have none: local.
    #[serde(default)]
    pub kind: ProjectKind,
}

/// Where a project's `ui` runs (desktop plan §3.7 and 3c).
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Eq, Default)]
#[serde(tag = "type", rename_all = "lowercase")]
pub enum ProjectKind {
    /// Started by the app on this machine.
    #[default]
    Local,
    /// Started by the app inside a WSL distro; `path` keeps the folder's Windows (`\\wsl.localhost`) path.
    Wsl {
        distro: String,
        #[serde(rename = "linuxPath")]
        linux_path: String,
    },
    /// Started by the person on another machine and reached through an SSH port-forward.
    /// `url` carries no token: the app keeps that in memory only.
    Remote { url: String },
}

#[derive(Serialize, Deserialize, Clone, Copy, Debug, PartialEq, Eq, Default)]
#[serde(rename_all = "lowercase")]
pub enum NotificationDetail {
    /// `<project>: <scope> <id>: <reason>`.
    #[default]
    Full,
    /// The reason and a count only: no project name, no ids.
    Minimal,
}

#[derive(Serialize, Deserialize, Clone, Debug, Default)]
#[serde(rename_all = "camelCase")]
struct RegistryFile {
    #[serde(default)]
    projects: Vec<ProjectEntry>,
    #[serde(default)]
    notification_detail: NotificationDetail,
}

pub struct Registry {
    file: PathBuf,
    data: RegistryFile,
}

impl Registry {
    /// Reads the list, or starts an empty one when there is none or it does not parse.
    pub fn load(file: PathBuf) -> Registry {
        let data = fs::read_to_string(&file)
            .ok()
            .and_then(|text| serde_json::from_str(&text).ok())
            .unwrap_or_default();
        Registry { file, data }
    }

    pub fn projects(&self) -> &[ProjectEntry] {
        &self.data.projects
    }

    pub fn get(&self, id: &str) -> Option<&ProjectEntry> {
        self.data.projects.iter().find(|project| project.id == id)
    }

    pub fn notification_detail(&self) -> NotificationDetail {
        self.data.notification_detail
    }

    pub fn set_notification_detail(&mut self, detail: NotificationDetail) -> Result<(), String> {
        self.data.notification_detail = detail;
        self.save()
    }

    /// Adds a folder. Refuses a duplicate (by real path) rather than listing it twice.
    pub fn add(&mut self, path: &Path) -> Result<ProjectEntry, String> {
        let real = fs::canonicalize(path).map_err(|_| "that folder does not exist".to_string())?;
        if !real.is_dir() {
            return Err("that is not a folder".into());
        }
        let real_text = real.to_string_lossy().to_string();
        if let Some(existing) = self.data.projects.iter().find(|project| project.path == real_text) {
            return Err(format!("already in the list as {}", existing.name));
        }
        let name = real
            .file_name()
            .map(|name| name.to_string_lossy().to_string())
            .unwrap_or_else(|| real_text.clone());
        let kind = match crate::wsl::parse_unc(&real_text) {
            Some((distro, linux_path)) => ProjectKind::Wsl { distro, linux_path },
            None => ProjectKind::Local,
        };
        let entry = ProjectEntry { id: project_id(&real_text), name, path: real_text, last_opened: None, kind };
        self.data.projects.push(entry.clone());
        self.save()?;
        Ok(entry)
    }

    fn remote_at(&self, url: &str) -> Option<&ProjectEntry> {
        self.data.projects.iter().find(|project| matches!(&project.kind, ProjectKind::Remote { url: listed } if listed == url))
    }

    /// Adds a remote project by its loopback address (no token). Refuses an address already listed.
    pub fn add_remote(&mut self, name: &str, url: &str) -> Result<ProjectEntry, String> {
        if let Some(existing) = self.remote_at(url) {
            return Err(format!("already in the list as {}", existing.name));
        }
        let name = match name.trim() {
            "" => format!("Remote on {}", url.rsplit(':').next().unwrap_or(url)),
            name => name.to_string(),
        };
        // A remote's address changes (`set_remote_url`), so its id cannot come from the address alone.
        let id = (0u32..)
            .map(|n| project_id(&format!("remote:{url}:{n}")))
            .find(|id| self.get(id).is_none())
            .unwrap_or_default();
        let entry = ProjectEntry {
            id,
            name,
            path: url.to_string(),
            last_opened: None,
            kind: ProjectKind::Remote { url: url.to_string() },
        };
        self.data.projects.push(entry.clone());
        self.save()?;
        Ok(entry)
    }

    /// Points a remote project at the address its `ui` printed this time (the tunnel's port may differ).
    pub fn set_remote_url(&mut self, id: &str, url: &str) -> Result<(), String> {
        if self.remote_at(url).is_some_and(|other| other.id != id) {
            return Err("another remote project in the list uses that address".into());
        }
        let project = self.data.projects.iter_mut().find(|project| project.id == id).ok_or("no such project")?;
        if !matches!(project.kind, ProjectKind::Remote { .. }) {
            return Err("that project is not a remote one".into());
        }
        project.kind = ProjectKind::Remote { url: url.to_string() };
        project.path = url.to_string();
        self.save()
    }

    /// Removes the entry. Deletes nothing in the folder.
    pub fn remove(&mut self, id: &str) -> Result<(), String> {
        self.data.projects.retain(|project| project.id != id);
        self.save()
    }

    pub fn touch(&mut self, id: &str, now_ms: u64) -> Result<(), String> {
        if let Some(project) = self.data.projects.iter_mut().find(|project| project.id == id) {
            project.last_opened = Some(now_ms);
        }
        self.save()
    }

    fn save(&self) -> Result<(), String> {
        if let Some(dir) = self.file.parent() {
            fs::create_dir_all(dir).map_err(|error| format!("cannot create the app's data folder: {error}"))?;
        }
        let text = serde_json::to_string_pretty(&self.data).map_err(|error| error.to_string())?;
        let temp = self.file.with_extension("json.tmp");
        fs::write(&temp, text).map_err(|error| format!("cannot write the project list: {error}"))?;
        fs::rename(&temp, &self.file).map_err(|error| format!("cannot write the project list: {error}"))
    }
}

/// A stable, opaque id for a path: FNV-1a, 64 bits, hex. Never shown as a path.
pub fn project_id(real_path: &str) -> String {
    let mut hash: u64 = 0xcbf2_9ce4_8422_2325;
    for byte in real_path.as_bytes() {
        hash ^= u64::from(*byte);
        hash = hash.wrapping_mul(0x0100_0000_01b3);
    }
    format!("p{hash:016x}")
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_dir(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("maestro-desktop-{name}-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn adds_lists_refuses_duplicates_and_survives_a_reload() {
        let dir = temp_dir("registry");
        let project = dir.join("storefront");
        fs::create_dir_all(&project).unwrap();
        let file = dir.join("data").join("projects.json");

        let mut registry = Registry::load(file.clone());
        let entry = registry.add(&project).unwrap();
        assert_eq!(entry.name, "storefront");
        assert!(registry.add(&project).unwrap_err().contains("already in the list"));

        let reloaded = Registry::load(file.clone());
        assert_eq!(reloaded.projects(), std::slice::from_ref(&entry));

        let mut reloaded = reloaded;
        reloaded.remove(&entry.id).unwrap();
        assert!(Registry::load(file).projects().is_empty());
        // Removing an entry deletes nothing in the folder.
        assert!(project.is_dir());
    }

    #[test]
    fn reads_a_list_written_before_kinds_as_local() {
        let dir = temp_dir("registry-legacy");
        let file = dir.join("projects.json");
        fs::write(&file, r#"{"projects":[{"id":"p1","name":"shop","path":"/x/shop","lastOpened":null}]}"#).unwrap();
        assert_eq!(Registry::load(file).projects()[0].kind, ProjectKind::Local);
    }

    #[test]
    fn keeps_remote_projects_by_address_and_never_their_token() {
        let dir = temp_dir("registry-remote");
        let file = dir.join("projects.json");
        let mut registry = Registry::load(file.clone());
        let entry = registry.add_remote("", "http://127.0.0.1:47123").unwrap();
        assert_eq!(entry.name, "Remote on 47123");
        assert!(registry.add_remote("again", "http://127.0.0.1:47123").unwrap_err().contains("already"));
        registry.set_remote_url(&entry.id, "http://127.0.0.1:47200").unwrap();
        let text = fs::read_to_string(&file).unwrap();
        assert!(text.contains(r#""type": "remote""#) && text.contains("47200") && !text.contains("token"));
        let other = registry.add_remote("devbox", "http://127.0.0.1:47123").unwrap();
        assert!(registry.set_remote_url(&other.id, "http://127.0.0.1:47200").is_err());
    }

    #[test]
    fn ids_are_stable_and_opaque() {
        assert_eq!(project_id("/a/b"), project_id("/a/b"));
        assert_ne!(project_id("/a/b"), project_id("/a/c"));
        assert!(!project_id("/a/b").contains('/'));
    }
}
