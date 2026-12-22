//! Keep ACP's API key login scoped to its App Server process.
//!
//! The published adapter sends account/login/start. By default that overwrites
//! the CLI's persistent login. CODEX_PATH is its supported CLI entry point, so
//! the sidecar can supply a startup flag without modifying the npm installation
//! or changing CODEX_HOME (which would also hide the user's history and config).
use std::{env, io, path::Path, process::Command};

const PROGRAM: &str = "NEVERWRITE_CODEX_CLI_PROGRAM";
const SCRIPT: &str = "NEVERWRITE_CODEX_CLI_SCRIPT";

pub(crate) fn configure(
    command: &mut tokio::process::Command,
    node: &Path,
    entry: &Path,
    override_path: Option<&str>,
) -> io::Result<()> {
    let cli = override_path
        .map(Into::into)
        .or_else(|| env::var_os("CODEX_PATH"));
    command
        .env("CODEX_PATH", env::current_exe()?)
        .env_remove(SCRIPT);
    if let Some(cli) = cli.filter(|path| !path.is_empty()) {
        command.env(PROGRAM, cli);
    } else {
        let root = entry.parent().and_then(Path::parent).ok_or_else(|| {
            io::Error::new(
                io::ErrorKind::InvalidInput,
                "Missing Codex installation directory",
            )
        })?;
        command
            .env(PROGRAM, node)
            .env(SCRIPT, root.join("node_modules/@openai/codex/bin/codex.js"));
    }
    Ok(())
}

pub(crate) fn launch_if_requested() {
    let Some(program) = env::var_os(PROGRAM) else {
        return;
    };
    if env::args_os().nth(1).as_deref() != Some(std::ffi::OsStr::new("app-server")) {
        return;
    }
    let mut cli = Command::new(program);
    if let Some(script) = env::var_os(SCRIPT) {
        cli.arg(script);
    }
    cli.args(env::args_os().skip(1))
        .args(["-c", "cli_auth_credentials_store=\"ephemeral\""])
        .env_remove(PROGRAM)
        .env_remove(SCRIPT)
        .env_remove("CODEX_PATH");
    #[cfg(unix)]
    let error = {
        use std::os::unix::process::CommandExt;
        cli.exec()
    };
    #[cfg(not(unix))]
    let error = match cli.status() {
        Ok(status) => std::process::exit(status.code().unwrap_or(1)),
        Err(error) => error,
    };
    eprintln!("Failed to start the Codex CLI: {error}");
    std::process::exit(1);
}
