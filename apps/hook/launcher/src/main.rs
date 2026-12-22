// aiot launcher — a tiny native binary that execs the Bun-compiled runtime.
//
// macOS Background Task Management (BTM) attributes background processes to
// the code-signing identity of the executable backing a LaunchAgent. When the
// Bun runtime is that executable, BTM shows "Jarred Sumner" (Bun's author)
// instead of our tool name. This launcher is the executable that launchd
// invokes, so BTM reads *our* signature, not Bun's.
//
// The launcher finds `aiot-runtime` next to itself and execv's it with all
// arguments passed through. The overhead is a single execv (~1 ms).

use std::env;
use std::ffi::OsString;
use std::os::unix::process::CommandExt;
use std::process::Command;

/// `aiot hook …` runs inside a coding agent and must exit 0 whatever happens: Copilot
/// denies every tool call when its preToolUse hook fails, so a half-removed or
/// half-upgraded install would block the user's agent. Everything else fails loudly.
fn fail(args: &[OsString], code: i32) -> ! {
    let is_hook = args.first().is_some_and(|a| a == "hook");
    std::process::exit(if is_hook { 0 } else { code });
}

fn main() {
    // args_os: env::args() aborts on an argument that is not UTF-8.
    let args: Vec<OsString> = env::args_os().skip(1).collect();

    let exe = env::current_exe().unwrap_or_else(|e| {
        eprintln!("aiot: cannot determine launcher path: {e}");
        fail(&args, 1)
    });

    let dir = exe.parent().unwrap_or_else(|| {
        eprintln!("aiot: cannot determine launcher directory");
        fail(&args, 1)
    });

    let runtime = dir.join("aiot-runtime");

    if !runtime.exists() {
        eprintln!("aiot: runtime binary not found at {}", runtime.display());
        eprintln!(
            "aiot: reinstall with: curl -fsSL https://raw.githubusercontent.com/yorch/ai-agents-observability/main/scripts/install.sh | bash"
        );
        fail(&args, 127);
    }

    let mut cmd = Command::new(&runtime);
    cmd.args(&args);

    // exec replaces this process — no return on success.
    let err = cmd.exec();
    eprintln!("aiot: failed to start runtime: {err}");
    fail(&args, 1);
}
