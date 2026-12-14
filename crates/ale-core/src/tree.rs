use std::cmp::Ordering;
use std::collections::{HashMap, HashSet};
use std::path::{Component, Path, PathBuf};
use ignore::WalkBuilder;
use serde::Serialize;

pub const IGNORED_DIR_NAMES: &[&str] = &[
    ".git", "node_modules", "dist", ".next", ".orca", ".venv", "venv",
    "__pycache__", ".pytest_cache", "build", "out", "target", "bin", "obj",
    "vendor", "Pods", ".gradle", ".dart_tool", ".nuxt", ".svelte-kit",
    ".angular", ".cache", "coverage", "Library", "Temp", "Intermediate",
    "DerivedData", ".terraform", ".idea", ".vs", ".turbo", ".parcel-cache",
    ".yarn",
];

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

    let mut builder = WalkBuilder::new(&target);
    builder
        .max_depth(Some(1))
        .hidden(false)
        .follow_links(false)
        .git_ignore(true)
        .git_global(false)
        .git_exclude(true)
        .parents(true)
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
        if ft.is_dir() {
            nodes.push(TreeNode {
                name,
                rel_path,
                kind: "dir".to_string(),
                depth,
                children: Some(Vec::new()),
                loaded: Some(false),
            });
        } else if ft.is_file() {
            nodes.push(TreeNode {
                name,
                rel_path,
                kind: "file".to_string(),
                depth,
                children: None,
                loaded: None,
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

        let top = read_dir_one_level(&dir, "").unwrap();
        let names: Vec<_> = top.iter().map(|n| n.name.as_str()).collect();
        assert_eq!(names, vec!["src", "README.md"]);
        assert!(read_dir_one_level(&dir, "../").is_err());

        let batch = read_dirs(&dir, &["src".into(), "src\\sub".into(), "../bad".into()]).unwrap();
        assert_eq!(batch.get("src").map(|v| v.len()), Some(2));
        assert!(batch.contains_key("src/sub"));
        assert!(!batch.contains_key("../bad"));

        let _ = fs::remove_dir_all(&dir);
    }
}
