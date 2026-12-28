use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::{Duration, Instant};

const CANON_TTL: Duration = Duration::from_secs(30);
const CANON_MAX: usize = 512;

static CANON_CACHE: Mutex<Option<HashMap<String, (String, Instant)>>> = Mutex::new(None);

pub fn clear_canonical_cache() {
    if let Ok(mut guard) = CANON_CACHE.lock() {
        *guard = None;
    }
}

pub fn normalize_windows_path(input: &str) -> String {
    let mut s = input.trim().replace('\\', "/");
    if let Some(rest) = s.strip_prefix("//?/UNC/") {
        s = format!("//{rest}");
    } else if let Some(rest) = s.strip_prefix("//?/") {
        s = rest.to_string();
    }
    while s.len() > 1 && s.ends_with('/') {
        if s.len() == 3 && s.as_bytes()[1] == b':' {
            break;
        }
        s.pop();
    }
    s
}

fn resolve_canonical(norm: &str) -> String {
    let mut cur = PathBuf::from(norm);
    let mut tail: Vec<String> = Vec::new();

    loop {
        if let Ok(real) = std::fs::canonicalize(&cur) {
            let mut out = normalize_windows_path(&real.to_string_lossy());
            for seg in tail.iter().rev() {
                if !out.ends_with('/') {
                    out.push('/');
                }
                out.push_str(seg);
            }
            return out;
        }
        let Some(name) = cur.file_name().map(|n| n.to_string_lossy().into_owned()) else {
            break;
        };
        let Some(parent) = cur.parent().map(Path::to_path_buf) else {
            break;
        };
        if parent == cur {
            break;
        }
        tail.push(name);
        cur = parent;
    }
    norm.to_string()
}

fn normalize_lexical(norm: &str) -> String {
    let (prefix, rest) = if norm.len() >= 2 && norm.as_bytes()[0].is_ascii_alphabetic() && norm.as_bytes()[1] == b':' {
        let (drv, r) = norm.split_at(2);
        if r.starts_with('/') {
            (format!("{drv}/"), &r[1..])
        } else {
            (drv.to_string(), r)
        }
    } else if let Some(r) = norm.strip_prefix('/') {
        ("/".to_string(), r)
    } else {
        (String::new(), norm)
    };

    let mut stack: Vec<&str> = Vec::new();
    for seg in rest.split('/') {
        match seg {
            "" | "." => {}
            ".." => {
                if let Some(last) = stack.last() {
                    if *last != ".." {
                        stack.pop();
                        continue;
                    }
                }
                if prefix.is_empty() {
                    stack.push("..");
                }
            }
            other => stack.push(other),
        }
    }
    let joined = stack.join("/");
    if prefix.is_empty() {
        joined
    } else if joined.is_empty() {
        prefix
    } else {
        format!("{prefix}{joined}")
    }
}

pub fn canonicalize_path(input: &str) -> String {
    let norm = normalize_lexical(&normalize_windows_path(input));
    if !cfg!(windows) {
        return norm;
    }
    let key = norm.to_lowercase();
    let now = Instant::now();
    if let Ok(mut guard) = CANON_CACHE.lock() {
        let map = guard.get_or_insert_with(HashMap::new);
        if let Some((val, at)) = map.get(&key) {
            if now.duration_since(*at) < CANON_TTL {
                return val.clone();
            }
        }
        let resolved = resolve_canonical(&norm);
        if map.len() >= CANON_MAX {
            if let Some(first_key) = map.keys().next().cloned() {
                map.remove(&first_key);
            }
        }
        map.insert(key, (resolved.clone(), now));
        return resolved;
    }
    resolve_canonical(&norm)
}

pub fn is_inside_workspace(target: &str, workspace_root: &str) -> bool {
    if target.is_empty() || workspace_root.is_empty() {
        return false;
    }
    let norm_target = canonicalize_path(target);
    let norm_root = canonicalize_path(workspace_root);
    let (t, r) = if cfg!(windows) {
        (norm_target.to_lowercase(), norm_root.to_lowercase())
    } else {
        (norm_target, norm_root)
    };
    t == r || t.starts_with(&format!("{r}/"))
}

pub fn to_workspace_relative(target: &str, workspace_root: &str) -> Option<String> {
    if !is_inside_workspace(target, workspace_root) {
        return None;
    }
    let norm_target = canonicalize_path(target);
    let norm_root = canonicalize_path(workspace_root);
    if norm_target.len() <= norm_root.len() {
        return Some(String::new());
    }
    let rel = match norm_target.get(norm_root.len()..) {
        Some(tail) => tail.trim_start_matches('/').to_string(),
        None => {
            // Case-folding changed byte lengths; fall back to char-count based slicing.
            let skip = norm_root.chars().count();
            norm_target
                .chars()
                .skip(skip)
                .collect::<String>()
                .trim_start_matches('/')
                .to_string()
        }
    };
    Some(rel)
}

pub fn is_shared_system_path(raw: &str) -> bool {
    let norm = normalize_windows_path(raw).to_lowercase();
    norm.contains("/.gemini/")
        || norm.contains("/.claude/")
        || norm.contains("/.codex/")
        || norm.contains("/.orca/")
        || norm == "/tmp"
        || norm.starts_with("/tmp/")
        || norm.contains("/appdata/local/temp")
}

pub fn is_secret_file(rel_path: &str) -> bool {
    let lower = rel_path.replace('\\', "/").to_lowercase();
    let base = lower.rsplit('/').next().unwrap_or(&lower);
    base == ".env"
        || base.starts_with(".env.")
        || base.ends_with(".pem")
        || base.ends_with(".key")
        || base.ends_with(".p12")
        || base.ends_with(".pfx")
        || base == "credentials.json"
        || base == "secrets.json"
}

fn glob_match_bytes(pat: &[u8], txt: &[u8]) -> bool {
    let (mut pi, mut ti) = (0usize, 0usize);
    let (mut star_p, mut star_t) = (None, 0usize);
    while ti < txt.len() {
        if pi < pat.len() && (pat[pi] == b'?' || pat[pi] == txt[ti]) {
            pi += 1;
            ti += 1;
        } else if pi < pat.len() && pat[pi] == b'*' {
            star_p = Some(pi);
            star_t = ti;
            pi += 1;
        } else if let Some(sp) = star_p {
            pi = sp + 1;
            star_t += 1;
            ti = star_t;
        } else {
            return false;
        }
    }
    while pi < pat.len() && pat[pi] == b'*' {
        pi += 1;
    }
    pi == pat.len()
}

pub fn is_guarded_path(rel_path: &str, patterns: &[String]) -> bool {
    let norm = rel_path.replace('\\', "/").to_lowercase();
    let base = norm.rsplit('/').next().unwrap_or(&norm);
    for raw in patterns {
        let pat = raw.trim().replace('\\', "/").to_lowercase();
        if pat.is_empty() {
            continue;
        }
        if !pat.contains('/') {
            if glob_match_bytes(pat.as_bytes(), base.as_bytes()) {
                return true;
            }
        } else if glob_match_bytes(pat.as_bytes(), norm.as_bytes()) {
            return true;
        }
    }
    false
}

pub fn is_ignored_user_path(rel_path: &str, patterns: &[String]) -> bool {
    let norm = rel_path
        .replace('\\', "/")
        .trim_matches('/')
        .to_lowercase();
    if norm.is_empty() {
        return false;
    }
    for raw in patterns {
        let pat = raw
            .trim()
            .replace('\\', "/")
            .trim_matches('/')
            .to_lowercase();
        if pat.is_empty() {
            continue;
        }
        if !pat.contains('/') {
            if norm
                .split('/')
                .any(|seg| glob_match_bytes(pat.as_bytes(), seg.as_bytes()))
            {
                return true;
            }
        } else if norm == pat
            || norm.starts_with(&format!("{pat}/"))
            || glob_match_bytes(pat.as_bytes(), norm.as_bytes())
        {
            return true;
        }
    }
    false
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn inside_workspace_blocks_sibling_prefix() {
        assert!(is_inside_workspace("C:/repo/src/a.ts", "C:/repo"));
        assert!(!is_inside_workspace("C:/repo-other/src/a.ts", "C:/repo"));
        assert_eq!(
            to_workspace_relative("C:\\repo\\src\\a.ts", "C:/repo"),
            Some("src/a.ts".to_string())
        );
        assert!(!is_inside_workspace("C:/repo/../outside/secret.txt", "C:/repo"));
        assert!(!is_inside_workspace("/ws/../outside/secret.txt", "/ws"));
    }

    #[test]
    fn guarded_glob_matches_expected_patterns() {
        let pats = vec![
            ".env*".to_string(),
            "migrations/**".to_string(),
            "*.key".to_string(),
        ];
        assert!(is_guarded_path(".env.local", &pats));
        assert!(is_guarded_path("db/migrations/001.sql", &["**/migrations/**".to_string()]));
        assert!(is_guarded_path("migrations/001.sql", &pats));
        assert!(is_guarded_path("certs/dev.key", &pats));
        assert!(!is_guarded_path("src/main.rs", &pats));
    }
}
