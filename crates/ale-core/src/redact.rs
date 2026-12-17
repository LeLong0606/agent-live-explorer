const MAX_PAYLOAD_BYTES: usize = 4096;

const PREFIXES: &[&str] = &["sk-", "ghp_", "gho_", "github_pat_", "AIza", "AKIA", "xoxb-", "eyJ"];

fn is_tok_byte(b: u8) -> bool {
    b.is_ascii_alphanumeric() || b == b'_' || b == b'-' || b == b'.' || b == b'+' || b == b'/' || b == b'='
}

fn mask_token_after_prefix(input: &str, prefix: &str) -> String {
    let mut out = String::with_capacity(input.len());
    let mut rest = input;
    while let Some(idx) = rest.find(prefix) {
        out.push_str(&rest[..idx]);
        let after = &rest[idx + prefix.len()..];
        let token_len = after.bytes().take_while(|&b| is_tok_byte(b)).count();
        if token_len >= 8 {
            out.push_str("[REDACTED]");
            rest = &after[token_len..];
        } else {
            out.push_str(prefix);
            rest = after;
        }
    }
    out.push_str(rest);
    out
}

fn mask_pem_blocks(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    let mut rest = input;
    while let Some(start) = rest.find("-----BEGIN ") {
        let after_begin = &rest[start + 11..];
        let line_end = after_begin.find("-----");
        let is_secret_pem = line_end
            .map(|e| {
                let label = after_begin[..e].to_ascii_uppercase();
                label.contains("PRIVATE KEY")
                    || label.contains("OPENSSH")
                    || label.contains("PGP")
                    || label.contains("EC ")
            })
            .unwrap_or(false);
        if !is_secret_pem {
            out.push_str(&rest[..start + 11]);
            rest = after_begin;
            continue;
        }
        out.push_str(&rest[..start]);
        out.push_str("[REDACTED_PEM]");
        if let Some(end_idx) = rest[start..].find("-----END ") {
            let after_end = &rest[start + end_idx + 9..];
            if let Some(dash_end) = after_end.find("-----") {
                rest = &after_end[dash_end + 5..];
            } else {
                rest = "";
            }
        } else {
            rest = "";
        }
    }
    out.push_str(rest);
    out
}

fn mask_case_insensitive_header_or_flag(input: &str, needles: &[&str]) -> String {
    let mut s = input.to_string();
    for needle in needles {
        let lower = s.to_ascii_lowercase();
        let nlow = needle.to_ascii_lowercase();
        let mut out = String::with_capacity(s.len());
        let mut pos = 0;
        while let Some(rel) = lower[pos..].find(&nlow) {
            let start = pos + rel;
            let after_needle = start + needle.len();
            out.push_str(&s[pos..after_needle]);
            let rest = &s[after_needle..];
            let ws_len = rest.bytes().take_while(|b| *b == b' ' || *b == b'=' || *b == b':' || *b == b'"' || *b == b'\'').count();
            let val_start = &rest[ws_len..];
            let val_len = val_start.bytes().take_while(|b| !b.is_ascii_whitespace() && *b != b'"' && *b != b'\'').count();
            let tok = &val_start[..val_len];
            let is_auth_scheme = *needle == "authorization:"
                && matches!(
                    tok.to_ascii_lowercase().as_str(),
                    "basic" | "bearer" | "digest" | "token" | "aws4-hmac-sha256"
                );
            if is_auth_scheme {
                let after_scheme = &val_start[val_len..];
                let ws2_len = after_scheme.bytes().take_while(|b| *b == b' ').count();
                let cred_start = &after_scheme[ws2_len..];
                let cred_len = cred_start.bytes().take_while(|b| !b.is_ascii_whitespace() && *b != b'"' && *b != b'\'').count();
                if ws2_len > 0 && cred_len >= 4 {
                    out.push_str(&rest[..ws_len + val_len + ws2_len]);
                    out.push_str("[REDACTED]");
                    pos = after_needle + ws_len + val_len + ws2_len + cred_len;
                    continue;
                }
            }
            if val_len >= 4 {
                out.push_str(&rest[..ws_len]);
                out.push_str("[REDACTED]");
                pos = after_needle + ws_len + val_len;
            } else {
                pos = after_needle;
            }
        }
        out.push_str(&s[pos..]);
        s = out;
    }
    s
}

fn mask_url_credentials(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    let mut rest = input;
    while let Some(idx) = rest.find("://") {
        out.push_str(&rest[..idx + 3]);
        let after = &rest[idx + 3..];
        let end = after.find(|c: char| c.is_whitespace() || c == '"' || c == '\'').unwrap_or(after.len());
        let segment = &after[..end];
        if let Some(at_pos) = segment.find('@') {
            if segment[..at_pos].contains(':') {
                out.push_str("[REDACTED]@");
                out.push_str(&segment[at_pos + 1..]);
                rest = &after[end..];
                continue;
            }
        }
        out.push_str(segment);
        rest = &after[end..];
    }
    out.push_str(rest);
    out
}

pub fn redact_payload(input: &str) -> String {
    redact_preview(input, MAX_PAYLOAD_BYTES, false)
}

pub fn redact_preview(input: &str, max_bytes: usize, keep_tail: bool) -> String {
    let mut s = mask_pem_blocks(input);
    s = mask_url_credentials(&s);
    s = mask_case_insensitive_header_or_flag(
        &s,
        &[
            "authorization:",
            "x-api-key",
            "x-auth-token",
            "bearer",
            "--token",
            "--password",
            "--api-key",
            "api_key",
            "apikey",
            "password",
            "secret",
            "token",
        ],
    );
    for p in PREFIXES {
        s = mask_token_after_prefix(&s, p);
    }

    if s.len() <= max_bytes {
        return s;
    }
    if keep_tail {
        let mut start = s.len() - max_bytes;
        while !s.is_char_boundary(start) {
            start += 1;
        }
        s[start..].to_string()
    } else {
        let mut end = max_bytes;
        while !s.is_char_boundary(end) {
            end -= 1;
        }
        s.truncate(end);
        s
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn masks_api_keys_cli_flags_env_headers_and_urls() {
        let raw = "curl -H 'Authorization: Bearer abcdef123456' https://user:secretpass@api.example.com --token mytok12345 $env:API_KEY=sk-proj-1234567890abcdef gh=gho_1234567890abcdef aws=AKIA1234567890ABCDEF";
        let clean = redact_payload(raw);
        assert!(!clean.contains("abcdef123456"));
        assert!(!clean.contains("secretpass"));
        assert!(!clean.contains("mytok12345"));
        assert!(!clean.contains("sk-proj-1234567890abcdef"));
        assert!(!clean.contains("gho_1234567890abcdef"));
        assert!(!clean.contains("AKIA1234567890ABCDEF"));
        assert!(clean.contains("[REDACTED]"));
    }

    #[test]
    fn truncates_head_or_tail_on_utf8_boundary() {
        let raw = format!("{}TAIL_ERR", "a".repeat(3000));
        let tail = redact_preview(&raw, 2048, true);
        assert_eq!(tail.len(), 2048);
        assert!(tail.ends_with("TAIL_ERR"));
    }

    #[test]
    fn masks_basic_auth_x_api_key_and_pem_private_key() {
        let raw = "curl -H 'Authorization: Basic dXNlcjpzZWNyZXQ=' -H 'X-API-Key: supersecretkey123' -----BEGIN PRIVATE KEY-----\nMIIEvQIBADANBg\n-----END PRIVATE KEY-----";
        let clean = redact_payload(raw);
        assert!(!clean.contains("dXNlcjpzZWNyZXQ="));
        assert!(!clean.contains("supersecretkey123"));
        assert!(!clean.contains("MIIEvQIBADANBg"));
        assert!(clean.contains("[REDACTED_PEM]"));
    }
}
