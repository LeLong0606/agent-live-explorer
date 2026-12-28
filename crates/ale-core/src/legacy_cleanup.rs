use std::fs::{self, File};
use std::io::Read;
use std::path::{Path, PathBuf};

use serde::Serialize;

const MAX_POINTER_BYTES: usize = 8 * 1024;

const LEGACY_DIRS: &[&str] = &["ale.graph"];
const LEGACY_FILES: &[&str] = &[
    "ale.db",
    "ale.db-wal",
    "ale.db-shm",
    "ale.db-journal",
    "ale-usage.db",
    "ale-usage.db-wal",
    "ale-usage.db-shm",
    "access-key.json",
    "last-update.log",
];

#[derive(Debug, Default, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CleanupSummary {
    pub dry_run: bool,
    pub removed_dirs: Vec<String>,
    pub removed_files: Vec<String>,
    pub skipped: Vec<String>,
    pub errors: Vec<String>,
    pub pointer_retained: bool,
}

pub fn default_orca_data_dir() -> PathBuf {
    let home = std::env::var_os("USERPROFILE")
        .or_else(|| std::env::var_os("HOME"))
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from("."));
    home.join(".orca").join("plugin-data").join("agent-live-explorer")
}

fn canonical_or_normalized(p: &Path) -> PathBuf {
    fs::canonicalize(p).unwrap_or_else(|_| p.to_path_buf())
}

fn paths_equal(a: &Path, b: &Path) -> bool {
    let ca = canonical_or_normalized(a);
    let cb = canonical_or_normalized(b);
    if cfg!(windows) {
        ca.to_string_lossy().eq_ignore_ascii_case(&cb.to_string_lossy())
    } else {
        ca == cb
    }
}

fn is_protected_root_or_home(dir: &Path) -> bool {
    if dir.as_os_str().is_empty() || dir.parent().is_none() {
        return true;
    }
    let norm = canonical_or_normalized(dir);
    if norm.parent().is_none() {
        return true;
    }
    for env_key in ["USERPROFILE", "HOME"] {
        if let Some(val) = std::env::var_os(env_key) {
            if !val.is_empty() && paths_equal(&norm, Path::new(&val)) {
                return true;
            }
        }
    }
    false
}

fn validate_safe_target_dir(dir: &Path) -> Result<bool, String> {
    if is_protected_root_or_home(dir) {
        return Err(format!(
            "Refusing to clean protected root/home directory: {}",
            dir.display()
        ));
    }
    match fs::symlink_metadata(dir) {
        Ok(meta) => {
            if meta.file_type().is_symlink() {
                return Err(format!("Refusing symlink directory: {}", dir.display()));
            }
            if !meta.is_dir() {
                return Err(format!("Target path is not a directory: {}", dir.display()));
            }
            Ok(true)
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(false),
        Err(e) => Err(format!("stat failed for {}: {e}", dir.display())),
    }
}

fn clean_allowlist_in_dir(dir: &Path, dry_run: bool, summary: &mut CleanupSummary) {
    for name in LEGACY_DIRS {
        let p = dir.join(name);
        match fs::symlink_metadata(&p) {
            Ok(meta) => {
                if meta.file_type().is_symlink() {
                    summary.skipped.push(p.to_string_lossy().into_owned());
                    summary
                        .errors
                        .push(format!("Refusing symlink dir: {}", p.display()));
                    continue;
                }
                if !meta.is_dir() {
                    summary.skipped.push(p.to_string_lossy().into_owned());
                    continue;
                }
                if dry_run {
                    summary.removed_dirs.push(p.to_string_lossy().into_owned());
                } else {
                    match fs::remove_dir_all(&p) {
                        Ok(()) => summary.removed_dirs.push(p.to_string_lossy().into_owned()),
                        Err(e) => summary
                            .errors
                            .push(format!("remove_dir_all {}: {e}", p.display())),
                    }
                }
            }
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
            Err(e) => summary.errors.push(format!("stat {}: {e}", p.display())),
        }
    }

    for name in LEGACY_FILES {
        let p = dir.join(name);
        match fs::symlink_metadata(&p) {
            Ok(meta) => {
                if meta.file_type().is_symlink() {
                    summary.skipped.push(p.to_string_lossy().into_owned());
                    summary
                        .errors
                        .push(format!("Refusing symlink file: {}", p.display()));
                    continue;
                }
                if !meta.is_file() {
                    summary.skipped.push(p.to_string_lossy().into_owned());
                    continue;
                }
                if dry_run {
                    summary.removed_files.push(p.to_string_lossy().into_owned());
                } else {
                    match fs::remove_file(&p) {
                        Ok(()) => summary.removed_files.push(p.to_string_lossy().into_owned()),
                        Err(e) => summary
                            .errors
                            .push(format!("remove_file {}: {e}", p.display())),
                    }
                }
            }
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
            Err(e) => summary.errors.push(format!("stat {}: {e}", p.display())),
        }
    }
}

fn read_pointer_data_dir(pointer_path: &Path) -> Result<Option<PathBuf>, String> {
    let meta = fs::symlink_metadata(pointer_path)
        .map_err(|e| format!("stat {}: {e}", pointer_path.display()))?;
    if meta.file_type().is_symlink() {
        return Err(format!(
            "Refusing symlink pointer file: {}",
            pointer_path.display()
        ));
    }
    if !meta.is_file() {
        return Err(format!(
            "Pointer path is not a regular file: {}",
            pointer_path.display()
        ));
    }
    if meta.len() > MAX_POINTER_BYTES as u64 {
        return Err(format!(
            "Pointer file exceeds {} byte safety cap: {}",
            MAX_POINTER_BYTES,
            pointer_path.display()
        ));
    }
    let mut f =
        File::open(pointer_path).map_err(|e| format!("open {}: {e}", pointer_path.display()))?;
    let mut buf = Vec::with_capacity((meta.len() as usize).min(MAX_POINTER_BYTES));
    (&mut f)
        .take((MAX_POINTER_BYTES + 1) as u64)
        .read_to_end(&mut buf)
        .map_err(|e| format!("read {}: {e}", pointer_path.display()))?;
    if buf.len() > MAX_POINTER_BYTES {
        return Err(format!(
            "Pointer file exceeded {} byte limit: {}",
            MAX_POINTER_BYTES,
            pointer_path.display()
        ));
    }
    let parsed: serde_json::Value = serde_json::from_slice(&buf)
        .map_err(|e| format!("invalid JSON in {}: {e}", pointer_path.display()))?;
    let dir_str = parsed["dataDir"]
        .as_str()
        .or_else(|| parsed["path"].as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty());
    Ok(dir_str.map(PathBuf::from))
}

pub fn cleanup_legacy_data(data_dir: &Path, dry_run: bool) -> Result<CleanupSummary, String> {
    let mut summary = CleanupSummary {
        dry_run,
        ..CleanupSummary::default()
    };
    if !validate_safe_target_dir(data_dir)? {
        return Ok(summary);
    }

    clean_allowlist_in_dir(data_dir, dry_run, &mut summary);

    let pointer_path = data_dir.join("data-dir.json");
    match fs::symlink_metadata(&pointer_path) {
        Ok(_) => {
            let mut pointer_ok = true;
            match read_pointer_data_dir(&pointer_path) {
                Ok(Some(custom_dir)) if !paths_equal(&custom_dir, data_dir) => {
                    let before_errs = summary.errors.len();
                    match validate_safe_target_dir(&custom_dir) {
                        Ok(true) => {
                            clean_allowlist_in_dir(&custom_dir, dry_run, &mut summary);
                        }
                        Ok(false) => {}
                        Err(e) => summary.errors.push(e),
                    }
                    if summary.errors.len() > before_errs {
                        pointer_ok = false;
                    }
                }
                Ok(_) => {}
                Err(e) => {
                    summary.errors.push(e);
                    pointer_ok = false;
                }
            }
            if pointer_ok {
                if dry_run {
                    summary
                        .removed_files
                        .push(pointer_path.to_string_lossy().into_owned());
                } else {
                    match fs::remove_file(&pointer_path) {
                        Ok(()) => summary
                            .removed_files
                            .push(pointer_path.to_string_lossy().into_owned()),
                        Err(e) => {
                            summary
                                .errors
                                .push(format!("remove_file {}: {e}", pointer_path.display()));
                            summary.pointer_retained = true;
                        }
                    }
                }
            } else {
                summary.pointer_retained = true;
                summary
                    .skipped
                    .push(pointer_path.to_string_lossy().into_owned());
            }
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
        Err(e) => {
            summary
                .errors
                .push(format!("stat {}: {e}", pointer_path.display()));
            summary.pointer_retained = true;
        }
    }

    Ok(summary)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn mk_temp_dir(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "ale_cleanup_{tag}_{}_{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap_or_default()
                .as_nanos()
        ));
        fs::create_dir_all(&dir).expect("create temp dir");
        dir
    }

    #[test]
    fn cleans_allowlist_preserves_live_bridge_meta_and_user_files_idempotently() {
        let dir = mk_temp_dir("allowlist");
        fs::create_dir_all(dir.join("ale.graph")).unwrap();
        fs::write(dir.join("ale.graph").join("graph.redb"), b"dummy").unwrap();
        for f in LEGACY_FILES {
            fs::write(dir.join(f), b"old").unwrap();
        }
        fs::write(dir.join("ale-query.json"), br#"{"port":1234,"token":"abc"}"#).unwrap();
        fs::write(dir.join("user-notes.txt"), b"keep me").unwrap();

        let sum1 = cleanup_legacy_data(&dir, false).expect("cleanup ok");
        assert!(sum1.errors.is_empty());
        assert_eq!(sum1.removed_dirs.len(), 1);
        assert_eq!(sum1.removed_files.len(), LEGACY_FILES.len());
        assert!(!dir.join("ale.graph").exists());
        for f in LEGACY_FILES {
            assert!(!dir.join(f).exists(), "{f} should be deleted");
        }
        assert!(dir.join("ale-query.json").exists());
        assert!(dir.join("user-notes.txt").exists());

        // Second run is a clean idempotent no-op
        let sum2 = cleanup_legacy_data(&dir, false).expect("second cleanup ok");
        assert!(sum2.removed_dirs.is_empty());
        assert!(sum2.removed_files.is_empty());
        assert!(sum2.errors.is_empty());

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn dry_run_reports_targets_without_deleting_anything() {
        let dir = mk_temp_dir("dryrun");
        fs::create_dir_all(dir.join("ale.graph")).unwrap();
        fs::write(dir.join("access-key.json"), b"{}").unwrap();

        let sum = cleanup_legacy_data(&dir, true).expect("dry run ok");
        assert!(sum.dry_run);
        assert_eq!(sum.removed_dirs.len(), 1);
        assert_eq!(sum.removed_files.len(), 1);
        assert!(dir.join("ale.graph").exists());
        assert!(dir.join("access-key.json").exists());

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn cleans_custom_data_dir_and_removes_pointer_only_when_clean() {
        let dir = mk_temp_dir("ptr_ok");
        let custom = mk_temp_dir("ptr_custom");
        fs::create_dir_all(custom.join("ale.graph")).unwrap();
        fs::write(custom.join("ale.db"), b"legacy-sqlite").unwrap();
        fs::write(custom.join("keep.txt"), b"stay").unwrap();

        let ptr = serde_json::json!({ "dataDir": custom.to_string_lossy() }).to_string();
        fs::write(dir.join("data-dir.json"), ptr).unwrap();

        let sum = cleanup_legacy_data(&dir, false).expect("cleanup ok");
        assert!(sum.errors.is_empty());
        assert!(!sum.pointer_retained);
        assert!(!custom.join("ale.graph").exists());
        assert!(!custom.join("ale.db").exists());
        assert!(custom.join("keep.txt").exists());
        assert!(!dir.join("data-dir.json").exists());

        let _ = fs::remove_dir_all(&dir);
        let _ = fs::remove_dir_all(&custom);
    }

    #[test]
    fn retains_pointer_on_oversized_or_unsafe_custom_target() {
        let dir = mk_temp_dir("ptr_retain");
        // Case 1: > 8 KiB pointer file
        let big = format!("{{\"dataDir\":\"{}\"}}", "x".repeat(MAX_POINTER_BYTES + 64));
        fs::write(dir.join("data-dir.json"), big).unwrap();

        let sum1 = cleanup_legacy_data(&dir, false).expect("cleanup returns summary");
        assert!(sum1.pointer_retained);
        assert!(!sum1.errors.is_empty());
        assert!(dir.join("data-dir.json").exists());

        // Case 2: pointer pointing to home directory must be refused and pointer retained
        if let Some(home) = std::env::var_os("USERPROFILE").or_else(|| std::env::var_os("HOME")) {
            let home_ptr = serde_json::json!({
                "dataDir": PathBuf::from(home).to_string_lossy()
            })
            .to_string();
            fs::write(dir.join("data-dir.json"), home_ptr).unwrap();
            let sum2 = cleanup_legacy_data(&dir, false).expect("cleanup returns summary");
            assert!(sum2.pointer_retained);
            assert!(!sum2.errors.is_empty());
            assert!(dir.join("data-dir.json").exists());
        }

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn refuses_filesystem_root_and_user_home() {
        #[cfg(windows)]
        assert!(cleanup_legacy_data(Path::new(r"C:\"), true).is_err());
        #[cfg(not(windows))]
        assert!(cleanup_legacy_data(Path::new("/"), true).is_err());

        if let Some(home) = std::env::var_os("USERPROFILE").or_else(|| std::env::var_os("HOME")) {
            assert!(cleanup_legacy_data(&PathBuf::from(home), true).is_err());
        }
    }

    #[cfg(unix)]
    #[test]
    fn refuses_symlinked_data_dir_or_target() {
        use std::os::unix::fs::symlink;
        let real_dir = mk_temp_dir("sym_real");
        let link_dir = mk_temp_dir("sym_parent").join("link_data");
        symlink(&real_dir, &link_dir).expect("create symlink");
        assert!(cleanup_legacy_data(&link_dir, false).is_err());

        let holder = mk_temp_dir("sym_holder");
        let innocent = holder.join("innocent_target");
        fs::create_dir_all(&innocent).unwrap();
        fs::write(innocent.join("keep.txt"), b"ok").unwrap();
        symlink(&innocent, holder.join("ale.graph")).expect("create inner symlink");
        let sum = cleanup_legacy_data(&holder, false).expect("returns summary");
        assert!(!sum.errors.is_empty());
        assert!(innocent.join("keep.txt").exists());
        let _ = fs::remove_dir_all(&real_dir);
        let _ = fs::remove_dir_all(&holder);
    }
}
