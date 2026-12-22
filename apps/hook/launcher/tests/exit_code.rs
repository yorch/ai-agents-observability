//! `aiot hook` must exit 0 even when there is no runtime to start (Copilot denies every
//! tool call when its preToolUse hook fails); every other command must not.

use std::ffi::OsStr;
use std::os::unix::ffi::OsStrExt;
use std::path::PathBuf;
use std::process::Command;
use std::{env, fs};

fn install(name: &str, runtime: Option<&str>) -> PathBuf {
    let dir = env::temp_dir().join(format!("aiot-launcher-{}-{name}", std::process::id()));
    fs::create_dir_all(&dir).unwrap();
    let launcher = dir.join("aiot");
    fs::copy(env!("CARGO_BIN_EXE_aiot"), &launcher).unwrap();
    if let Some(contents) = runtime {
        // Not executable, so exec fails.
        fs::write(dir.join("aiot-runtime"), contents).unwrap();
    }
    launcher
}

fn exit_code(launcher: &PathBuf, args: &[&OsStr]) -> Option<i32> {
    Command::new(launcher).args(args).output().unwrap().status.code()
}

#[test]
fn a_missing_runtime_never_fails_a_hook() {
    let launcher = install("missing", None);
    assert_eq!(exit_code(&launcher, &["hook".as_ref(), "stop".as_ref()]), Some(0));
    assert_eq!(exit_code(&launcher, &["status".as_ref()]), Some(127));
    // env::args() aborted on this one.
    let not_utf8 = OsStr::from_bytes(b"\xff");
    assert_eq!(exit_code(&launcher, &["hook".as_ref(), not_utf8]), Some(0));
    fs::remove_dir_all(launcher.parent().unwrap()).unwrap();
}

#[test]
fn a_runtime_that_cannot_start_never_fails_a_hook() {
    let launcher = install("broken", Some("partial download"));
    assert_eq!(exit_code(&launcher, &["hook".as_ref(), "stop".as_ref()]), Some(0));
    assert_eq!(exit_code(&launcher, &["status".as_ref()]), Some(1));
    fs::remove_dir_all(launcher.parent().unwrap()).unwrap();
}
