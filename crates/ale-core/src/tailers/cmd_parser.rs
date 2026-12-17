use std::collections::HashSet;
use std::path::Path;

use crate::state::path_utils::to_workspace_relative;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ApplyPatchFileAction {
    pub file_path: String,
    pub action: &'static str,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WorkspaceFileAction {
    pub rel_path: String,
    pub action: &'static str,
}

pub fn parse_apply_patch_actions(patch_text: &str) -> Vec<ApplyPatchFileAction> {
    if patch_text.is_empty() {
        return Vec::new();
    }
    let mut results = Vec::new();
    for raw in patch_text.lines() {
        let line = raw.trim();
        if let Some(rest) = strip_prefix_ci(line, "*** Add File:") {
            let p = rest.trim();
            if !p.is_empty() {
                results.push(ApplyPatchFileAction { file_path: p.to_string(), action: "creating" });
            }
        } else if let Some(rest) = strip_prefix_ci(line, "*** Update File:") {
            let p = rest.trim();
            if !p.is_empty() {
                results.push(ApplyPatchFileAction { file_path: p.to_string(), action: "writing" });
            }
        } else if let Some(rest) = strip_prefix_ci(line, "*** Delete File:") {
            let p = rest.trim();
            if !p.is_empty() {
                results.push(ApplyPatchFileAction { file_path: p.to_string(), action: "deleting" });
            }
        } else if let Some(rest) = strip_prefix_ci(line, "*** Move to:") {
            let p = rest.trim();
            if !p.is_empty() {
                results.push(ApplyPatchFileAction { file_path: p.to_string(), action: "creating" });
            }
        }
    }
    results
}

fn strip_prefix_ci<'a>(s: &'a str, prefix: &str) -> Option<&'a str> {
    let head = s.get(..prefix.len())?;
    if head.eq_ignore_ascii_case(prefix) {
        s.get(prefix.len()..)
    } else {
        None
    }
}

#[derive(Debug, Clone)]
struct ShellToken {
    text: String,
    redirect: bool,
}

fn tokenize_shell(input: &str) -> Vec<Vec<ShellToken>> {
    let mut segments: Vec<Vec<ShellToken>> = Vec::new();
    let mut tokens: Vec<ShellToken> = Vec::new();
    let mut cur = String::new();
    let mut has = false;
    let mut redirect_next = false;

    let push_token = |tokens: &mut Vec<ShellToken>, cur: &mut String, has: &mut bool, redir: &mut bool| {
        if *has {
            tokens.push(ShellToken { text: std::mem::take(cur), redirect: *redir });
            *redir = false;
        } else {
            cur.clear();
        }
        *has = false;
    };

    let bytes = input.as_bytes();
    let mut i = 0usize;
    while i < bytes.len() {
        let ch = bytes[i];
        if ch == b'\'' {
            has = true;
            i += 1;
            while i < bytes.len() {
                if bytes[i] == b'\'' {
                    if i + 1 < bytes.len() && bytes[i + 1] == b'\'' {
                        cur.push('\'');
                        i += 2;
                        continue;
                    }
                    break;
                }
                let start = i;
                while i < bytes.len() && bytes[i] != b'\'' {
                    i += 1;
                }
                cur.push_str(&input[start..i]);
            }
            if i < bytes.len() {
                i += 1;
            }
            continue;
        }
        if ch == b'"' {
            has = true;
            i += 1;
            while i < bytes.len() && bytes[i] != b'"' {
                if bytes[i] == b'`' && i + 1 < bytes.len() {
                    if let Some(c) = input[i + 1..].chars().next() {
                        cur.push(c);
                        i += 1 + c.len_utf8();
                        continue;
                    }
                    i += 1;
                    continue;
                }
                let start = i;
                while i < bytes.len() && bytes[i] != b'"' && bytes[i] != b'`' {
                    i += 1;
                }
                cur.push_str(&input[start..i]);
            }
            if i < bytes.len() {
                i += 1;
            }
            continue;
        }
        if ch == b'`' && i + 1 < bytes.len() {
            has = true;
            if let Some(c) = input[i + 1..].chars().next() {
                cur.push(c);
                i += 1 + c.len_utf8();
            } else {
                i += 1;
            }
            continue;
        }
        if matches!(ch, b';' | b'|' | b'\n' | b'\r') {
            push_token(&mut tokens, &mut cur, &mut has, &mut redirect_next);
            redirect_next = false;
            if !tokens.is_empty() {
                segments.push(std::mem::take(&mut tokens));
            }
            i += 1;
            continue;
        }
        if ch == b'&' {
            if i + 1 < bytes.len() && bytes[i + 1] == b'&' {
                push_token(&mut tokens, &mut cur, &mut has, &mut redirect_next);
                redirect_next = false;
                if !tokens.is_empty() {
                    segments.push(std::mem::take(&mut tokens));
                }
                i += 2;
                continue;
            }
            i += 1;
            continue;
        }
        if ch == b'>' {
            if has && cur.len() == 1 && cur.as_bytes()[0].is_ascii_digit() {
                cur.clear();
                has = false;
            } else {
                push_token(&mut tokens, &mut cur, &mut has, &mut redirect_next);
            }
            if i + 1 < bytes.len() && bytes[i + 1] == b'>' {
                i += 2;
            } else {
                i += 1;
            }
            // Ignore fd duplications like `2>&1` or `>&2` so they do not emit a fake file `"1"`.
            if i < bytes.len() && bytes[i] == b'&' {
                let mut k = i + 1;
                while k < bytes.len() && bytes[k].is_ascii_digit() {
                    k += 1;
                }
                if k > i + 1 {
                    i = k;
                    redirect_next = false;
                    continue;
                }
            }
            redirect_next = true;
            continue;
        }
        if ch.is_ascii_whitespace() {
            push_token(&mut tokens, &mut cur, &mut has, &mut redirect_next);
            i += 1;
            continue;
        }
        has = true;
        let start = i;
        while i < bytes.len()
            && !bytes[i].is_ascii_whitespace()
            && !matches!(bytes[i], b'\'' | b'"' | b'`' | b';' | b'|' | b'\n' | b'\r' | b'&' | b'>')
        {
            i += 1;
        }
        cur.push_str(&input[start..i]);
    }
    push_token(&mut tokens, &mut cur, &mut has, &mut redirect_next);
    if !tokens.is_empty() {
        segments.push(tokens);
    }
    segments
}

fn command_base_name(text: &str) -> String {
    let norm = text.replace('\\', "/");
    let base = norm.rsplit('/').next().unwrap_or(&norm).to_lowercase();
    base.strip_suffix(".exe")
        .or_else(|| base.strip_suffix(".cmd"))
        .or_else(|| base.strip_suffix(".bat"))
        .unwrap_or(&base)
        .to_string()
}

fn classify_cmd(cmd: &str) -> Option<&'static str> {
    match cmd {
        "get-content" | "gc" | "cat" | "type" | "select-string" | "sls" | "rg" | "grep"
        | "egrep" | "findstr" | "head" | "tail" | "more" | "less" | "bat" | "nl" | "wc"
        | "get-filehash" => Some("reading"),
        "set-content" | "sc" | "add-content" | "ac" | "out-file" | "tee" | "tee-object" => {
            Some("writing")
        }
        "new-item" | "ni" | "touch" => Some("creating"),
        "remove-item" | "ri" | "rm" | "del" | "erase" | "rd" => Some("deleting"),
        _ => None,
    }
}

fn is_pattern_cmd(cmd: &str) -> bool {
    matches!(cmd, "select-string" | "sls" | "rg" | "grep" | "egrep" | "findstr")
}

fn is_cd_cmd(cmd: &str) -> bool {
    matches!(cmd, "cd" | "chdir" | "sl" | "set-location" | "pushd" | "push-location")
}

fn is_path_flag(flag: &str) -> bool {
    matches!(flag, "path" | "literalpath" | "filepath" | "lp" | "pspath")
}

fn is_value_flag_for(cmd: &str, flag: &str) -> bool {
    if matches!(cmd, "head" | "tail") && matches!(flag, "n" | "c") {
        return true;
    }
    if matches!(cmd, "rg" | "grep" | "egrep" | "findstr") && matches!(flag, "a" | "b") {
        return true;
    }
    matches!(
        flag,
        "encoding"
            | "filter"
            | "include"
            | "exclude"
            | "value"
            | "itemtype"
            | "name"
            | "depth"
            | "tail"
            | "totalcount"
            | "first"
            | "last"
            | "stream"
            | "delimiter"
            | "width"
            | "context"
            | "pattern"
            | "e"
            | "g"
            | "m"
            | "glob"
            | "type"
            | "regexp"
            | "max-count"
            | "erroraction"
            | "ea"
            | "warningaction"
            | "wa"
            | "informationaction"
            | "infa"
            | "outvariable"
            | "ov"
            | "errorvariable"
            | "ev"
            | "after-context"
            | "before-context"
    )
}

fn is_ignored_target(t: &str) -> bool {
    let trimmed = t.trim();
    if trimmed.is_empty() {
        return true;
    }
    let lower = trimmed.to_lowercase();
    if matches!(
        lower.as_str(),
        "$null" | "nul" | "/dev/null" | "null" | "silentlycontinue" | "continue" | "stop" | "inquire" | "ignore"
    ) {
        return true;
    }
    if trimmed.chars().all(|c| c.is_ascii_digit()) {
        return true;
    }
    if trimmed.starts_with('$') || trimmed.starts_with('@') || trimmed.starts_with('(') || trimmed.ends_with(',') {
        return true;
    }
    if trimmed.matches('(').count() != trimmed.matches(')').count() {
        return true;
    }
    trimmed
        .chars()
        .any(|c| matches!(c, ';' | '{' | '}' | '|' | '<' | '>' | '*' | '?' | '='))
}

pub fn extract_workspace_file_actions(
    command: &str,
    workspace_root: &str,
    workdir: Option<&str>,
) -> Vec<WorkspaceFileAction> {
    if command.is_empty() || workspace_root.is_empty() {
        return Vec::new();
    }
    let slice = if command.len() > 4096 {
        let mut end = 4096;
        while !command.is_char_boundary(end) {
            end -= 1;
        }
        &command[..end]
    } else {
        command
    };

    let mut cur_dir = workdir.unwrap_or(workspace_root).to_string();
    let mut results = Vec::new();
    let mut seen: HashSet<String> = HashSet::new();

    for seg in tokenize_shell(slice) {
        if seg.is_empty() {
            continue;
        }
        for tok in &seg {
            if tok.redirect && !is_ignored_target(&tok.text) {
                let candidate = resolve_candidate(&tok.text, &cur_dir);
                if let Some(rel) = to_workspace_relative(&candidate, workspace_root) {
                    if !rel.is_empty() && seen.insert(format!("writing:{rel}")) {
                        results.push(WorkspaceFileAction { rel_path: rel, action: "writing" });
                    }
                }
            }
        }

        let cmd = command_base_name(&seg[0].text);
        if is_cd_cmd(&cmd) && seg.len() >= 2 && !seg[1].text.starts_with('-') {
            cur_dir = resolve_candidate(&seg[1].text, &cur_dir);
            continue;
        }

        // Unwrap `pwsh -Command "..."` / `bash -lc "..."`
        if matches!(cmd.as_str(), "pwsh" | "powershell" | "cmd" | "bash" | "sh" | "zsh") {
            for (idx, tok) in seg.iter().enumerate().skip(1) {
                let lower = tok.text.to_lowercase();
                if matches!(lower.as_str(), "-c" | "-command" | "-encodedcommand" | "-lc" | "/c") {
                    if let Some(inner) = seg.get(idx + 1) {
                        for sub in extract_workspace_file_actions(&inner.text, workspace_root, Some(&cur_dir)) {
                            if seen.insert(format!("{}:{}", sub.action, sub.rel_path)) {
                                results.push(sub);
                            }
                        }
                    }
                    break;
                }
            }
            continue;
        }

        let Some(action) = classify_cmd(&cmd) else {
            continue;
        };

        let mut i = 1usize;
        let mut skipped_pattern = !is_pattern_cmd(&cmd);
        let mut expect_path = false;
        while i < seg.len() {
            let tok = &seg[i];
            i += 1;
            if tok.redirect {
                continue;
            }
            let t = tok.text.as_str();
            if expect_path {
                expect_path = false;
                if !is_ignored_target(t) {
                    if let Some(rel) = to_workspace_relative(&resolve_candidate(t, &cur_dir), workspace_root) {
                        if !rel.is_empty() && seen.insert(format!("{action}:{rel}")) {
                            results.push(WorkspaceFileAction { rel_path: rel, action });
                        }
                    }
                }
                continue;
            }
            if t.starts_with('-') && t.len() > 1 {
                let flag = t.trim_start_matches('-').to_lowercase();
                if let Some((k, v)) = flag.split_once(':') {
                    if is_path_flag(k) && !is_ignored_target(v) {
                        if let Some(rel) = to_workspace_relative(&resolve_candidate(v, &cur_dir), workspace_root) {
                            if !rel.is_empty() && seen.insert(format!("{action}:{rel}")) {
                                results.push(WorkspaceFileAction { rel_path: rel, action });
                            }
                        }
                    }
                } else if is_path_flag(&flag) {
                    expect_path = true;
                } else if is_value_flag_for(&cmd, &flag) {
                    if matches!(flag.as_str(), "e" | "regexp" | "pattern") {
                        skipped_pattern = true;
                    }
                    i += 1;
                }
                continue;
            }
            if !skipped_pattern {
                skipped_pattern = true;
                continue;
            }
            if is_ignored_target(t) {
                continue;
            }
            if let Some(rel) = to_workspace_relative(&resolve_candidate(t, &cur_dir), workspace_root) {
                if !rel.is_empty() && seen.insert(format!("{action}:{rel}")) {
                    results.push(WorkspaceFileAction { rel_path: rel, action });
                }
            }
        }
    }

    results
}

fn resolve_candidate(raw: &str, base_dir: &str) -> String {
    let p = Path::new(raw);
    if p.is_absolute() {
        raw.to_string()
    } else {
        Path::new(base_dir).join(raw).to_string_lossy().into_owned()
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct JsExecCall {
    pub cmd: String,
    pub workdir: Option<String>,
}

fn unescape_js_string(raw: &str, quote: u8) -> String {
    let mut out = String::with_capacity(raw.len());
    let b = raw.as_bytes();
    let mut i = 0;
    while i < b.len() {
        if b[i] == b'\\' && i + 1 < b.len() {
            match b[i + 1] {
                b'\\' => {
                    out.push('\\');
                    i += 2;
                }
                b'"' => {
                    out.push('"');
                    i += 2;
                }
                b'\'' => {
                    out.push('\'');
                    i += 2;
                }
                b'`' => {
                    out.push('`');
                    i += 2;
                }
                b'n' => {
                    out.push('\n');
                    i += 2;
                }
                b'r' => {
                    out.push('\r');
                    i += 2;
                }
                b't' => {
                    out.push('\t');
                    i += 2;
                }
                other if other == quote => {
                    out.push(other as char);
                    i += 2;
                }
                _other => {
                    out.push('\\');
                    let step = raw[i + 1..].chars().next().map(|c| {
                        out.push(c);
                        c.len_utf8()
                    }).unwrap_or(1);
                    i += 1 + step;
                }
            }
        } else {
            let start = i;
            i += 1;
            while i < b.len() && b[i] != b'\\' {
                i += 1;
            }
            out.push_str(&raw[start..i]);
        }
    }
    out
}

fn parse_js_quoted_at(s: &str, mut pos: usize) -> Option<(String, usize)> {
    let b = s.as_bytes();
    while pos < b.len() && b[pos].is_ascii_whitespace() {
        pos += 1;
    }
    if pos >= b.len() || !matches!(b[pos], b'"' | b'\'' | b'`') {
        return None;
    }
    let quote = b[pos];
    pos += 1;
    let start = pos;
    while pos < b.len() {
        if b[pos] == b'\\' && pos + 1 < b.len() {
            pos += 2;
            continue;
        }
        if b[pos] == quote {
            let decoded = unescape_js_string(&s[start..pos], quote);
            return Some((decoded, pos + 1));
        }
        pos += 1;
    }
    None
}

fn read_js_prop_string(obj_slice: &str, keys: &[&str]) -> Option<String> {
    let bytes = obj_slice.as_bytes();
    let mut i = 0;
    while i < bytes.len() {
        if matches!(bytes[i], b'"' | b'\'' | b'`') {
            if let Some((_, next)) = parse_js_quoted_at(obj_slice, i) {
                i = next;
                continue;
            }
        }
        if bytes[i].is_ascii_alphabetic() || bytes[i] == b'_' {
            let start = i;
            while i < bytes.len() && (bytes[i].is_ascii_alphanumeric() || bytes[i] == b'_') {
                i += 1;
            }
            let ident = &obj_slice[start..i];
            let mut j = i;
            while j < bytes.len() && bytes[j].is_ascii_whitespace() {
                j += 1;
            }
            if j < bytes.len() && bytes[j] == b':' && keys.iter().any(|k| k.eq_ignore_ascii_case(ident)) {
                if let Some((val, _)) = parse_js_quoted_at(obj_slice, j + 1) {
                    return Some(val);
                }
            }
            continue;
        }
        i += 1;
    }
    None
}

/// Extracts `tools.exec_command({cmd:"...", workdir:"..."})` / `shell_command` calls from Codex JS `exec` payloads in O(n).
pub fn extract_js_exec_calls(js_source: &str) -> Vec<JsExecCall> {
    let mut out = Vec::new();
    let bytes = js_source.as_bytes();
    let mut i = 0;
    while i < bytes.len() {
        if matches!(bytes[i], b'"' | b'\'' | b'`') {
            if let Some((_, next)) = parse_js_quoted_at(js_source, i) {
                i = next;
                continue;
            }
        }
        if bytes[i] == b'{' {
            let prev = js_source[..i].trim_end().as_bytes().last().copied();
            if !matches!(prev, None | Some(b'(' | b',' | b'=' | b':' | b'[')) {
                i += 1;
                continue;
            }
            let start = i + 1;
            let mut depth = 1usize;
            let mut pos = start;
            while pos < bytes.len() && depth > 0 {
                if matches!(bytes[pos], b'"' | b'\'' | b'`') {
                    if let Some((_, next)) = parse_js_quoted_at(js_source, pos) {
                        pos = next;
                        continue;
                    }
                }
                if bytes[pos] == b'{' {
                    depth += 1;
                } else if bytes[pos] == b'}' {
                    depth -= 1;
                }
                pos += 1;
            }
            let mut end = pos;
            if depth == 0 && pos > start && bytes[pos - 1] == b'}' {
                end = pos - 1;
            }
            while end > start && !js_source.is_char_boundary(end) {
                end -= 1;
            }
            let inner = &js_source[start..end];
            if let Some(cmd) = read_js_prop_string(inner, &["cmd", "command", "script"]) {
                let workdir = read_js_prop_string(inner, &["workdir", "cwd"]);
                out.push(JsExecCall { cmd, workdir });
            }
            i += 1;
            continue;
        }
        i += 1;
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_apply_patch_directives() {
        let patch = "*** Begin Patch\n*** Add File: src/new.ts\n*** Update File: src/app.ts\n*** Delete File: src/old.ts\n*** Move to: src/moved.ts\n*** End Patch";
        let actions = parse_apply_patch_actions(patch);
        assert_eq!(
            actions,
            vec![
                ApplyPatchFileAction { file_path: "src/new.ts".into(), action: "creating" },
                ApplyPatchFileAction { file_path: "src/app.ts".into(), action: "writing" },
                ApplyPatchFileAction { file_path: "src/old.ts".into(), action: "deleting" },
                ApplyPatchFileAction { file_path: "src/moved.ts".into(), action: "creating" },
            ]
        );
    }

    #[test]
    fn extracts_powershell_and_redirection_actions() {
        let dir = std::env::temp_dir().join(format!("ale-cmd-test-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(dir.join("src")).unwrap();
        let ws = dir.to_string_lossy().into_owned();

        let actions = extract_workspace_file_actions(
            "Get-Content -Path 'src/main.rs'; Set-Content src/out.ts 'hi'; rg 'foo' src/lib.rs > src/log.txt",
            &ws,
            None,
        );
        assert!(actions.contains(&WorkspaceFileAction { rel_path: "src/main.rs".into(), action: "reading" }));
        assert!(actions.contains(&WorkspaceFileAction { rel_path: "src/out.ts".into(), action: "writing" }));
        assert!(actions.contains(&WorkspaceFileAction { rel_path: "src/lib.rs".into(), action: "reading" }));
        assert!(actions.contains(&WorkspaceFileAction { rel_path: "src/log.txt".into(), action: "writing" }));

        let clean = extract_workspace_file_actions(
            "cargo test 2>&1; head -n 20 src/main.rs; rg -e foo src/lib.rs; Remove-Item -LiteralPath (Join-Path $dd \"ale.db\"), (Join-Path $dd \"ale.db-wal\") -ErrorAction SilentlyContinue",
            &ws,
            None,
        );
        assert!(clean.contains(&WorkspaceFileAction { rel_path: "src/main.rs".into(), action: "reading" }));
        assert!(clean.contains(&WorkspaceFileAction { rel_path: "src/lib.rs".into(), action: "reading" }));
        assert_eq!(clean.len(), 2, "unexpected phantom actions: {clean:?}");

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn extracts_js_exec_command_with_escaped_windows_paths() {
        let js = r#"const r = await tools.exec_command({cmd:"Get-Content -Encoding utf8 README.md; Get-Content -Encoding utf8 web\\src\\hooks\\useProgress.ts", workdir:"D:\\Miniapp"});"#;
        let calls = extract_js_exec_calls(js);
        assert_eq!(calls.len(), 1);
        assert_eq!(
            calls[0].cmd,
            "Get-Content -Encoding utf8 README.md; Get-Content -Encoding utf8 web\\src\\hooks\\useProgress.ts"
        );
        assert_eq!(calls[0].workdir.as_deref(), Some("D:\\Miniapp"));
    }
}

#[cfg(test)]
mod utf8_safety_tests {
    use super::*;

    #[test]
    fn apply_patch_with_vietnamese_text_does_not_panic() {
        let patch = "*** Begin Patch\n*** Add File: docs/ghi-chú.md\n+Cập nhật dữ liệu\n*** Update File: src/ổ.rs\n*** End Patch";
        let actions = parse_apply_patch_actions(patch);
        assert_eq!(actions.len(), 2);
        assert_eq!(actions[0].action, "creating");
        // Multi-byte char straddling the prefix length must not panic.
        assert!(strip_prefix_ci("*** Add Fil\u{1EC7}: x", "*** Add File:").is_none());
    }

    #[test]
    fn tokenize_shell_handles_backtick_before_multibyte_char() {
        let segs = tokenize_shell("echo \"`ộ x\" `ệ done");
        assert!(!segs.is_empty());
        let texts: Vec<String> = segs[0].iter().map(|t| t.text.clone()).collect();
        assert!(texts.iter().any(|t| t.contains('ộ')));
        assert!(texts.iter().any(|t| t.contains('ệ')));
    }
}
