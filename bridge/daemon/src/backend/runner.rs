//! Subprocess runner abstraction so backend tests can inject a fake CLI runner.
//!
//! Real subprocesses clear their inherited environment (`env_clear()`) and only
//! forward variables matching a configured allowlist plus explicit per-call
//! variables (such as `OMH_RUN`), so bridge secrets like `token_env` are never
//! exposed to child CLIs or leads.

use std::collections::BTreeMap;
use std::future::Future;
use std::pin::Pin;

use tokio::process::Command;

use crate::backend::BackendError;

/// Default environment variable allowlist forwarded from the bridge process to
/// child CLI processes (`hc`, `herdr`).
///
/// Entries ending with `*` match by prefix (e.g. `LC_*`, `HERDR_*`, `HC_*`);
/// all other entries match exact variable names.
pub const DEFAULT_CHILD_ENV_ALLOW: &[&str] = &[
    "PATH",
    "HOME",
    "USER",
    "LOGNAME",
    "SHELL",
    "TERM",
    "LANG",
    "LC_*",
    "TMPDIR",
    "XDG_CONFIG_HOME",
    "XDG_DATA_HOME",
    "XDG_STATE_HOME",
    "XDG_RUNTIME_DIR",
    "XDG_CACHE_HOME",
    "OMH_DIR",
    "CLAUDE_CONFIG_DIR",
    "HERDR_*",
    "HC_*",
];

/// Return the default child environment allowlist as owned strings.
#[must_use]
pub fn default_child_env_allow() -> Vec<String> {
    DEFAULT_CHILD_ENV_ALLOW
        .iter()
        .map(|&s| s.to_owned())
        .collect()
}

/// Check whether environment variable `name` matches any pattern in `allowlist`.
///
/// A pattern ending with `*` matches any variable whose name starts with the
/// prefix before `*`. Exact patterns match `name == pattern`.
#[must_use]
pub fn is_env_allowed(name: &str, allowlist: &[String]) -> bool {
    allowlist.iter().any(|pattern| {
        if let Some(prefix) = pattern.strip_suffix('*') {
            !prefix.is_empty() && name.starts_with(prefix)
        } else {
            name == pattern
        }
    })
}

/// Filter `parent_env` through `allowlist` and overlay `extra_env` on top.
#[must_use]
pub fn filter_env<I, K, V>(
    parent_env: I,
    allowlist: &[String],
    extra_env: &BTreeMap<String, String>,
) -> BTreeMap<String, String>
where
    I: IntoIterator<Item = (K, V)>,
    K: Into<String>,
    V: Into<String>,
{
    let mut out = BTreeMap::new();
    for (k, v) in parent_env {
        let key = k.into();
        if is_env_allowed(&key, allowlist) {
            out.insert(key, v.into());
        }
    }
    for (k, v) in extra_env {
        out.insert(k.clone(), v.clone());
    }
    out
}

/// Captured stdout/stderr and exit code from a CLI invocation.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CmdOutput {
    pub status: i32,
    pub stdout: String,
    pub stderr: String,
}

/// Abstraction over running external CLI commands (`hc`, `herdr`, etc.).
pub trait CommandRunner: Send + Sync {
    fn run<'a>(
        &'a self,
        program: &'a str,
        args: &'a [String],
    ) -> Pin<Box<dyn Future<Output = Result<CmdOutput, BackendError>> + Send + 'a>>;

    /// Run `program` with `args` and explicit per-call environment variables
    /// added on top of the runner's allowlisted environment.
    fn run_with_env<'a>(
        &'a self,
        program: &'a str,
        args: &'a [String],
        env: &'a BTreeMap<String, String>,
    ) -> Pin<Box<dyn Future<Output = Result<CmdOutput, BackendError>> + Send + 'a>> {
        let _ = env;
        self.run(program, args)
    }
}

async fn run_filtered(
    program: &str,
    args: &[String],
    allowlist: &[String],
    extra_env: &BTreeMap<String, String>,
) -> Result<CmdOutput, BackendError> {
    let parent_env = std::env::vars_os()
        .filter_map(|(k, v)| Some((k.into_string().ok()?, v.into_string().ok()?)));
    let child_env = filter_env(parent_env, allowlist, extra_env);
    let out = Command::new(program)
        .env_clear()
        .envs(&child_env)
        .args(args)
        .output()
        .await?;
    Ok(CmdOutput {
        status: out.status.code().unwrap_or(-1),
        stdout: String::from_utf8_lossy(&out.stdout).into_owned(),
        stderr: String::from_utf8_lossy(&out.stderr).into_owned(),
    })
}

/// Real subprocess runner backed by `tokio::process::Command` using
/// [`DEFAULT_CHILD_ENV_ALLOW`].
#[derive(Debug, Default, Clone, Copy)]
pub struct ProcessRunner;

impl ProcessRunner {
    /// Build a subprocess runner using a custom environment allowlist
    /// (typically `config.child_env_allow`).
    #[must_use]
    pub fn with_allowlist(allowlist: Vec<String>) -> AllowlistProcessRunner {
        AllowlistProcessRunner::new(allowlist)
    }
}

impl CommandRunner for ProcessRunner {
    fn run<'a>(
        &'a self,
        program: &'a str,
        args: &'a [String],
    ) -> Pin<Box<dyn Future<Output = Result<CmdOutput, BackendError>> + Send + 'a>> {
        Box::pin(async move {
            let allowlist = default_child_env_allow();
            run_filtered(program, args, &allowlist, &BTreeMap::new()).await
        })
    }

    fn run_with_env<'a>(
        &'a self,
        program: &'a str,
        args: &'a [String],
        env: &'a BTreeMap<String, String>,
    ) -> Pin<Box<dyn Future<Output = Result<CmdOutput, BackendError>> + Send + 'a>> {
        Box::pin(async move {
            let allowlist = default_child_env_allow();
            run_filtered(program, args, &allowlist, env).await
        })
    }
}

/// Real subprocess runner backed by `tokio::process::Command` with a
/// caller-configured environment variable allowlist.
#[derive(Debug, Clone)]
pub struct AllowlistProcessRunner {
    allowlist: Vec<String>,
}

impl AllowlistProcessRunner {
    #[must_use]
    pub fn new(allowlist: Vec<String>) -> Self {
        Self { allowlist }
    }

    #[must_use]
    pub fn allowlist(&self) -> &[String] {
        &self.allowlist
    }
}

impl Default for AllowlistProcessRunner {
    fn default() -> Self {
        Self {
            allowlist: default_child_env_allow(),
        }
    }
}

impl CommandRunner for AllowlistProcessRunner {
    fn run<'a>(
        &'a self,
        program: &'a str,
        args: &'a [String],
    ) -> Pin<Box<dyn Future<Output = Result<CmdOutput, BackendError>> + Send + 'a>> {
        Box::pin(
            async move { run_filtered(program, args, &self.allowlist, &BTreeMap::new()).await },
        )
    }

    fn run_with_env<'a>(
        &'a self,
        program: &'a str,
        args: &'a [String],
        env: &'a BTreeMap<String, String>,
    ) -> Pin<Box<dyn Future<Output = Result<CmdOutput, BackendError>> + Send + 'a>> {
        Box::pin(async move { run_filtered(program, args, &self.allowlist, env).await })
    }
}

#[cfg(test)]
mod tests {
    use std::sync::Mutex;

    use super::*;

    /// Fake runner that applies the exact same allowlist filtering as
    /// `ProcessRunner` against a synthetic bridge environment and records what
    /// the child would see.
    struct CapturingEnvRunner {
        parent_env: BTreeMap<String, String>,
        allowlist: Vec<String>,
        captured: Mutex<Vec<BTreeMap<String, String>>>,
    }

    impl CommandRunner for CapturingEnvRunner {
        fn run<'a>(
            &'a self,
            _program: &'a str,
            _args: &'a [String],
        ) -> Pin<Box<dyn Future<Output = Result<CmdOutput, BackendError>> + Send + 'a>> {
            Box::pin(async move {
                let env = filter_env(self.parent_env.clone(), &self.allowlist, &BTreeMap::new());
                self.captured.lock().unwrap().push(env);
                Ok(CmdOutput {
                    status: 0,
                    stdout: String::new(),
                    stderr: String::new(),
                })
            })
        }

        fn run_with_env<'a>(
            &'a self,
            _program: &'a str,
            _args: &'a [String],
            extra: &'a BTreeMap<String, String>,
        ) -> Pin<Box<dyn Future<Output = Result<CmdOutput, BackendError>> + Send + 'a>> {
            Box::pin(async move {
                let env = filter_env(self.parent_env.clone(), &self.allowlist, extra);
                self.captured.lock().unwrap().push(env);
                Ok(CmdOutput {
                    status: 0,
                    stdout: String::new(),
                    stderr: String::new(),
                })
            })
        }
    }

    #[tokio::test]
    async fn fake_runner_excludes_bridge_token_and_keeps_allowlist_and_explicit_env() {
        let mut parent = BTreeMap::new();
        parent.insert("SPOOL_BRIDGE_TOKEN".into(), "super-secret-token".into());
        parent.insert("AWS_SECRET_ACCESS_KEY".into(), "aws-secret".into());
        parent.insert("PATH".into(), "/usr/bin:/bin".into());
        parent.insert("HOME".into(), "/Users/tester".into());
        parent.insert("LC_ALL".into(), "en_US.UTF-8".into());
        parent.insert("HC_SESSION".into(), "test-session".into());
        parent.insert("HC_SOCKET".into(), "/tmp/hc.sock".into());
        parent.insert("HERDR_ENV".into(), "1".into());
        parent.insert("HERDR_CONFIG_PATH".into(), "/tmp/herdr.toml".into());

        let runner = CapturingEnvRunner {
            parent_env: parent,
            allowlist: default_child_env_allow(),
            captured: Mutex::new(Vec::new()),
        };

        let mut extra = BTreeMap::new();
        extra.insert("OMH_RUN".into(), "20261219-run-a".into());
        runner.run_with_env("hc", &[], &extra).await.unwrap();

        let captured = runner.captured.lock().unwrap();
        assert_eq!(captured.len(), 1);
        let child_env = &captured[0];

        assert!(!child_env.contains_key("SPOOL_BRIDGE_TOKEN"));
        assert!(!child_env.contains_key("AWS_SECRET_ACCESS_KEY"));
        assert_eq!(
            child_env.get("PATH").map(String::as_str),
            Some("/usr/bin:/bin")
        );
        assert_eq!(
            child_env.get("HOME").map(String::as_str),
            Some("/Users/tester")
        );
        assert_eq!(
            child_env.get("LC_ALL").map(String::as_str),
            Some("en_US.UTF-8")
        );
        assert_eq!(
            child_env.get("HC_SESSION").map(String::as_str),
            Some("test-session")
        );
        assert_eq!(
            child_env.get("HC_SOCKET").map(String::as_str),
            Some("/tmp/hc.sock")
        );
        assert_eq!(child_env.get("HERDR_ENV").map(String::as_str), Some("1"));
        assert_eq!(
            child_env.get("HERDR_CONFIG_PATH").map(String::as_str),
            Some("/tmp/herdr.toml")
        );
        assert_eq!(
            child_env.get("OMH_RUN").map(String::as_str),
            Some("20261219-run-a")
        );
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn real_process_runner_clears_non_allowlisted_parent_env() {
        // Cargo always sets CARGO_MANIFEST_DIR in the test process environment,
        // and it is not in DEFAULT_CHILD_ENV_ALLOW.
        assert!(
            std::env::var("CARGO_MANIFEST_DIR").is_ok(),
            "CARGO_MANIFEST_DIR should be set in the parent test process"
        );

        let mut extra = BTreeMap::new();
        extra.insert("OMH_RUN".into(), "20261219-env-check".into());

        let out = ProcessRunner
            .run_with_env("/usr/bin/env", &[], &extra)
            .await
            .unwrap();
        assert_eq!(out.status, 0);

        let child_vars: BTreeMap<String, String> = out
            .stdout
            .lines()
            .filter_map(|line| line.split_once('='))
            .map(|(k, v)| (k.to_owned(), v.to_owned()))
            .collect();

        assert!(
            !child_vars.contains_key("CARGO_MANIFEST_DIR"),
            "non-allowlisted parent env var must not leak into child"
        );
        assert_eq!(
            child_vars.get("OMH_RUN").map(String::as_str),
            Some("20261219-env-check")
        );
        if std::env::var("PATH").is_ok() {
            assert!(child_vars.contains_key("PATH"));
        }

        // Custom allowlist excludes even HOME when omitted.
        let strict = ProcessRunner::with_allowlist(vec!["PATH".into()]);
        let out2 = strict.run("/usr/bin/env", &[]).await.unwrap();
        assert_eq!(out2.status, 0);
        assert!(
            !out2.stdout.lines().any(|l| l.starts_with("HOME=")),
            "custom allowlist should exclude HOME when not listed"
        );
    }
}
