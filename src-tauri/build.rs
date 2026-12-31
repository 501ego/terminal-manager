use std::env;
use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;

/// Grows with every commit and change of branch.
const GIT_LOG: &str = "../.git/logs/HEAD";
const VENDOR_DIR: &str = "vendor/conpty";
const CONPTY_DLL: &str = "vendor/conpty/conpty.dll";
const OPEN_CONSOLE_EXE: &str = "vendor/conpty/x64/OpenConsole.exe";

fn profile_dir() -> PathBuf {
    let out_dir = PathBuf::from(env::var("OUT_DIR").expect("OUT_DIR is set by cargo"));
    out_dir
        .ancestors()
        .nth(3)
        .expect("OUT_DIR has a target profile ancestor")
        .to_path_buf()
}

fn copy_vendor(src: &str, dest: &Path) {
    fs::copy(src, dest)
        .unwrap_or_else(|e| panic!("failed to copy {src} to {}: {e}", dest.display()));
}

/// The commit being built, with a `+` when there are changes on top; `-` outside a repository.
fn commit() -> String {
    let git = |args: &[&str]| Command::new("git").args(args).output().ok().filter(|output| output.status.success());
    let Some(head) = git(&["rev-parse", "--short", "HEAD"]) else { return "-".to_string() };
    let changed = git(&["status", "--porcelain", "--untracked-files=no"]).is_some_and(|output| !output.stdout.is_empty());
    format!("{}{}", String::from_utf8_lossy(&head.stdout).trim(), if changed { "+" } else { "" })
}

fn main() {
    tauri_build::build();
    if Path::new(GIT_LOG).exists() {
        println!("cargo:rerun-if-changed={GIT_LOG}");
    }
    println!("cargo:rustc-env=TM_COMMIT={}", commit());

    // ConPTY is the Windows terminal; cargo sets this variable for a Windows target only.
    if env::var_os("CARGO_CFG_WINDOWS").is_none() {
        return;
    }
    println!("cargo:rerun-if-changed={VENDOR_DIR}");
    let dir = profile_dir();
    let x64_dir = dir.join("x64");
    fs::create_dir_all(&x64_dir)
        .unwrap_or_else(|e| panic!("failed to create {}: {e}", x64_dir.display()));
    copy_vendor(CONPTY_DLL, &dir.join("conpty.dll"));
    copy_vendor(OPEN_CONSOLE_EXE, &x64_dir.join("OpenConsole.exe"));
}
