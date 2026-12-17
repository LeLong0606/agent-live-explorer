use std::collections::{BTreeMap, HashMap};
use std::fs;
use std::path::Path;
use std::sync::{Mutex, OnceLock};
use std::time::UNIX_EPOCH;
use serde::Serialize;
use similar::{ChangeTag, TextDiff};

const MAX_DIFF_FILES: usize = 200;
const MAX_LINE_DIFF_BYTES: u64 = 256 * 1024;
const MAX_DIFF_CACHE_ENTRIES: usize = 2048;

#[derive(Debug, Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct GitFileChange {
    pub rel_path: String,
    pub status: String,
    pub staged: bool,
    pub unstaged: bool,
    pub added: usize,
    pub removed: usize,
}

fn diff_cache() -> &'static Mutex<HashMap<String, (u64, u64, usize, usize)>> {
    static CACHE: OnceLock<Mutex<HashMap<String, (u64, u64, usize, usize)>>> = OnceLock::new();
    CACHE.get_or_init(|| Mutex::new(HashMap::new()))
}

pub(crate) fn discover_work_dir(root: &Path) -> Option<std::path::PathBuf> {
    let repo = gix::discover(root).ok()?;
    repo.work_dir().map(|p| p.to_path_buf())
}

fn discover_repo_with_prefix(root: &Path) -> Option<(gix::Repository, String)> {
    let repo = gix::discover(root).ok()?;
    let Some(workdir) = repo.work_dir() else {
        return Some((repo, String::new()));
    };
    let Ok(repo_canon) = workdir.canonicalize() else {
        return Some((repo, String::new()));
    };
    let Ok(ws_canon) = root.canonicalize() else {
        return Some((repo, String::new()));
    };
    if ws_canon == repo_canon {
        return Some((repo, String::new()));
    }
    if let Ok(rel) = ws_canon.strip_prefix(&repo_canon) {
        let norm = rel.to_string_lossy().replace('\\', "/").trim_matches('/').to_string();
        return Some((repo, norm));
    }
    Some((repo, String::new()))
}

fn map_repo_rel_to_workspace(repo_rel: &str, prefix: &str) -> Option<String> {
    let clean = repo_rel.replace('\\', "/").trim_matches('/').to_string();
    if prefix.is_empty() {
        return Some(clean);
    }
    if clean == prefix {
        return None;
    }
    let with_slash = format!("{prefix}/");
    clean.strip_prefix(&with_slash).map(|s| s.to_string())
}

fn status_priority(status: &str) -> u8 {
    match status {
        "!" => 6,
        "D" => 5,
        "R" => 4,
        "M" => 3,
        "A" => 2,
        "U" | "?" => 1,
        _ => 0,
    }
}

fn merge_status(current: &str, incoming: &str) -> String {
    if status_priority(incoming) > status_priority(current) {
        incoming.to_string()
    } else {
        current.to_string()
    }
}

fn upsert_change(
    map: &mut BTreeMap<String, GitFileChange>,
    rel: String,
    status: &str,
    staged: bool,
    unstaged: bool,
) {
    if rel.is_empty() {
        return;
    }
    map.entry(rel.clone())
        .and_modify(|existing| {
            existing.status = merge_status(&existing.status, status);
            existing.staged |= staged;
            existing.unstaged |= unstaged;
        })
        .or_insert_with(|| GitFileChange {
            rel_path: rel,
            status: status.to_string(),
            staged,
            unstaged,
            added: 0,
            removed: 0,
        });
}

fn read_repo_head_blob(repo: &gix::Repository, repo_rel: &str) -> Result<Option<String>, String> {
    let spec = format!("HEAD:{}", repo_rel.replace('\\', "/"));
    let Ok(id) = repo.rev_parse_single(spec.as_str()) else {
        return Ok(None);
    };
    let Ok(obj) = id.object() else {
        return Ok(None);
    };
    let blob = obj.into_blob();
    if blob.data.len() as u64 > MAX_LINE_DIFF_BYTES
        || blob.data.iter().take(8192).any(|&b| b == 0)
    {
        return Err("Binary or oversized HEAD blob".to_string());
    }
    Ok(Some(String::from_utf8_lossy(&blob.data).into_owned()))
}

pub fn read_head_blob(root: &Path, rel_path: &str) -> Result<Option<String>, String> {
    let Some((repo, prefix)) = discover_repo_with_prefix(root) else {
        return Ok(None);
    };
    let clean = rel_path.replace('\\', "/").trim_start_matches('/').to_string();
    let repo_rel = if prefix.is_empty() {
        clean
    } else {
        format!("{prefix}/{clean}")
    };
    let spec = format!("HEAD:{repo_rel}");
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

fn compute_diff_counts(
    repo: &gix::Repository,
    prefix: &str,
    root: &Path,
    rel_path: &str,
    status: &str,
) -> (usize, usize) {
    if status == "D" || status == "!" {
        return (0, 0);
    }
    let abs = root.join(rel_path);
    let Ok(meta) = fs::metadata(&abs) else {
        return (0, 0);
    };
    if !meta.is_file() || meta.len() > MAX_LINE_DIFF_BYTES {
        return (0, 0);
    }
    let mtime_ms = meta
        .modified()
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0);
    let size = meta.len();
    let head_id = repo
        .head_id()
        .ok()
        .map(|id| id.to_hex().to_string())
        .unwrap_or_default();
    let cache_key = format!("{}|{}|{}", abs.to_string_lossy(), status, head_id);

    if let Ok(guard) = diff_cache().lock() {
        if let Some(&(c_mtime, c_size, c_add, c_del)) = guard.get(&cache_key) {
            if c_mtime == mtime_ms && c_size == size {
                return (c_add, c_del);
            }
        }
    }

    let Ok(bytes) = fs::read(&abs) else {
        return (0, 0);
    };
    if bytes.iter().take(8192).any(|&b| b == 0) {
        return (0, 0);
    }
    let new_text = String::from_utf8_lossy(&bytes);

    let (added, removed) = if status == "U" {
        (new_text.lines().count(), 0)
    } else {
        let repo_rel = if prefix.is_empty() {
            rel_path.to_string()
        } else {
            format!("{prefix}/{rel_path}")
        };
        match read_repo_head_blob(repo, &repo_rel) {
            Ok(Some(old_text)) => {
                let diff = TextDiff::from_lines(old_text.as_str(), new_text.as_ref());
                let mut add = 0usize;
                let mut del = 0usize;
                for change in diff.iter_all_changes() {
                    match change.tag() {
                        ChangeTag::Insert => add += 1,
                        ChangeTag::Delete => del += 1,
                        ChangeTag::Equal => {}
                    }
                }
                (add, del)
            }
            Ok(None) => (new_text.lines().count(), 0),
            Err(_) => (0, 0),
        }
    };

    if let Ok(mut guard) = diff_cache().lock() {
        if guard.len() >= MAX_DIFF_CACHE_ENTRIES {
            guard.clear();
        }
        guard.insert(cache_key, (mtime_ms, size, added, removed));
    }

    (added, removed)
}

pub fn git_status(root: &Path) -> Result<BTreeMap<String, GitFileChange>, String> {
    let mut map = BTreeMap::new();
    let Some((repo, prefix)) = discover_repo_with_prefix(root) else {
        return Ok(map);
    };

    let platform = repo
        .status(gix::progress::Discard)
        .map_err(|e| e.to_string())?
        .untracked_files(gix::status::UntrackedFiles::Files);
    let iter = platform.into_iter(Vec::new()).map_err(|e| e.to_string())?;

    for item in iter {
        let item = item.map_err(|e| e.to_string())?;
        let raw_rel = item.location().to_string();
        let Some(rel) = map_repo_rel_to_workspace(&raw_rel, &prefix) else {
            continue;
        };
        match item {
            gix::status::Item::IndexWorktree(iw) => match iw {
                gix::status::index_worktree::Item::DirectoryContents { entry, .. } => {
                    if matches!(entry.status, gix::dir::entry::Status::Untracked) {
                        upsert_change(&mut map, rel, "U", false, true);
                    }
                }
                gix::status::index_worktree::Item::Modification { status, .. } => {
                    let code = match status {
                        gix::status::plumbing::index_as_worktree::EntryStatus::Conflict { .. } => "!",
                        gix::status::plumbing::index_as_worktree::EntryStatus::Change(
                            gix::status::plumbing::index_as_worktree::Change::Removed,
                        ) => "D",
                        _ => "M",
                    };
                    upsert_change(&mut map, rel, code, false, true);
                }
                gix::status::index_worktree::Item::Rewrite { .. } => {
                    upsert_change(&mut map, rel, "R", false, true);
                }
            },
            gix::status::Item::TreeIndex(ti) => match ti {
                gix::diff::index::ChangeRef::Addition { .. } => {
                    upsert_change(&mut map, rel, "A", true, false);
                }
                gix::diff::index::ChangeRef::Deletion { .. } => {
                    upsert_change(&mut map, rel, "D", true, false);
                }
                gix::diff::index::ChangeRef::Modification { .. } => {
                    upsert_change(&mut map, rel, "M", true, false);
                }
                gix::diff::index::ChangeRef::Rewrite { .. } => {
                    upsert_change(&mut map, rel, "R", true, false);
                }
            },
        }
    }

    if let Ok(index) = repo.index() {
        for entry in index.entries() {
            if entry.stage_raw() != 0 {
                let raw_rel = String::from_utf8_lossy(entry.path(&index)).into_owned();
                if let Some(rel) = map_repo_rel_to_workspace(&raw_rel, &prefix) {
                    upsert_change(&mut map, rel, "!", false, true);
                }
            }
        }
    }

    if map.len() <= MAX_DIFF_FILES {
        let keys: Vec<(String, String)> = map
            .iter()
            .map(|(k, v)| (k.clone(), v.status.clone()))
            .collect();
        for (rel_path, status) in keys {
            let (added, removed) = compute_diff_counts(&repo, &prefix, root, &rel_path, &status);
            if let Some(entry) = map.get_mut(&rel_path) {
                entry.added = added;
                entry.removed = removed;
            }
        }
    }

    Ok(map)
}

pub fn revert_file(root: &Path, rel_path: &str) -> Result<(), String> {
    if rel_path.is_empty() || rel_path.starts_with(':') {
        return Err("Invalid relative path".to_string());
    }
    let clean = rel_path.replace('\\', "/");
    if clean.starts_with('/') {
        return Err("Invalid relative path".to_string());
    }
    let mut has_normal = false;
    for comp in Path::new(&clean).components() {
        match comp {
            std::path::Component::Normal(_) => has_normal = true,
            std::path::Component::CurDir => {}
            std::path::Component::ParentDir
            | std::path::Component::RootDir
            | std::path::Component::Prefix(_) => {
                return Err("Invalid relative path".to_string());
            }
        }
    }
    if !has_normal {
        return Err("Invalid relative path".to_string());
    }
    if fs::symlink_metadata(root.join(&clean)).is_ok_and(|m| m.is_dir()) {
        return Err("Cannot revert a directory".to_string());
    }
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

    fn init_temp_git(tag: &str) -> std::path::PathBuf {
        let dir = std::env::temp_dir().join(format!("ale-core-git-{}-{}", tag, std::process::id()));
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
        dir
    }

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
        let dir = init_temp_git("basic");
        let run = |args: &[&str]| {
            Command::new("git")
                .args(args)
                .current_dir(&dir)
                .env("GIT_CONFIG_GLOBAL", "")
                .status()
                .unwrap()
        };
        fs::write(dir.join("tracked.txt"), "hello\n").unwrap();
        assert!(run(&["add", "tracked.txt"]).success());
        assert!(run(&["commit", "-m", "init"]).success());

        fs::write(dir.join("tracked.txt"), "hello\nworld\n").unwrap();
        fs::write(dir.join("new.txt"), "line1\nline2\n").unwrap();

        let res = git_status(&dir).unwrap();
        let tracked = res.get("tracked.txt").expect("tracked.txt present");
        assert_eq!(tracked.status, "M");
        assert!(!tracked.staged);
        assert!(tracked.unstaged);
        assert_eq!(tracked.added, 1);
        assert_eq!(tracked.removed, 0);

        let untracked = res.get("new.txt").expect("new.txt present");
        assert_eq!(untracked.status, "U");
        assert!(!untracked.staged);
        assert!(untracked.unstaged);
        assert_eq!(untracked.added, 2);

        let head = read_head_blob(&dir, "tracked.txt").unwrap();
        assert_eq!(head.as_deref(), Some("hello\n"));

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn detects_staged_unstaged_rename_delete_and_subfolder() {
        let dir = init_temp_git("rich");
        let run = |args: &[&str]| {
            Command::new("git")
                .args(args)
                .current_dir(&dir)
                .env("GIT_CONFIG_GLOBAL", "")
                .status()
                .unwrap()
        };
        fs::create_dir_all(dir.join("sub")).unwrap();
        fs::write(dir.join("sub/keep.txt"), "one\ntwo\n").unwrap();
        fs::write(dir.join("old.txt"), "rename me\n").unwrap();
        fs::write(dir.join("gone.txt"), "bye\n").unwrap();
        assert!(run(&["add", "."]).success());
        assert!(run(&["commit", "-m", "init"]).success());

        // Staged addition
        fs::write(dir.join("sub/added.txt"), "a\nb\nc\n").unwrap();
        assert!(run(&["add", "sub/added.txt"]).success());

        // Staged + unstaged modification
        fs::write(dir.join("sub/keep.txt"), "one\ntwo\nthree\n").unwrap();
        assert!(run(&["add", "sub/keep.txt"]).success());
        fs::write(dir.join("sub/keep.txt"), "one\ntwo\nthree\nfour\n").unwrap();

        // Staged rename
        assert!(run(&["mv", "old.txt", "moved.txt"]).success());

        // Deleted file
        fs::remove_file(dir.join("gone.txt")).unwrap();

        let res = git_status(&dir).unwrap();
        assert_eq!(res.get("sub/added.txt").map(|c| (c.status.as_str(), c.staged)), Some(("A", true)));
        let keep = res.get("sub/keep.txt").expect("keep.txt");
        assert_eq!(keep.status, "M");
        assert!(keep.staged && keep.unstaged);
        assert_eq!(keep.added, 2);
        assert_eq!(res.get("moved.txt").map(|c| c.status.as_str()), Some("R"));
        assert_eq!(res.get("gone.txt").map(|c| c.status.as_str()), Some("D"));

        // Subfolder discovery strips prefix
        let sub_res = git_status(&dir.join("sub")).unwrap();
        assert_eq!(sub_res.get("added.txt").map(|c| c.status.as_str()), Some("A"));
        assert_eq!(sub_res.get("keep.txt").map(|c| c.status.as_str()), Some("M"));
        assert!(!sub_res.contains_key("moved.txt"));

        let head_sub = read_head_blob(&dir.join("sub"), "keep.txt").unwrap();
        assert_eq!(head_sub.as_deref(), Some("one\ntwo\n"));

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn detects_merge_conflict_entries() {
        let dir = init_temp_git("conflict");
        let run = |args: &[&str]| {
            Command::new("git")
                .args(args)
                .current_dir(&dir)
                .env("GIT_CONFIG_GLOBAL", "")
                .output()
                .unwrap()
        };
        fs::write(dir.join("shared.txt"), "base\n").unwrap();
        assert!(run(&["add", "shared.txt"]).status.success());
        assert!(run(&["commit", "-m", "base"]).status.success());
        let base_branch = String::from_utf8_lossy(&run(&["rev-parse", "--abbrev-ref", "HEAD"]).stdout)
            .trim()
            .to_string();

        assert!(run(&["checkout", "-b", "side"]).status.success());
        fs::write(dir.join("shared.txt"), "side\n").unwrap();
        assert!(run(&["commit", "-am", "side"]).status.success());

        assert!(run(&["checkout", &base_branch]).status.success());
        fs::write(dir.join("shared.txt"), "main\n").unwrap();
        assert!(run(&["commit", "-am", "main"]).status.success());

        let merge_out = run(&["merge", "side"]);
        assert!(!merge_out.status.success());

        let res = git_status(&dir).unwrap();
        assert_eq!(res.get("shared.txt").map(|c| c.status.as_str()), Some("!"));

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn revert_file_rejects_traversal_absolute_and_magic_paths() {
        let dir = std::env::temp_dir().join(format!("ale-core-git-rev-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(dir.join("sub")).unwrap();
        assert!(revert_file(&dir, "").is_err());
        assert!(revert_file(&dir, "../escape.txt").is_err());
        assert!(revert_file(&dir, "/etc/passwd").is_err());
        assert!(revert_file(&dir, "C:\\Windows\\win.ini").is_err());
        assert!(revert_file(&dir, ":(top)secret.txt").is_err());
        assert!(revert_file(&dir, "sub").is_err());
        let _ = fs::remove_dir_all(&dir);
    }
}
