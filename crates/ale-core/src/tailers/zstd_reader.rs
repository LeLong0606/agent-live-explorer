use std::fs::File;
use std::io::{BufReader, Read};
use std::path::Path;

pub const MAX_ZST_COMPRESSED_BYTES: u64 = 32 * 1024 * 1024;
pub const MAX_ZST_DECOMPRESSED_BYTES: usize = 64 * 1024 * 1024;

pub fn decompress_zst_capped(path: &Path) -> Option<Vec<u8>> {
    let meta = std::fs::metadata(path).ok()?;
    let len = meta.len();
    if len == 0 || len > MAX_ZST_COMPRESSED_BYTES {
        return None;
    }
    let file = File::open(path).ok()?;
    let mut reader = BufReader::new(file);
    let mut decoder = ruzstd::StreamingDecoder::new(&mut reader).ok()?;
    let mut out = Vec::new();
    let mut buf = [0u8; 32 * 1024];
    loop {
        match decoder.read(&mut buf) {
            Ok(0) => break,
            Ok(n) => {
                if out.len() + n > MAX_ZST_DECOMPRESSED_BYTES {
                    return None;
                }
                out.extend_from_slice(&buf[..n]);
            }
            Err(_) => return None,
        }
    }
    Some(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn corrupt_or_empty_zst_returns_none_safely() {
        let dir = std::env::temp_dir().join(format!("ale-zst-test-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();

        let empty = dir.join("empty.jsonl.zst");
        std::fs::write(&empty, b"").unwrap();
        assert!(decompress_zst_capped(&empty).is_none());

        let corrupt = dir.join("corrupt.jsonl.zst");
        std::fs::write(&corrupt, b"not-a-valid-zstd-frame").unwrap();
        assert!(decompress_zst_capped(&corrupt).is_none());

        let _ = std::fs::remove_dir_all(&dir);
    }
}
