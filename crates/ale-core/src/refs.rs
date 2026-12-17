use std::collections::{BTreeSet, HashMap, HashSet};
use std::fs;
use std::path::{Component, Path, PathBuf};
use std::sync::{Mutex, OnceLock};
use std::time::UNIX_EPOCH;
use ignore::WalkBuilder;
use serde::Serialize;

const MAX_INDEXED_FILES: usize = 5000;
const MAX_FILE_BYTES: u64 = 512 * 1024;
const MAX_REF_DEPTH: usize = 8;
const MAX_TREE_NODES: usize = 120;
const INDEX_SEARCH_TTL_MS: u64 = 5_000;

#[derive(Debug, Serialize, Clone, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct RefFileSearchResult {
    pub query: String,
    pub matches: Vec<String>,
    pub total_matches: usize,
    pub indexed_files: usize,
    pub truncated: bool,
}

#[derive(Debug, Serialize, Clone, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct RefTreeNode {
    pub rel_path: String,
    pub depth: usize,
    pub cycle: bool,
    pub children: Vec<RefTreeNode>,
}

#[derive(Debug, Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct FileRefsResult {
    pub focus: String,
    pub imports: Vec<String>,
    pub used_by: Vec<String>,
    pub import_tree: Vec<RefTreeNode>,
    pub used_by_tree: Vec<RefTreeNode>,
    pub max_depth_reached: bool,
    pub indexed_files: usize,
    pub truncated: bool,
}

#[derive(Debug, Clone)]
struct CachedFileEntry {
    mtime_ms: u64,
    size: u64,
    targets: Vec<String>,
}

#[derive(Debug, Default, Clone)]
struct TsConfigAliases {
    base_url: Option<String>,
    /// Each rule: (pattern_prefix, pattern_suffix, replacement_targets)
    paths: Vec<(String, String, Vec<String>)>,
}

#[derive(Debug, Default)]
struct WorkspaceRefCache {
    files: HashSet<String>,
    entries: HashMap<String, CachedFileEntry>,
    reverse: HashMap<String, BTreeSet<String>>,
    tsconfig_mtime_ms: u64,
    tsconfig_aliases: TsConfigAliases,
    last_indexed_ms: u64,
    indexed_once: bool,
    truncated: bool,
}

fn now_millis() -> u64 {
    std::time::SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}

fn ref_caches() -> &'static Mutex<HashMap<String, WorkspaceRefCache>> {
    static CACHES: OnceLock<Mutex<HashMap<String, WorkspaceRefCache>>> = OnceLock::new();
    CACHES.get_or_init(|| Mutex::new(HashMap::new()))
}

fn is_supported_ext(ext: &str) -> bool {
    matches!(
        ext,
        "ts" | "tsx"
            | "js"
            | "jsx"
            | "mjs"
            | "cjs"
            | "mts"
            | "cts"
            | "rs"
            | "py"
            | "css"
            | "scss"
            | "less"
    )
}

fn mtime_millis(meta: &fs::Metadata) -> u64 {
    meta.modified()
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

fn normalize_rel_path(rel: &str) -> String {
    let clean = rel.replace('\\', "/");
    let mut parts: Vec<&str> = Vec::new();
    for seg in clean.split('/') {
        match seg {
            "" | "." => {}
            ".." => {
                parts.pop();
            }
            s => parts.push(s),
        }
    }
    parts.join("/")
}

fn join_rel(base_dir: &str, rel_spec: &str) -> Option<String> {
    let mut parts: Vec<String> = if base_dir.is_empty() {
        Vec::new()
    } else {
        base_dir.split('/').map(|s| s.to_string()).collect()
    };
    for seg in rel_spec.replace('\\', "/").split('/') {
        match seg {
            "" | "." => {}
            ".." => {
                parts.pop()?;
            }
            s => parts.push(s.to_string()),
        }
    }
    Some(parts.join("/"))
}

fn parent_rel_dir(rel_path: &str) -> &str {
    match rel_path.rfind('/') {
        Some(idx) => &rel_path[..idx],
        None => "",
    }
}

/// Strip JSONC line (`//`) and block (`/* */`) comments outside string literals.
fn strip_json_comments(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    let chars: Vec<char> = input.chars().collect();
    let len = chars.len();
    let mut i = 0;
    let mut in_str = false;
    let mut escaped = false;

    while i < len {
        let c = chars[i];
        if in_str {
            out.push(c);
            if escaped {
                escaped = false;
            } else if c == '\\' {
                escaped = true;
            } else if c == '"' {
                in_str = false;
            }
            i += 1;
            continue;
        }
        if c == '"' {
            in_str = true;
            out.push(c);
            i += 1;
            continue;
        }
        if c == '/' && i + 1 < len && chars[i + 1] == '/' {
            i += 2;
            while i < len && chars[i] != '\n' {
                i += 1;
            }
            continue;
        }
        if c == '/' && i + 1 < len && chars[i + 1] == '*' {
            i += 2;
            while i + 1 < len && !(chars[i] == '*' && chars[i + 1] == '/') {
                i += 1;
            }
            i = (i + 2).min(len);
            continue;
        }
        out.push(c);
        i += 1;
    }
    out
}

fn parse_tsconfig_aliases(root: &Path) -> (u64, TsConfigAliases) {
    let path = root.join("tsconfig.json");
    let Ok(meta) = fs::metadata(&path) else {
        return (0, TsConfigAliases::default());
    };
    let mtime = mtime_millis(&meta).max(1);
    let Ok(raw) = fs::read_to_string(&path) else {
        return (mtime, TsConfigAliases::default());
    };
    let cleaned = strip_json_comments(&raw);
    let Ok(val) = serde_json::from_str::<serde_json::Value>(&cleaned) else {
        return (mtime, TsConfigAliases::default());
    };

    let mut aliases = TsConfigAliases::default();
    if let Some(opts) = val.get("compilerOptions").and_then(|v| v.as_object()) {
        if let Some(base) = opts.get("baseUrl").and_then(|v| v.as_str()) {
            let norm = normalize_rel_path(base);
            aliases.base_url = Some(norm);
        }
        if let Some(paths_obj) = opts.get("paths").and_then(|v| v.as_object()) {
            for (pattern, target_val) in paths_obj {
                let Some(arr) = target_val.as_array() else {
                    continue;
                };
                let targets: Vec<String> = arr
                    .iter()
                    .filter_map(|v| v.as_str().map(|s| s.to_string()))
                    .collect();
                if targets.is_empty() {
                    continue;
                }
                if let Some(star_idx) = pattern.find('*') {
                    let prefix = pattern[..star_idx].to_string();
                    let suffix = pattern[star_idx + 1..].to_string();
                    aliases.paths.push((prefix, suffix, targets));
                } else {
                    aliases.paths.push((pattern.clone(), String::new(), targets));
                }
            }
        }
    }
    (mtime, aliases)
}

fn is_ident_char(b: u8) -> bool {
    b.is_ascii_alphanumeric() || b == b'_' || b == b'$'
}

fn read_quoted_at(bytes: &[u8], start: usize) -> Option<(String, usize)> {
    if start >= bytes.len() {
        return None;
    }
    let quote = bytes[start];
    if quote != b'\'' && quote != b'"' {
        return None;
    }
    let mut i = start + 1;
    let mut buf = Vec::new();
    while i < bytes.len() {
        let b = bytes[i];
        if b == b'\\' && i + 1 < bytes.len() {
            buf.push(bytes[i + 1]);
            i += 2;
            continue;
        }
        if b == quote {
            return String::from_utf8(buf).ok().map(|s| (s, i + 1));
        }
        if b == b'\n' || b == b'\r' {
            return None;
        }
        buf.push(b);
        i += 1;
    }
    None
}

fn skip_ws(bytes: &[u8], mut i: usize) -> usize {
    while i < bytes.len() && bytes[i].is_ascii_whitespace() {
        i += 1;
    }
    i
}

fn is_regex_prefix(bytes: &[u8], slash_idx: usize) -> bool {
    let mut k = slash_idx;
    while k > 0 && matches!(bytes[k - 1], b' ' | b'\t') {
        k -= 1;
    }
    if k == 0 {
        return true;
    }
    let prev = bytes[k - 1];
    if matches!(
        prev,
        b'=' | b'(' | b',' | b':' | b'[' | b'!' | b'&' | b'|' | b'?' | b'{' | b'}' | b';' | b'\n' | b'\r'
    ) {
        return true;
    }
    for kw in [b"return".as_slice(), b"case", b"typeof", b"yield", b"throw"] {
        if k >= kw.len()
            && &bytes[k - kw.len()..k] == kw
            && (k == kw.len() || !is_ident_char(bytes[k - kw.len() - 1]))
        {
            return true;
        }
    }
    false
}

fn try_skip_js_regex(bytes: &[u8], slash_idx: usize) -> Option<usize> {
    if !is_regex_prefix(bytes, slash_idx) {
        return None;
    }
    let len = bytes.len();
    if slash_idx + 1 < len && bytes[slash_idx + 1] == b'>' {
        return None;
    }
    let mut j = slash_idx + 1;
    let mut in_class = false;
    while j < len {
        let b = bytes[j];
        if b == b'\n' || b == b'\r' {
            return None;
        }
        if b == b'\\' {
            j += 2;
            continue;
        }
        if b == b'[' {
            in_class = true;
        } else if b == b']' && in_class {
            in_class = false;
        } else if b == b'/' && !in_class {
            j += 1;
            while j < len && bytes[j].is_ascii_alphabetic() {
                j += 1;
            }
            return Some(j);
        }
        j += 1;
    }
    None
}

fn extract_js_specifiers(content: &str) -> Vec<String> {
    let mut out = Vec::new();
    let bytes = content.as_bytes();
    let len = bytes.len();
    let mut i = 0;

    while i < len {
        // Skip comments
        if bytes[i] == b'/' && i + 1 < len && bytes[i + 1] == b'/' {
            i += 2;
            while i < len && bytes[i] != b'\n' {
                i += 1;
            }
            continue;
        }
        if bytes[i] == b'/' && i + 1 < len && bytes[i + 1] == b'*' {
            i += 2;
            while i + 1 < len && !(bytes[i] == b'*' && bytes[i + 1] == b'/') {
                i += 1;
            }
            i = (i + 2).min(len);
            continue;
        }
        if bytes[i] == b'/' {
            if let Some(next) = try_skip_js_regex(bytes, i) {
                i = next;
                continue;
            }
        }
        // Skip string/template literals so keywords inside strings are ignored
        if bytes[i] == b'\'' || bytes[i] == b'"' || bytes[i] == b'`' {
            let q = bytes[i];
            i += 1;
            while i < len {
                if bytes[i] == b'\\' {
                    i += 2;
                    continue;
                }
                if bytes[i] == q {
                    i += 1;
                    break;
                }
                i += 1;
            }
            continue;
        }

        let prev_ident = i > 0 && is_ident_char(bytes[i - 1]);
        let prev_dot = i > 0 && bytes[i - 1] == b'.';
        if !prev_ident && !prev_dot {
            if bytes[i..].starts_with(b"from")
                && (i + 4 == len || !is_ident_char(bytes[i + 4]))
            {
                let qpos = skip_ws(bytes, i + 4);
                if let Some((spec, next)) = read_quoted_at(bytes, qpos) {
                    out.push(spec);
                    i = next;
                    continue;
                }
            } else if bytes[i..].starts_with(b"import")
                && (i + 6 == len || !is_ident_char(bytes[i + 6]))
            {
                let ws = skip_ws(bytes, i + 6);
                if ws < len && (bytes[ws] == b'\'' || bytes[ws] == b'"') {
                    if let Some((spec, next)) = read_quoted_at(bytes, ws) {
                        out.push(spec);
                        i = next;
                        continue;
                    }
                } else if ws < len && bytes[ws] == b'(' {
                    let qpos = skip_ws(bytes, ws + 1);
                    if let Some((spec, next)) = read_quoted_at(bytes, qpos) {
                        out.push(spec);
                        i = next;
                        continue;
                    }
                }
            } else if bytes[i..].starts_with(b"require")
                && (i + 7 == len || !is_ident_char(bytes[i + 7]))
            {
                let ws = skip_ws(bytes, i + 7);
                if ws < len && bytes[ws] == b'(' {
                    let qpos = skip_ws(bytes, ws + 1);
                    if let Some((spec, next)) = read_quoted_at(bytes, qpos) {
                        out.push(spec);
                        i = next;
                        continue;
                    }
                }
            }
        }
        i += 1;
    }

    out
}

fn probe_js_candidate(cand: &str, files: &HashSet<String>) -> Option<String> {
    if files.contains(cand) {
        return Some(cand.to_string());
    }
    const JS_EXTS: &[&str] = &["ts", "tsx", "js", "jsx", "mts", "cts", "mjs", "cjs"];

    // Handle ESM TS imports written with .js/.mjs/.cjs extension (e.g. ./foo.js -> ./foo.ts)
    for (src_ext, mapped) in [
        (".js", &[".ts", ".tsx"][..]),
        (".jsx", &[".tsx", ".ts"][..]),
        (".mjs", &[".mts", ".ts"][..]),
        (".cjs", &[".cts", ".ts"][..]),
    ] {
        if let Some(stem) = cand.strip_suffix(src_ext) {
            for ext in mapped {
                let alt = format!("{stem}{ext}");
                if files.contains(&alt) {
                    return Some(alt);
                }
            }
        }
    }

    for ext in JS_EXTS {
        let with_ext = format!("{cand}.{ext}");
        if files.contains(&with_ext) {
            return Some(with_ext);
        }
    }
    for ext in JS_EXTS {
        let idx = format!("{cand}/index.{ext}");
        if files.contains(&idx) {
            return Some(idx);
        }
    }
    None
}

fn resolve_js_specifier(
    from_rel: &str,
    spec: &str,
    aliases: &TsConfigAliases,
    files: &HashSet<String>,
) -> Option<String> {
    let spec = spec.split(['?', '#']).next().unwrap_or(spec).trim();
    if spec.is_empty() {
        return None;
    }
    if spec.starts_with("./") || spec.starts_with("../") || spec == "." || spec == ".." {
        let base_dir = parent_rel_dir(from_rel);
        let joined = join_rel(base_dir, spec)?;
        return probe_js_candidate(&joined, files);
    }

    // Try tsconfig paths
    for (prefix, suffix, targets) in &aliases.paths {
        if spec.starts_with(prefix) && spec.ends_with(suffix) && spec.len() >= prefix.len() + suffix.len() {
            let captured = &spec[prefix.len()..spec.len() - suffix.len()];
            for target_pat in targets {
                let replaced = target_pat.replace('*', captured);
                let combined = match &aliases.base_url {
                    Some(base) if !base.is_empty() && !replaced.starts_with('/') => {
                        normalize_rel_path(&format!("{base}/{replaced}"))
                    }
                    _ => normalize_rel_path(&replaced),
                };
                if let Some(found) = probe_js_candidate(&combined, files) {
                    return Some(found);
                }
            }
        }
    }

    // Fallback to tsconfig baseUrl
    if let Some(base) = &aliases.base_url {
        let combined = if base.is_empty() {
            normalize_rel_path(spec)
        } else {
            normalize_rel_path(&format!("{base}/{spec}"))
        };
        if let Some(found) = probe_js_candidate(&combined, files) {
            return Some(found);
        }
    }

    None
}

fn find_rust_crate_src(from_rel: &str) -> String {
    let dir = parent_rel_dir(from_rel);
    if dir == "src" || dir.ends_with("/src") {
        return dir.to_string();
    }
    if let Some(idx) = dir.rfind("/src/") {
        return dir[..idx + 4].to_string();
    }
    if dir.starts_with("src/") {
        return "src".to_string();
    }
    String::new()
}

fn probe_rust_mod(base_dir: &str, segs: &[&str], files: &HashSet<String>) -> Option<String> {
    if segs.is_empty() {
        return None;
    }
    // Check progressive prefixes (longest module path first, e.g. a/b.rs before a.rs when b is an item)
    for len in (1..=segs.len()).rev() {
        let joined = segs[..len].join("/");
        let path_stem = if base_dir.is_empty() {
            joined
        } else {
            format!("{base_dir}/{joined}")
        };
        let file_rs = format!("{path_stem}.rs");
        if files.contains(&file_rs) {
            return Some(file_rs);
        }
        let mod_rs = format!("{path_stem}/mod.rs");
        if files.contains(&mod_rs) {
            return Some(mod_rs);
        }
    }
    None
}

fn extract_rust_targets(from_rel: &str, content: &str, files: &HashSet<String>) -> Vec<String> {
    let mut out = Vec::new();
    let cur_dir = parent_rel_dir(from_rel);
    let crate_src = find_rust_crate_src(from_rel);
    let parent_dir = parent_rel_dir(cur_dir);
    let is_root_mod = from_rel.ends_with("/mod.rs")
        || from_rel.ends_with("/lib.rs")
        || from_rel.ends_with("/main.rs")
        || !from_rel.contains('/');

    for raw_line in content.lines() {
        let line = raw_line.split("//").next().unwrap_or("").trim();
        if line.is_empty() {
            continue;
        }
        // `mod foo;` or `pub mod foo;`
        let mod_line = line
            .strip_prefix("pub(crate) ")
            .or_else(|| line.strip_prefix("pub(super) "))
            .or_else(|| line.strip_prefix("pub "))
            .unwrap_or(line)
            .trim_start();
        if let Some(rest) = mod_line.strip_prefix("mod ") {
            if let Some(ident) = rest.strip_suffix(';') {
                let ident = ident.trim();
                if !ident.is_empty() && ident.chars().all(|c| c.is_ascii_alphanumeric() || c == '_') {
                    let mod_base = if is_root_mod {
                        cur_dir.to_string()
                    } else {
                        from_rel.strip_suffix(".rs").unwrap_or(cur_dir).to_string()
                    };
                    if let Some(found) = probe_rust_mod(&mod_base, &[ident], files)
                        .or_else(|| probe_rust_mod(cur_dir, &[ident], files))
                    {
                        out.push(found);
                    }
                }
            }
            continue;
        }

        // `use crate::...` or `use super::...`
        let use_rest = mod_line.strip_prefix("use ");
        if let Some(path_expr) = use_rest {
            let path_expr = path_expr.trim_end_matches(';').trim();
            let mut probe_expr = |expr: &str| {
                let clean = expr.split(" as ").next().unwrap_or(expr).trim().trim_end_matches("::");
                if let Some(sub) = clean.strip_prefix("crate::") {
                    let segs: Vec<&str> = sub
                        .split("::")
                        .map(|s| s.trim())
                        .filter(|s| !s.is_empty() && *s != "*" && *s != "self")
                        .collect();
                    if let Some(found) = probe_rust_mod(&crate_src, &segs, files) {
                        out.push(found);
                    }
                } else if let Some(sub) = clean.strip_prefix("super::") {
                    let segs: Vec<&str> = sub
                        .split("::")
                        .map(|s| s.trim())
                        .filter(|s| !s.is_empty() && *s != "*" && *s != "self")
                        .collect();
                    let (primary, secondary) = if is_root_mod {
                        (parent_dir, cur_dir)
                    } else {
                        (cur_dir, parent_dir)
                    };
                    if let Some(found) = probe_rust_mod(primary, &segs, files)
                        .or_else(|| probe_rust_mod(secondary, &segs, files))
                    {
                        out.push(found);
                    }
                }
            };

            if let Some((head, rest)) = path_expr.split_once('{') {
                let head = head.trim();
                let body = rest.split('}').next().unwrap_or(rest);
                for item in body.split(',') {
                    let item = item.trim();
                    if item.is_empty() {
                        continue;
                    }
                    let combined = format!("{head}{item}");
                    probe_expr(&combined);
                }
            } else {
                probe_expr(path_expr);
            }
        }
    }
    out
}

fn probe_python_module(base_dir: &str, mod_parts: &[&str], files: &HashSet<String>) -> Option<String> {
    if mod_parts.is_empty() {
        return None;
    }
    for len in (1..=mod_parts.len()).rev() {
        let joined = mod_parts[..len].join("/");
        let stem = if base_dir.is_empty() {
            joined
        } else {
            format!("{base_dir}/{joined}")
        };
        let py_file = format!("{stem}.py");
        if files.contains(&py_file) {
            return Some(py_file);
        }
        let init_py = format!("{stem}/__init__.py");
        if files.contains(&init_py) {
            return Some(init_py);
        }
    }
    None
}

fn extract_python_targets(from_rel: &str, content: &str, files: &HashSet<String>) -> Vec<String> {
    let mut out = Vec::new();
    let cur_dir = parent_rel_dir(from_rel);

    for raw_line in content.lines() {
        let line = raw_line.split('#').next().unwrap_or("").trim();
        if line.is_empty() {
            continue;
        }
        if let Some(rest) = line.strip_prefix("from ") {
            let Some((module_part, imported_part)) = rest.split_once(" import ") else {
                continue;
            };
            let module_spec = module_part.trim();
            let dots = module_spec.chars().take_while(|&c| c == '.').count();
            if dots > 0 {
                let mut base = cur_dir.to_string();
                let mut valid = true;
                for _ in 1..dots {
                    if base.is_empty() {
                        valid = false;
                        break;
                    }
                    base = parent_rel_dir(&base).to_string();
                }
                if !valid {
                    continue;
                }
                let after_dots = &module_spec[dots..];
                if after_dots.is_empty() {
                    // `from . import foo, bar`
                    for item in imported_part.split(',') {
                        let name = item.split(" as ").next().unwrap_or("").trim();
                        if !name.is_empty() && name != "*" {
                            if let Some(found) = probe_python_module(&base, &[name], files) {
                                out.push(found);
                            }
                        }
                    }
                } else {
                    let parts: Vec<&str> = after_dots.split('.').filter(|s| !s.is_empty()).collect();
                    if let Some(found) = probe_python_module(&base, &parts, files) {
                        out.push(found);
                    }
                }
            } else {
                let parts: Vec<&str> = module_spec.split('.').filter(|s| !s.is_empty()).collect();
                if let Some(found) = probe_python_module("", &parts, files)
                    .or_else(|| probe_python_module("src", &parts, files))
                {
                    out.push(found);
                }
            }
        } else if let Some(rest) = line.strip_prefix("import ") {
            for item in rest.split(',') {
                let mod_spec = item.split(" as ").next().unwrap_or("").trim();
                let parts: Vec<&str> = mod_spec.split('.').filter(|s| !s.is_empty()).collect();
                if let Some(found) = probe_python_module("", &parts, files)
                    .or_else(|| probe_python_module("src", &parts, files))
                {
                    out.push(found);
                }
            }
        }
    }
    out
}

fn extract_css_targets(from_rel: &str, content: &str, files: &HashSet<String>) -> Vec<String> {
    let mut out = Vec::new();
    let cur_dir = parent_rel_dir(from_rel);
    for raw_line in content.lines() {
        let line = raw_line.trim();
        let rest = line
            .strip_prefix("@import ")
            .or_else(|| line.strip_prefix("@use "))
            .or_else(|| line.strip_prefix("@forward "));
        let Some(mut rest) = rest else {
            continue;
        };
        rest = rest.trim_start();
        if let Some(inner) = rest.strip_prefix("url(") {
            rest = inner.trim_start();
        }
        let Some((spec, _)) = read_quoted_at(rest.as_bytes(), 0) else {
            continue;
        };
        let clean = spec.trim().trim_start_matches('~');
        if clean.starts_with("http://") || clean.starts_with("https://") || clean.starts_with("data:") {
            continue;
        }
        let Some(joined) = join_rel(cur_dir, clean) else {
            continue;
        };
        if files.contains(&joined) {
            out.push(joined);
            continue;
        }
        for ext in [".css", ".scss", ".less"] {
            let cand = format!("{joined}{ext}");
            if files.contains(&cand) {
                out.push(cand);
                break;
            }
        }
        // Check SCSS partial `_name.scss`
        let dir = parent_rel_dir(&joined);
        let name = joined.rsplit('/').next().unwrap_or(&joined);
        for ext in ["", ".scss", ".css"] {
            let partial = if dir.is_empty() {
                format!("_{name}{ext}")
            } else {
                format!("{dir}/_{name}{ext}")
            };
            if files.contains(&partial) {
                out.push(partial);
                break;
            }
        }
    }
    out
}

fn resolve_file_targets(
    rel_path: &str,
    content: &str,
    aliases: &TsConfigAliases,
    files: &HashSet<String>,
) -> Vec<String> {
    let ext = Path::new(rel_path)
        .extension()
        .and_then(|e| e.to_str())
        .unwrap_or("")
        .to_ascii_lowercase();

    let raw_targets = match ext.as_str() {
        "ts" | "tsx" | "js" | "jsx" | "mjs" | "cjs" | "mts" | "cts" => extract_js_specifiers(content)
            .into_iter()
            .filter_map(|spec| resolve_js_specifier(rel_path, &spec, aliases, files))
            .collect(),
        "rs" => extract_rust_targets(rel_path, content, files),
        "py" => extract_python_targets(rel_path, content, files),
        "css" | "scss" | "less" => extract_css_targets(rel_path, content, files),
        _ => Vec::new(),
    };

    let mut deduped = BTreeSet::new();
    for target in raw_targets {
        if target != rel_path && files.contains(&target) {
            deduped.insert(target);
        }
    }
    deduped.into_iter().collect()
}

fn workspace_cache_key(root: &Path) -> String {
    root.canonicalize()
        .unwrap_or_else(|_| root.to_path_buf())
        .to_string_lossy()
        .into_owned()
}

fn build_ref_tree_recursive<F>(
    node: &str,
    depth: usize,
    adj: &F,
    ancestors: &mut HashSet<String>,
    expanded: &mut HashSet<String>,
    remaining: &mut usize,
    max_depth_reached: &mut bool,
) -> Vec<RefTreeNode>
where
    F: Fn(&str) -> Vec<String>,
{
    let neighbors = adj(node);
    if neighbors.is_empty() {
        return Vec::new();
    }
    if depth > MAX_REF_DEPTH {
        *max_depth_reached = true;
        return Vec::new();
    }

    let mut children = Vec::new();
    for next in neighbors {
        if *remaining == 0 {
            *max_depth_reached = true;
            break;
        }
        *remaining -= 1;

        if ancestors.contains(&next) {
            children.push(RefTreeNode {
                rel_path: next,
                depth,
                cycle: true,
                children: Vec::new(),
            });
            continue;
        }

        if expanded.contains(&next) {
            children.push(RefTreeNode {
                rel_path: next,
                depth,
                cycle: false,
                children: Vec::new(),
            });
            continue;
        }

        expanded.insert(next.clone());
        ancestors.insert(next.clone());
        let sub_children = build_ref_tree_recursive(
            &next,
            depth + 1,
            adj,
            ancestors,
            expanded,
            remaining,
            max_depth_reached,
        );
        ancestors.remove(&next);

        children.push(RefTreeNode {
            rel_path: next,
            depth,
            cycle: false,
            children: sub_children,
        });
    }
    children
}

fn build_ref_tree<F>(focus: &str, adj: F) -> (Vec<RefTreeNode>, bool)
where
    F: Fn(&str) -> Vec<String>,
{
    let mut ancestors = HashSet::new();
    ancestors.insert(focus.to_string());
    let mut expanded = HashSet::new();
    expanded.insert(focus.to_string());
    let mut remaining = MAX_TREE_NODES;
    let mut max_depth_reached = false;
    let tree = build_ref_tree_recursive(
        focus,
        1,
        &adj,
        &mut ancestors,
        &mut expanded,
        &mut remaining,
        &mut max_depth_reached,
    );
    (tree, max_depth_reached)
}

fn walk_workspace_source_files(
    root_canon: &Path,
    max_files: usize,
) -> (Vec<(PathBuf, String, u64, u64)>, HashSet<String>, bool) {
    let mut disk_files: Vec<(PathBuf, String, u64, u64)> = Vec::new();
    let mut files_set: HashSet<String> = HashSet::new();
    let mut truncated = false;

    let mut builder = WalkBuilder::new(root_canon);
    builder
        .hidden(false)
        .follow_links(false)
        .git_ignore(true)
        .git_global(false)
        .git_exclude(true)
        .parents(true)
        .filter_entry(|entry| {
            let name = entry.file_name().to_string_lossy();
            entry.depth() == 0 || !crate::tree::is_ignored_name(&name)
        });

    for result in builder.build() {
        let Ok(entry) = result else {
            continue;
        };
        if entry.depth() == 0 {
            continue;
        }
        let Some(ft) = entry.file_type() else {
            continue;
        };
        if ft.is_symlink() || !ft.is_file() {
            continue;
        }
        let path = entry.path();
        let ext = path
            .extension()
            .and_then(|e| e.to_str())
            .unwrap_or("")
            .to_ascii_lowercase();
        if !is_supported_ext(&ext) {
            continue;
        }
        let Ok(meta) = entry.metadata() else {
            continue;
        };
        if meta.len() > MAX_FILE_BYTES {
            continue;
        }
        let Ok(rel_os) = path.strip_prefix(root_canon) else {
            continue;
        };
        let mut norm_parts = Vec::new();
        for comp in rel_os.components() {
            if let Component::Normal(s) = comp {
                norm_parts.push(s.to_string_lossy().into_owned());
            }
        }
        if norm_parts.is_empty() {
            continue;
        }
        let rel = norm_parts.join("/");
        if crate::tree::is_ignored_rel_path(&rel) {
            continue;
        }
        if disk_files.len() >= max_files {
            truncated = true;
            break;
        }
        files_set.insert(rel.clone());
        disk_files.push((path.to_path_buf(), rel, mtime_millis(&meta), meta.len()));
    }

    (disk_files, files_set, truncated)
}

fn search_ref_files_with_max(
    root: &Path,
    query: &str,
    limit: usize,
    max_files: usize,
) -> Result<RefFileSearchResult, String> {
    let trimmed = query.trim();
    if trimmed.is_empty() {
        return Ok(RefFileSearchResult {
            query: String::new(),
            matches: Vec::new(),
            total_matches: 0,
            indexed_files: 0,
            truncated: false,
        });
    }

    let cap = if limit == 0 { 30 } else { limit.min(50) };
    let root_canon = root.canonicalize().map_err(|e| e.to_string())?;
    let cache_key = root_canon.to_string_lossy().into_owned();
    let now = now_millis();

    let needs_walk = {
        let caches = ref_caches().lock().map_err(|_| "Ref cache poisoned".to_string())?;
        caches.get(&cache_key).is_none_or(|c| {
            !c.indexed_once || now.saturating_sub(c.last_indexed_ms) > INDEX_SEARCH_TTL_MS
        })
    };

    if needs_walk {
        let (_, files_set, truncated) = walk_workspace_source_files(&root_canon, max_files);
        let mut caches = ref_caches().lock().map_err(|_| "Ref cache poisoned".to_string())?;
        let cache = caches.entry(cache_key.clone()).or_default();
        let file_set_changed = cache.files != files_set;
        cache.files = files_set;
        cache.truncated = truncated;
        cache.last_indexed_ms = now_millis();
        cache.indexed_once = true;
        if file_set_changed {
            cache.entries.clear();
            cache.reverse.clear();
        }
    }

    let q_norm = trimmed.replace('\\', "/").to_ascii_lowercase();
    let has_slash = q_norm.contains('/');
    let (matches, total_matches, indexed_files, truncated) = {
        let caches = ref_caches().lock().map_err(|_| "Ref cache poisoned".to_string())?;
        let cache = caches
            .get(&cache_key)
            .ok_or_else(|| "Missing ref cache".to_string())?;
        let mut ranked: Vec<(u8, String)> = Vec::new();
        for rel in &cache.files {
            let basename = rel.rsplit('/').next().unwrap_or(rel);
            let name_lower = basename.to_ascii_lowercase();
            let tier = if !has_slash && name_lower.starts_with(&q_norm) {
                0u8
            } else if !has_slash && name_lower.contains(&q_norm) {
                1u8
            } else if has_slash && rel.to_ascii_lowercase().contains(&q_norm) {
                2u8
            } else {
                continue;
            };
            ranked.push((tier, rel.clone()));
        }
        ranked.sort_by(|a, b| {
            a.0.cmp(&b.0)
                .then_with(|| a.1.to_ascii_lowercase().cmp(&b.1.to_ascii_lowercase()))
                .then_with(|| a.1.cmp(&b.1))
        });
        let total = ranked.len();
        let sliced: Vec<String> = ranked.into_iter().take(cap).map(|(_, rel)| rel).collect();
        (sliced, total, cache.files.len(), cache.truncated)
    };

    Ok(RefFileSearchResult {
        query: trimmed.to_string(),
        matches,
        total_matches,
        indexed_files,
        truncated,
    })
}

pub fn search_ref_files(root: &Path, query: &str, limit: usize) -> Result<RefFileSearchResult, String> {
    search_ref_files_with_max(root, query, limit, MAX_INDEXED_FILES)
}

pub fn get_file_refs(root: &Path, rel_path: &str) -> Result<FileRefsResult, String> {
    let focus = normalize_rel_path(rel_path);
    if focus.is_empty() {
        return Ok(FileRefsResult {
            focus,
            imports: Vec::new(),
            used_by: Vec::new(),
            import_tree: Vec::new(),
            used_by_tree: Vec::new(),
            max_depth_reached: false,
            indexed_files: 0,
            truncated: false,
        });
    }
    let root_canon = root.canonicalize().map_err(|e| e.to_string())?;
    let (disk_files, files_set, truncated) =
        walk_workspace_source_files(&root_canon, MAX_INDEXED_FILES);

    let (tsconfig_mtime, tsconfig_aliases) = parse_tsconfig_aliases(&root_canon);
    let cache_key = workspace_cache_key(root);

    let mut caches = ref_caches().lock().map_err(|_| "Ref cache poisoned".to_string())?;
    let cache = caches.entry(cache_key).or_default();

    let tsconfig_changed = cache.tsconfig_mtime_ms != tsconfig_mtime;
    if tsconfig_changed {
        cache.tsconfig_mtime_ms = tsconfig_mtime;
        cache.tsconfig_aliases = tsconfig_aliases;
        cache.entries.clear();
    }

    let file_set_changed = cache.files != files_set;
    cache.files = files_set.clone();
    cache.truncated = truncated;
    cache.last_indexed_ms = now_millis();
    cache.indexed_once = true;
    if file_set_changed {
        // Re-resolve existing files so additions, deletions, and shadowed paths (foo.ts -> foo/index.ts) stay exact.
        cache.entries.clear();
        cache.reverse.clear();
    } else {
        cache.entries.retain(|k, _| cache.files.contains(k));
    }

    let mut any_entry_updated = tsconfig_changed || file_set_changed;
    for (abs_path, rel, mtime_ms, size) in disk_files {
        let up_to_date = cache
            .entries
            .get(&rel)
            .is_some_and(|e| e.mtime_ms == mtime_ms && e.size == size);
        if up_to_date && !tsconfig_changed {
            continue;
        }
        let Ok(bytes) = fs::read(&abs_path) else {
            continue;
        };
        if bytes.iter().take(8192).any(|&b| b == 0) {
            cache.entries.insert(
                rel,
                CachedFileEntry {
                    mtime_ms,
                    size,
                    targets: Vec::new(),
                },
            );
            any_entry_updated = true;
            continue;
        }
        let content = String::from_utf8_lossy(&bytes);
        let targets = resolve_file_targets(&rel, content.as_ref(), &cache.tsconfig_aliases, &cache.files);
        cache.entries.insert(
            rel,
            CachedFileEntry {
                mtime_ms,
                size,
                targets,
            },
        );
        any_entry_updated = true;
    }

    if any_entry_updated || cache.reverse.is_empty() {
        cache.reverse.clear();
        for (src, entry) in &cache.entries {
            for target in &entry.targets {
                cache
                    .reverse
                    .entry(target.clone())
                    .or_default()
                    .insert(src.clone());
            }
        }
    }

    let imports = cache
        .entries
        .get(&focus)
        .map(|e| e.targets.clone())
        .unwrap_or_default();
    let used_by = cache
        .reverse
        .get(&focus)
        .map(|s| s.iter().cloned().collect())
        .unwrap_or_default();

    let (import_tree, imp_capped) = build_ref_tree(&focus, |node| {
        cache
            .entries
            .get(node)
            .map(|e| e.targets.clone())
            .unwrap_or_default()
    });
    let (used_by_tree, rev_capped) = build_ref_tree(&focus, |node| {
        cache
            .reverse
            .get(node)
            .map(|s| s.iter().cloned().collect())
            .unwrap_or_default()
    });

    Ok(FileRefsResult {
        focus,
        imports,
        used_by,
        import_tree,
        used_by_tree,
        max_depth_reached: imp_capped || rev_capped,
        indexed_files: cache.files.len(),
        truncated: cache.truncated,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    use std::thread;
    use std::time::Duration;

    #[test]
    fn resolves_ts_esm_tsconfig_alias_and_used_by() {
        let dir = std::env::temp_dir().join(format!("ale-core-refs-ts-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(dir.join("src/utils")).unwrap();
        fs::create_dir_all(dir.join("src/panel")).unwrap();

        fs::write(
            dir.join("tsconfig.json"),
            "{\n  // comment test\n  \"compilerOptions\": {\n    \"baseUrl\": \".\",\n    \"paths\": { \"@/*\": [\"src/*\"] }\n  }\n}\n",
        )
        .unwrap();
        fs::write(dir.join("src/utils/fmt.ts"), "export const fmt = (x: string) => x;\n").unwrap();
        fs::write(
            dir.join("src/panel/App.tsx"),
            "import { fmt } from '@/utils/fmt';\nimport './card.js';\nexport const App = () => fmt('hi');\n",
        )
        .unwrap();
        fs::write(
            dir.join("src/panel/card.tsx"),
            "import { fmt } from '../utils/fmt';\nexport const Card = () => fmt('ok');\n",
        )
        .unwrap();

        let app_refs = get_file_refs(&dir, "src/panel/App.tsx").unwrap();
        assert_eq!(
            app_refs.imports,
            vec!["src/panel/card.tsx".to_string(), "src/utils/fmt.ts".to_string()]
        );
        assert!(app_refs.used_by.is_empty());

        let fmt_refs = get_file_refs(&dir, "src/utils/fmt.ts").unwrap();
        assert!(fmt_refs.imports.is_empty());
        assert_eq!(
            fmt_refs.used_by,
            vec!["src/panel/App.tsx".to_string(), "src/panel/card.tsx".to_string()]
        );

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn resolves_rust_python_and_css_references() {
        let dir = std::env::temp_dir().join(format!("ale-core-refs-multi-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(dir.join("crates/core/src/state")).unwrap();
        fs::create_dir_all(dir.join("py/pkg")).unwrap();
        fs::create_dir_all(dir.join("styles")).unwrap();

        // Rust
        fs::write(
            dir.join("crates/core/src/main.rs"),
            "mod state;\nuse crate::state::Engine;\n",
        )
        .unwrap();
        fs::write(
            dir.join("crates/core/src/state/mod.rs"),
            "pub struct Engine;\n",
        )
        .unwrap();

        // Python
        fs::write(dir.join("py/pkg/__init__.py"), "").unwrap();
        fs::write(dir.join("py/pkg/helper.py"), "X = 1\n").unwrap();
        fs::write(dir.join("py/pkg/app.py"), "from .helper import X\n").unwrap();

        // CSS
        fs::write(dir.join("styles/_tokens.scss"), "$c: #fff;\n").unwrap();
        fs::write(dir.join("styles/main.scss"), "@use './tokens';\n").unwrap();

        let rust_refs = get_file_refs(&dir, "crates/core/src/main.rs").unwrap();
        assert_eq!(rust_refs.imports, vec!["crates/core/src/state/mod.rs".to_string()]);

        let py_refs = get_file_refs(&dir, "py/pkg/app.py").unwrap();
        assert_eq!(py_refs.imports, vec!["py/pkg/helper.py".to_string()]);

        let css_refs = get_file_refs(&dir, "styles/main.scss").unwrap();
        assert_eq!(css_refs.imports, vec!["styles/_tokens.scss".to_string()]);

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn invalidates_cache_when_file_changes() {
        let dir = std::env::temp_dir().join(format!("ale-core-refs-cache-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(dir.join("src")).unwrap();
        fs::write(dir.join("src/a.ts"), "export const a = 1;\n").unwrap();
        fs::write(dir.join("src/b.ts"), "export const b = 2;\n").unwrap();
        fs::write(dir.join("src/index.ts"), "import './a';\n").unwrap();

        let first = get_file_refs(&dir, "src/index.ts").unwrap();
        assert_eq!(first.imports, vec!["src/a.ts".to_string()]);

        thread::sleep(Duration::from_millis(25));
        fs::write(dir.join("src/index.ts"), "import './a';\nimport './b';\n").unwrap();

        let second = get_file_refs(&dir, "src/index.ts").unwrap();
        assert_eq!(second.imports, vec!["src/a.ts".to_string(), "src/b.ts".to_string()]);

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn traces_multi_hop_chain_and_handles_cycles() {
        let dir = std::env::temp_dir().join(format!("ale-core-refs-chain-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(dir.join("src")).unwrap();
        fs::write(dir.join("src/a.ts"), "const re = /\"ignore\"/;\nimport './b';\n").unwrap();
        fs::write(dir.join("src/b.ts"), "import './c';\n").unwrap();
        fs::write(dir.join("src/c.ts"), "import './d';\n").unwrap();
        fs::write(dir.join("src/d.ts"), "import './b';\n").unwrap();

        let refs_a = get_file_refs(&dir, "src/a.ts").unwrap();
        assert_eq!(refs_a.imports, vec!["src/b.ts".to_string()]);
        assert_eq!(refs_a.import_tree.len(), 1);
        let node_b = &refs_a.import_tree[0];
        assert_eq!(node_b.rel_path, "src/b.ts");
        assert_eq!(node_b.depth, 1);
        assert!(!node_b.cycle);
        let node_c = &node_b.children[0];
        assert_eq!(node_c.rel_path, "src/c.ts");
        assert_eq!(node_c.depth, 2);
        let node_d = &node_c.children[0];
        assert_eq!(node_d.rel_path, "src/d.ts");
        assert_eq!(node_d.depth, 3);
        let node_cycle_b = &node_d.children[0];
        assert_eq!(node_cycle_b.rel_path, "src/b.ts");
        assert_eq!(node_cycle_b.depth, 4);
        assert!(node_cycle_b.cycle);
        assert!(node_cycle_b.children.is_empty());

        let refs_c = get_file_refs(&dir, "src/c.ts").unwrap();
        assert_eq!(refs_c.used_by, vec!["src/b.ts".to_string()]);
        assert_eq!(refs_c.used_by_tree.len(), 1);
        assert_eq!(refs_c.used_by_tree[0].rel_path, "src/b.ts");
        // b.ts is used by both a.ts and d.ts
        let parent_paths: Vec<&str> = refs_c.used_by_tree[0]
            .children
            .iter()
            .map(|n| n.rel_path.as_str())
            .collect();
        assert!(parent_paths.contains(&"src/a.ts"));
        assert!(parent_paths.contains(&"src/d.ts"));

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn updates_refs_when_target_file_deleted_or_added() {
        let dir = std::env::temp_dir().join(format!("ale-core-refs-fschange-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(dir.join("src")).unwrap();
        fs::write(dir.join("src/a.ts"), "import './b';\nimport './c';\n").unwrap();
        fs::write(dir.join("src/b.ts"), "export const b = 1;\n").unwrap();

        let initial = get_file_refs(&dir, "src/a.ts").unwrap();
        assert_eq!(initial.imports, vec!["src/b.ts".to_string()]);

        // Add src/c.ts without touching src/a.ts
        fs::write(dir.join("src/c.ts"), "export const c = 2;\n").unwrap();
        let after_add = get_file_refs(&dir, "src/a.ts").unwrap();
        assert_eq!(after_add.imports, vec!["src/b.ts".to_string(), "src/c.ts".to_string()]);

        // Delete src/b.ts without touching src/a.ts
        fs::remove_file(dir.join("src/b.ts")).unwrap();
        let after_del = get_file_refs(&dir, "src/a.ts").unwrap();
        assert_eq!(after_del.imports, vec!["src/c.ts".to_string()]);

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn resolves_rust_super_inside_submodule_to_sibling_first() {
        let dir = std::env::temp_dir().join(format!("ale-core-refs-rust-super-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(dir.join("src/state")).unwrap();
        fs::write(dir.join("src/commands.rs"), "pub struct Wrong;\n").unwrap();
        fs::write(dir.join("src/state/commands.rs"), "pub struct Right;\n").unwrap();
        fs::write(dir.join("src/state/file_state.rs"), "use super::commands::Right;\n").unwrap();

        let refs = get_file_refs(&dir, "src/state/file_state.rs").unwrap();
        assert_eq!(refs.imports, vec!["src/state/commands.rs".to_string()]);

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn handles_grouped_rust_use_tsx_self_closing_and_shadow_delete() {
        let dir = std::env::temp_dir().join(format!("ale-core-refs-edge-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(dir.join("src/foo")).unwrap();

        fs::write(dir.join("src/alpha.rs"), "pub struct A;\n").unwrap();
        fs::write(dir.join("src/beta.rs"), "pub struct B;\n").unwrap();
        fs::write(dir.join("src/main.rs"), "use crate::{alpha, beta};\n").unwrap();

        let rust_refs = get_file_refs(&dir, "src/main.rs").unwrap();
        assert_eq!(
            rust_refs.imports,
            vec!["src/alpha.rs".to_string(), "src/beta.rs".to_string()]
        );

        fs::write(dir.join("src/foo.ts"), "export const v = 1;\n").unwrap();
        fs::write(dir.join("src/foo/index.ts"), "export const v = 2;\n").unwrap();
        fs::write(
            dir.join("src/view.tsx"),
            "export const V = () => ({ ok: <Tag x={1} /> }) // import './alpha';\nimport './foo';\n",
        )
        .unwrap();

        let before_del = get_file_refs(&dir, "src/view.tsx").unwrap();
        assert_eq!(before_del.imports, vec!["src/foo.ts".to_string()]);

        // Deleting shadowed foo.ts must re-resolve './foo' to foo/index.ts
        fs::remove_file(dir.join("src/foo.ts")).unwrap();
        let after_del = get_file_refs(&dir, "src/view.tsx").unwrap();
        assert_eq!(after_del.imports, vec!["src/foo/index.ts".to_string()]);

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn search_ranks_prefix_before_substring_case_insensitively() {
        let dir = std::env::temp_dir().join(format!("ale-core-refs-search-rank-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(dir.join("src/panel")).unwrap();
        fs::create_dir_all(dir.join("src/utils")).unwrap();

        fs::write(dir.join("src/panel/LiveFileTree.tsx"), "").unwrap();
        fs::write(dir.join("src/utils/TreeHelper.ts"), "").unwrap();
        fs::write(dir.join("src/utils/treeFormatter.ts"), "").unwrap();
        fs::write(dir.join("src/panel/Unrelated.ts"), "").unwrap();

        let res = search_ref_files(&dir, "Tree", 30).unwrap();
        assert_eq!(
            res.matches,
            vec![
                "src/utils/treeFormatter.ts".to_string(),
                "src/utils/TreeHelper.ts".to_string(),
                "src/panel/LiveFileTree.tsx".to_string(),
            ]
        );
        assert_eq!(res.total_matches, 3);
        assert!(!res.truncated);

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn search_empty_query_returns_no_matches_and_respects_exclusions() {
        let dir = std::env::temp_dir().join(format!("ale-core-refs-search-excl-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(dir.join("node_modules/pkg")).unwrap();
        fs::create_dir_all(dir.join("src")).unwrap();

        fs::write(dir.join("src/app.ts"), "").unwrap();
        fs::write(dir.join("src/logo.png"), "png").unwrap();
        fs::write(dir.join("node_modules/pkg/app.ts"), "").unwrap();
        fs::write(dir.join("src/big_app.ts"), "x".repeat((MAX_FILE_BYTES + 10) as usize)).unwrap();

        let empty = search_ref_files(&dir, "   ", 30).unwrap();
        assert!(empty.matches.is_empty());
        assert_eq!(empty.total_matches, 0);

        let matched = search_ref_files(&dir, "app", 30).unwrap();
        assert_eq!(matched.matches, vec!["src/app.ts".to_string()]);
        assert_eq!(matched.indexed_files, 1);

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn search_applies_limit_and_reports_total_matches_and_truncation() {
        let dir = std::env::temp_dir().join(format!("ale-core-refs-search-limit-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(dir.join("src")).unwrap();

        for name in ["item1.ts", "item2.ts", "item3.ts", "item4.ts", "item5.ts"] {
            fs::write(dir.join("src").join(name), "").unwrap();
        }

        let limited = search_ref_files(&dir, "item", 2).unwrap();
        assert_eq!(limited.matches.len(), 2);
        assert_eq!(limited.total_matches, 5);
        assert_eq!(limited.indexed_files, 5);

        let _ = fs::remove_dir_all(&dir);

        let dir_cap = std::env::temp_dir().join(format!("ale-core-refs-search-cap-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir_cap);
        fs::create_dir_all(dir_cap.join("src")).unwrap();
        for name in ["item1.ts", "item2.ts", "item3.ts", "item4.ts", "item5.ts"] {
            fs::write(dir_cap.join("src").join(name), "").unwrap();
        }
        let capped = search_ref_files_with_max(&dir_cap, "item", 10, 3).unwrap();
        assert!(capped.truncated);
        assert_eq!(capped.indexed_files, 3);

        let _ = fs::remove_dir_all(&dir_cap);
    }

    #[test]
    fn search_reuses_index_within_ttl_and_get_file_refs_still_refreshes() {
        let dir = std::env::temp_dir().join(format!("ale-core-refs-search-ttl-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(dir.join("src")).unwrap();
        fs::write(dir.join("src/a.ts"), "import './b';\n").unwrap();
        fs::write(dir.join("src/b.ts"), "export const b = 1;\n").unwrap();

        let first = search_ref_files(&dir, "a", 30).unwrap();
        assert_eq!(first.matches, vec!["src/a.ts".to_string()]);

        // Write a new file immediately within the TTL window: search returns warm cache while get_file_refs refreshes.
        fs::write(dir.join("src/c.ts"), "import './b';\n").unwrap();
        let warm_search = search_ref_files(&dir, "a", 30).unwrap();
        assert_eq!(warm_search.indexed_files, 2);

        let live_refs = get_file_refs(&dir, "src/b.ts").unwrap();
        assert_eq!(
            live_refs.used_by,
            vec!["src/a.ts".to_string(), "src/c.ts".to_string()]
        );

        let refreshed_search = search_ref_files(&dir, "c", 30).unwrap();
        assert_eq!(refreshed_search.matches, vec!["src/c.ts".to_string()]);

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn search_invalidates_entries_on_file_change_before_get_file_refs() {
        let dir = std::env::temp_dir().join(format!("ale-core-refs-search-inv-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(dir.join("src")).unwrap();
        fs::write(dir.join("src/a.ts"), "import './b';\n").unwrap();

        let initial_refs = get_file_refs(&dir, "src/a.ts").unwrap();
        assert!(initial_refs.imports.is_empty());

        // Create b.ts, wait out search TTL via cache clock reset by running on empty or directly checking after >5s?
        // Simulate stale search update by clearing last_indexed_ms in cache or creating before first search on sub-path:
        fs::write(dir.join("src/b.ts"), "export const b = 1;\n").unwrap();
        if let Ok(mut caches) = ref_caches().lock() {
            if let Ok(canon) = dir.canonicalize() {
                if let Some(c) = caches.get_mut(&canon.to_string_lossy().into_owned()) {
                    c.last_indexed_ms = 0;
                }
            }
        }
        let search_b = search_ref_files(&dir, "b", 30).unwrap();
        assert_eq!(search_b.matches, vec!["src/b.ts".to_string()]);

        let refs_after = get_file_refs(&dir, "src/a.ts").unwrap();
        assert_eq!(refs_after.imports, vec!["src/b.ts".to_string()]);

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn search_supports_forward_and_backslash_path_disambiguation() {
        let dir = std::env::temp_dir().join(format!("ale-core-refs-search-slash-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(dir.join("src/state")).unwrap();
        fs::create_dir_all(dir.join("src/db")).unwrap();

        fs::write(dir.join("src/state/mod.rs"), "").unwrap();
        fs::write(dir.join("src/db/mod.rs"), "").unwrap();

        let fwd = search_ref_files(&dir, "state/mod", 30).unwrap();
        assert_eq!(fwd.matches, vec!["src/state/mod.rs".to_string()]);

        let back = search_ref_files(&dir, r"state\mod", 30).unwrap();
        assert_eq!(back.matches, vec!["src/state/mod.rs".to_string()]);

        let _ = fs::remove_dir_all(&dir);
    }
}
