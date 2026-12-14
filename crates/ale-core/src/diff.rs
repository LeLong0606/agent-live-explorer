use std::fs;
use std::path::Path;
use serde::Serialize;
use similar::{ChangeTag, TextDiff};

use crate::git::read_head_blob;
use crate::tree::resolve_inside_root;

const MAX_DIFF_BYTES: usize = 2 * 1024 * 1024;
const MAX_LINE_CHARS: usize = 20_000;

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HunkLine {
    #[serde(rename = "type")]
    pub kind: String,
    pub content: String,
    pub old_line_number: Option<usize>,
    pub new_line_number: Option<usize>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DiffHunk {
    pub old_start: usize,
    pub old_lines: usize,
    pub new_start: usize,
    pub new_lines: usize,
    pub lines: Vec<HunkLine>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FileDiffResult {
    #[serde(rename = "isTooLarge")]
    pub too_large: bool,
    pub is_binary: bool,
    pub added: usize,
    pub removed: usize,
    pub hunks: Vec<DiffHunk>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub full_content: Option<String>,
}

fn has_long_line(text: &str) -> bool {
    text.lines().any(|l| l.len() > MAX_LINE_CHARS)
}

pub fn compute_file_diff(
    root: &Path,
    rel: &str,
    new_text_opt: Option<String>,
) -> Result<FileDiffResult, String> {
    let new_text = match new_text_opt {
        Some(t) => t,
        None => {
            let (abs, _) = resolve_inside_root(root, rel)?;
            let meta = fs::metadata(&abs).map_err(|e| e.to_string())?;
            if meta.len() as usize > MAX_DIFF_BYTES {
                return Ok(FileDiffResult { too_large: true, is_binary: false, added: 0, removed: 0, hunks: vec![], full_content: None });
            }
            let bytes = fs::read(&abs).map_err(|e| e.to_string())?;
            if bytes.iter().take(8192).any(|&b| b == 0) {
                return Ok(FileDiffResult { too_large: false, is_binary: true, added: 0, removed: 0, hunks: vec![], full_content: None });
            }
            String::from_utf8_lossy(&bytes).into_owned()
        }
    };

    if new_text.len() > MAX_DIFF_BYTES || has_long_line(&new_text) {
        return Ok(FileDiffResult { too_large: true, is_binary: false, added: 0, removed: 0, hunks: vec![], full_content: None });
    }

    let old_text = match read_head_blob(root, rel) {
        Ok(Some(s)) => s,
        Ok(None) => String::new(),
        Err(_) => {
            return Ok(FileDiffResult { too_large: false, is_binary: true, added: 0, removed: 0, hunks: vec![], full_content: None });
        }
    };

    if old_text.len() > MAX_DIFF_BYTES || has_long_line(&old_text) {
        return Ok(FileDiffResult { too_large: true, is_binary: false, added: 0, removed: 0, hunks: vec![], full_content: None });
    }

    let diff = TextDiff::from_lines(&old_text, &new_text);
    let mut added = 0usize;
    let mut removed = 0usize;
    let mut hunks = Vec::new();

    for group in diff.grouped_ops(10) {
        let mut lines = Vec::new();
        for op in group {
            for change in diff.iter_changes(&op) {
                let content = change.value().trim_end_matches(['\r', '\n']).to_string();
                let (kind, old_ln, new_ln) = match change.tag() {
                    ChangeTag::Delete => {
                        removed += 1;
                        ("removed", change.old_index().map(|i| i + 1), None)
                    }
                    ChangeTag::Insert => {
                        added += 1;
                        ("added", None, change.new_index().map(|i| i + 1))
                    }
                    ChangeTag::Equal => (
                        "context",
                        change.old_index().map(|i| i + 1),
                        change.new_index().map(|i| i + 1),
                    ),
                };
                lines.push(HunkLine {
                    kind: kind.to_string(),
                    content,
                    old_line_number: old_ln,
                    new_line_number: new_ln,
                });
            }
        }
        let old_start = lines.iter().find_map(|l| l.old_line_number).unwrap_or(1);
        let new_start = lines.iter().find_map(|l| l.new_line_number).unwrap_or(1);
        let old_lines = lines.iter().filter(|l| l.old_line_number.is_some()).count();
        let new_lines = lines.iter().filter(|l| l.new_line_number.is_some()).count();
        hunks.push(DiffHunk { old_start, old_lines, new_start, new_lines, lines });
    }

    Ok(FileDiffResult {
        too_large: false,
        is_binary: false,
        added,
        removed,
        hunks,
        full_content: Some(new_text),
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    #[test]
    fn computes_diff_with_line_cap() {
        let dir = std::env::temp_dir().join(format!("ale-core-diff-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        let long_line = "x".repeat(MAX_LINE_CHARS + 10);
        let res = compute_file_diff(&dir, "a.min.js", Some(long_line)).unwrap();
        assert!(res.too_large);
        let _ = fs::remove_dir_all(&dir);
    }
}
