use std::collections::BTreeMap;
use std::path::Path;
use serde::Serialize;

#[derive(Debug, Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct GitFileChange {
    pub rel_path: String,
    pub status: String,
    pub added: usize,
    pub removed: usize,
}

pub fn read_head_blob(root: &Path, rel_path: &str) -> Result<Option<String>, String> {
    let Ok(repo) = gix::open(root) else {
        return Ok(None);
    };
    let spec = format!("HEAD:{}", rel_path.replace('\\', "/"));
    let Ok(id) = repo.rev_parse_single(spec.as_str()) else {
        return Ok(None);
    };
    let Ok(obj) = id.object() else {
        return Ok(None);
    };
    let blob = obj.into_blob();
    if blob.data.iter().take(8192).any(|&b| b == 0) {
        return Err("Binary HEAD blob".to_string());
    }
    Ok(Some(String::from_utf8_lossy(&blob.data).into_owned()))
}

pub fn git_status(root: &Path) -> Result<BTreeMap<String, GitFileChange>, String> {
    let mut map = BTreeMap::new();
    let Ok(repo) = gix::open(root) else {
        return Ok(map);
    };

    let platform = repo.status(gix::progress::Discard).map_err(|e| e.to_string())?;
    let iter = platform.into_iter(Vec::new()).map_err(|e| e.to_string())?;

    for item in iter {
        let item = item.map_err(|e| e.to_string())?;
        let rel = item.location().to_string();
        let status = match item {
            gix::status::Item::IndexWorktree(iw) => match iw {
                gix::status::index_worktree::Item::DirectoryContents { entry, .. } => {
                    match entry.status {
                        gix::dir::entry::Status::Untracked => "?",
                        _ => continue,
                    }
                }
                gix::status::index_worktree::Item::Modification { status, .. } => match status {
                    gix::status::plumbing::index_as_worktree::EntryStatus::Change(
                        gix::status::plumbing::index_as_worktree::Change::Removed,
                    ) => "D",
                    _ => "M",
                },
                gix::status::index_worktree::Item::Rewrite { .. } => "M",
            },
            gix::status::Item::TreeIndex(ti) => match ti {
                gix::diff::index::ChangeRef::Addition { .. } => "A",
                gix::diff::index::ChangeRef::Deletion { .. } => "D",
                gix::diff::index::ChangeRef::Modification { .. }
                | gix::diff::index::ChangeRef::Rewrite { .. } => "M",
            },
        };

        map.entry(rel.clone()).or_insert(GitFileChange {
            rel_path: rel,
            status: status.to_string(),
            added: 0,
            removed: 0,
        });
    }

    Ok(map)
}

pub fn revert_file(root: &Path, rel_path: &str) -> Result<(), String> {
    if rel_path.is_empty() || rel_path.contains("..") {
        return Err("Invalid relative path".to_string());
    }
    let clean = rel_path.replace('\\', "/");
    let out = std::process::Command::new("git")
        .args(["checkout", "--", &clean])
        .current_dir(root)
        .output()
        .map_err(|e| format!("git checkout failed: {e}"))?;
    if !out.status.success() {
        let stderr = String::from_utf8_lossy(&out.stderr).trim().to_string();
        return Err(if stderr.is_empty() {
            "git checkout failed".to_string()
        } else {
            stderr
        });
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    use std::process::Command;

    #[test]
    fn non_git_dir_returns_empty_map() {
        let dir = std::env::temp_dir().join(format!("ale-core-nongit-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        let res = git_status(&dir).unwrap();
        assert!(res.is_empty());
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn detects_untracked_and_modified_files_in_git_repo() {
        let dir = std::env::temp_dir().join(format!("ale-core-git-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();

        let run = |args: &[&str]| {
            Command::new("git")
                .args(args)
                .current_dir(&dir)
                .env("GIT_CONFIG_GLOBAL", "")
                .status()
                .unwrap()
        };
        assert!(run(&["init"]).success());
        assert!(run(&["config", "user.email", "test@example.com"]).success());
        assert!(run(&["config", "user.name", "Test"]).success());
        fs::write(dir.join("tracked.txt"), "hello\n").unwrap();
        assert!(run(&["add", "tracked.txt"]).success());
        assert!(run(&["commit", "-m", "init"]).success());

        fs::write(dir.join("tracked.txt"), "hello\nworld\n").unwrap();
        fs::write(dir.join("new.txt"), "new\n").unwrap();

        let res = git_status(&dir).unwrap();
        assert_eq!(res.get("tracked.txt").map(|c| c.status.as_str()), Some("M"));
        assert_eq!(res.get("new.txt").map(|c| c.status.as_str()), Some("?"));

        let head = read_head_blob(&dir, "tracked.txt").unwrap();
        assert_eq!(head.as_deref(), Some("hello\n"));

        let _ = fs::remove_dir_all(&dir);
    }
}
