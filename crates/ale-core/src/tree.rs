use std::cmp::Ordering;
use std::collections::{HashMap, HashSet};
use std::path::{Component, Path, PathBuf};
use ignore::gitignore::{Gitignore, GitignoreBuilder};
use ignore::WalkBuilder;
use serde::Serialize;

pub const IGNORED_DIR_NAMES: &[&str] = &[
    ".git", "node_modules", "dist", ".next", ".orca", ".venv", "venv",
    "__pycache__", ".pytest_cache", "build", "out", "target", "bin", "obj",
    "vendor", "Pods", ".gradle", ".dart_tool", ".nuxt", ".svelte-kit",
    ".angular", ".cache", "coverage", "Library", "Temp", "Intermediate",
    "DerivedData", ".terraform", ".idea", ".vs", ".turbo", ".parcel-cache",
    ".yarn", ".docker-data", "docker-data", "pgdata", "postgres-data",
    "postgresql-data", "mysql-data", "mariadb-data", "mongo-data",
    "mongodb-data", "redis-data", "minio-data", "elastic-data",
    "volumes", ".docker", ".tmp",
];

const NOISY_RUNTIME_SUFFIXES: &[&str] = &[
    ".log",
    ".wal",
    ".shm",
    ".db-wal",
    ".db-shm",
    ".sqlite-journal",
    ".sqlite-wal",
    ".sqlite-shm",
    ".rdb",
    ".aof",
    ".ibd",
    ".pid",
    ".tmp",
    ".swp",
];

pub fn is_noisy_runtime_file(rel: &str) -> bool {
    let lower = rel.trim().to_ascii_lowercase();
    let base = lower.rsplit(['/', '\\']).next().unwrap_or(&lower);
    NOISY_RUNTIME_SUFFIXES.iter().any(|ext| base.ends_with(ext))
}

pub fn is_ignored_name(name: &str) -> bool {
    IGNORED_DIR_NAMES.contains(&name)
}

pub fn is_ignored_rel_path(rel: &str) -> bool {
    rel.split(['/', '\\']).any(|seg| !seg.is_empty() && is_ignored_name(seg))
}

#[derive(Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct TreeNode {
    pub name: String,
    pub rel_path: String,
    pub kind: String,
    pub depth: usize,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub children: Option<Vec<TreeNode>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub loaded: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub ignored: Option<bool>,
}

pub(crate) fn build_gitignore_chain(root: &Path, target: &Path) -> Vec<Gitignore> {
    let base = crate::git::discover_work_dir(root)
        .and_then(|wd| wd.canonicalize().ok())
        .or_else(|| root.canonicalize().ok())
        .unwrap_or_else(|| root.to_path_buf());

    let mut dirs = Vec::new();
    if let Ok(rel) = target.strip_prefix(&base) {
        let mut cur = base.clone();
        dirs.push(cur.clone());
        for comp in rel.components() {
            if let Component::Normal(seg) = comp {
                cur = cur.join(seg);
                dirs.push(cur.clone());
            }
        }
    } else {
        dirs.push(target.to_path_buf());
    }

    let mut matchers = Vec::new();
    let exclude_path = base.join(".git/info/exclude");
    if exclude_path.is_file() {
        let mut b = GitignoreBuilder::new(&base);
        b.add(&exclude_path);
        if let Ok(gi) = b.build() {
            matchers.push(gi);
        }
    }
    for dir in dirs {
        let gi_path = dir.join(".gitignore");
        if gi_path.is_file() {
            let mut b = GitignoreBuilder::new(&dir);
            b.add(&gi_path);
            if let Ok(gi) = b.build() {
                matchers.push(gi);
            }
        }
    }
    matchers
}

pub(crate) fn build_workspace_gitignores(root: &Path) -> Vec<Gitignore> {
    let mut matchers = build_gitignore_chain(root, root);
    let mut nested_dirs: Vec<PathBuf> = Vec::new();
    let mut walker = WalkBuilder::new(root);
    walker
        .max_depth(Some(6))
        .hidden(false)
        .follow_links(false)
        .git_ignore(false)
        .git_global(false)
        .git_exclude(false)
        .parents(false)
        .filter_entry(|entry| {
            let name = entry.file_name().to_string_lossy();
            entry.depth() == 0 || !is_ignored_name(&name)
        });
    for result in walker.build() {
        let Ok(entry) = result else { continue };
        if entry.depth() == 0 || !entry.file_type().is_some_and(|ft| ft.is_file()) {
            continue;
        }
        if entry.file_name() == ".gitignore" {
            if let Some(dir) = entry.path().parent() {
                if dir != root {
                    nested_dirs.push(dir.to_path_buf());
                }
            }
        }
    }
    nested_dirs.sort();
    for dir in nested_dirs {
        let gi_path = dir.join(".gitignore");
        let mut b = GitignoreBuilder::new(&dir);
        b.add(&gi_path);
        if let Ok(gi) = b.build() {
            matchers.push(gi);
        }
    }
    matchers
}

pub(crate) fn is_path_gitignored(matchers: &[Gitignore], abs_path: &Path, is_dir: bool) -> bool {
    let mut ignored = false;
    for gi in matchers {
        match gi.matched_path_or_any_parents(abs_path, is_dir) {
            ignore::Match::Ignore(_) => ignored = true,
            ignore::Match::Whitelist(_) => ignored = false,
            ignore::Match::None => {}
        }
    }
    ignored
}

pub fn resolve_inside_root(root: &Path, rel: &str) -> Result<(PathBuf, String), String> {
    let normalized = rel.replace('\\', "/").trim_matches('/').to_string();
    let mut joined = root.to_path_buf();
    for comp in Path::new(&normalized).components() {
        match comp {
            Component::Normal(s) => joined.push(s),
            Component::CurDir => {}
            Component::ParentDir | Component::RootDir | Component::Prefix(_) => {
                return Err("Path outside workspace".to_string());
            }
        }
    }
    let root_canon = root.canonicalize().map_err(|e| e.to_string())?;
    let target_canon = joined.canonicalize().map_err(|e| e.to_string())?;
    if !target_canon.starts_with(&root_canon) {
        return Err("Path outside workspace".to_string());
    }
    Ok((target_canon, normalized))
}

pub fn read_dir_one_level(root: &Path, rel: &str) -> Result<Vec<TreeNode>, String> {
    let (target, normalized) = resolve_inside_root(root, rel)?;
    let depth = if normalized.is_empty() { 0 } else { normalized.split('/').count() };
    let matchers = build_gitignore_chain(root, &target);

    let mut builder = WalkBuilder::new(&target);
    builder
        .max_depth(Some(1))
        .hidden(false)
        .follow_links(false)
        .git_ignore(false)
        .git_global(false)
        .git_exclude(false)
        .parents(false)
        .filter_entry(|entry| {
            let name = entry.file_name().to_string_lossy();
            entry.depth() == 0 || !is_ignored_name(&name)
        });

    let mut nodes = Vec::new();
    for result in builder.build() {
        let entry = match result {
            Ok(e) => e,
            Err(_) => continue,
        };
        if entry.depth() == 0 {
            continue;
        }
        let ft = match entry.file_type() {
            Some(t) => t,
            None => continue,
        };
        if ft.is_symlink() {
            continue;
        }
        let name = entry.file_name().to_string_lossy().to_string();
        if is_ignored_name(&name) {
            continue;
        }
        let rel_path = if normalized.is_empty() {
            name.clone()
        } else {
            format!("{normalized}/{name}")
        };
        let ignored = if !matchers.is_empty() && is_path_gitignored(&matchers, entry.path(), ft.is_dir()) {
            Some(true)
        } else {
            None
        };
        if ft.is_dir() {
            nodes.push(TreeNode {
                name,
                rel_path,
                kind: "dir".to_string(),
                depth,
                children: Some(Vec::new()),
                loaded: Some(false),
                ignored,
            });
        } else if ft.is_file() {
            nodes.push(TreeNode {
                name,
                rel_path,
                kind: "file".to_string(),
                depth,
                children: None,
                loaded: None,
                ignored,
            });
        }
    }

    nodes.sort_by(|a, b| match (a.kind.as_str(), b.kind.as_str()) {
        ("dir", "file") => Ordering::Less,
        ("file", "dir") => Ordering::Greater,
        _ => a.name.to_lowercase().cmp(&b.name.to_lowercase()).then_with(|| a.name.cmp(&b.name)),
    });

    Ok(nodes)
}

pub fn read_dirs(root: &Path, dirs: &[String]) -> Result<HashMap<String, Vec<TreeNode>>, String> {
    let mut seen = HashSet::new();
    let mut ordered = Vec::new();
    for raw in dirs {
        let norm = raw.replace('\\', "/").trim_matches('/').to_string();
        if norm.is_empty() || !seen.insert(norm.clone()) {
            continue;
        }
        ordered.push(norm);
    }
    ordered.sort_by_key(|p| p.matches('/').count());
    let mut out = HashMap::new();
    for rel in ordered {
        if let Ok(nodes) = read_dir_one_level(root, &rel) {
            out.insert(rel, nodes);
        }
    }
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    #[test]
    fn read_dir_filters_ignored_and_rejects_traversal() {
        let dir = std::env::temp_dir().join(format!("ale-core-tree-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(dir.join("node_modules/pkg")).unwrap();
        fs::create_dir_all(dir.join("src/sub")).unwrap();
        fs::write(dir.join("src/a.ts"), "").unwrap();
        fs::write(dir.join("README.md"), "").unwrap();
        fs::write(dir.join(".gitignore"), ".env.local\n*.log\n").unwrap();
        fs::write(dir.join(".env.local"), "SECRET=1\n").unwrap();
        fs::write(dir.join("src/debug.log"), "trace\n").unwrap();

        let top = read_dir_one_level(&dir, "").unwrap();
        let names: Vec<_> = top.iter().map(|n| n.name.as_str()).collect();
        assert!(names.contains(&".env.local"));
        assert!(names.contains(&"src"));
        assert!(names.contains(&"README.md"));
        assert!(!names.contains(&"node_modules"));

        let env_node = top.iter().find(|n| n.name == ".env.local").unwrap();
        assert_eq!(env_node.ignored, Some(true));
        let readme_node = top.iter().find(|n| n.name == "README.md").unwrap();
        assert_eq!(readme_node.ignored, None);

        assert!(read_dir_one_level(&dir, "../").is_err());

        let batch = read_dirs(&dir, &["src".into(), "src\\sub".into(), "../bad".into()]).unwrap();
        let src_nodes = batch.get("src").unwrap();
        let log_node = src_nodes.iter().find(|n| n.name == "debug.log").unwrap();
        assert_eq!(log_node.ignored, Some(true));
        assert!(batch.contains_key("src/sub"));
        assert!(!batch.contains_key("../bad"));

        let _ = fs::remove_dir_all(&dir);
    }
}
