//! `hc` (herdr-core) lead backend.

use std::collections::BTreeMap;
use std::future::Future;
use std::path::Path;
use std::pin::Pin;
use std::sync::Arc;
use std::time::Duration;

use serde_json::Value;
use tokio::time::Instant;

use crate::backend::runner::CommandRunner;
use crate::backend::{Backend, BackendError, LeadState, LeadStatus};

/// Prefix used by `oh-my-herdr` to identify `hc` terminal sessions.
pub const HC_PREFIX: &str = "hc:";

/// Strip the `hc:` prefix if present.
#[must_use]
pub fn strip_hc_prefix(addr: &str) -> &str {
    addr.strip_prefix(HC_PREFIX).unwrap_or(addr)
}

/// `hc` CLI backend.
pub struct HcBackend {
    runner: Arc<dyn CommandRunner>,
    poll_interval: Duration,
    lead_command: Vec<String>,
    /// The bridge's own hc terminal (`$HC_TERMINAL_ID`), used to find its Herdr app space.
    herdr_terminal: Option<String>,
}

/// Leads per Herdr app tab before the next lead opens a new tab.
pub const LEADS_PER_TAB: usize = 4;

/// A short stable hex id for a string (32-bit FNV-1a), as oh-my-herdr's `pathKey`. Pure.
#[must_use]
pub fn path_key(s: &str) -> String {
    let mut h: u32 = 0x811c_9dc5;
    for b in s.encode_utf16() {
        h = (h ^ u32::from(b)).wrapping_mul(0x0100_0193);
    }
    format!("{h:08x}")
}

/// The Herdr app tab id for the n-th lead tab (n from 1) of a project. Pure.
#[must_use]
pub fn lead_tab_id(key: &str, n: usize) -> String {
    format!("tbomhb{}w{n}", path_key(key))
}

impl HcBackend {
    #[must_use]
    pub fn new(runner: Arc<dyn CommandRunner>) -> Self {
        Self {
            runner,
            poll_interval: Duration::from_millis(250),
            lead_command: vec!["claude".to_owned()],
            herdr_terminal: None,
        }
    }

    /// The hc terminal the bridge itself runs in (`$HC_TERMINAL_ID`). When that terminal is a
    /// Herdr app pane (it carries `herdr.space`), leads open in lead tabs of the same space, so
    /// the app shows them, and oh-my-herdr in turn places their workers in that space.
    #[must_use]
    pub fn with_herdr_terminal(mut self, terminal: Option<String>) -> Self {
        self.herdr_terminal = terminal.filter(|t| !t.trim().is_empty());
        self
    }

    /// Program (and arguments) to run as a lead instead of `claude`.
    #[must_use]
    pub fn with_lead_command(mut self, command: Vec<String>) -> Self {
        if !command.is_empty() {
            self.lead_command = command;
        }
        self
    }

    #[must_use]
    pub fn with_poll_interval(mut self, interval: Duration) -> Self {
        self.poll_interval = interval;
        self
    }

    async fn hc_json(&self, cmd: &str, rest: &[String]) -> Result<Value, BackendError> {
        let mut args = Vec::with_capacity(rest.len() + 2);
        args.push(cmd.to_owned());
        args.push("--json".to_owned());
        args.extend(rest.iter().cloned());

        let out = self.runner.run("hc", &args).await?;
        let trimmed = out.stdout.trim();
        let parsed: Value = if trimmed.is_empty() {
            Value::Object(Default::default())
        } else {
            serde_json::from_str(trimmed).unwrap_or_else(|_| serde_json::json!({ "text": trimmed }))
        };

        if let Some(err) = parsed.get("error").and_then(Value::as_object) {
            let kind = err.get("kind").and_then(Value::as_str).unwrap_or("");
            let msg = err
                .get("message")
                .and_then(Value::as_str)
                .unwrap_or("hc error")
                .to_owned();
            if kind == "not_found" {
                return Err(BackendError::NotFound(msg));
            }
            return Err(BackendError::Cli(format!("hc {cmd}: {msg}")));
        }

        if out.status != 0 {
            let msg = if !out.stderr.trim().is_empty() {
                out.stderr.trim().to_owned()
            } else if !trimmed.is_empty() {
                trimmed.to_owned()
            } else {
                format!("hc {cmd} exited with status {}", out.status)
            };
            if msg.contains("not_found") || msg.contains("not found") {
                return Err(BackendError::NotFound(msg));
            }
            return Err(BackendError::Cli(msg));
        }

        Ok(parsed)
    }

    /// Herdr app placement labels for a new lead: `herdr.space` and the first lead tab with
    /// room, or none outside the app. Placement is best effort: a failure only logs.
    async fn placement(&self, key: &str) -> BTreeMap<String, String> {
        let mut out = BTreeMap::new();
        let Some(term) = &self.herdr_terminal else {
            return out;
        };
        let space = match self.hc_json("get", std::slice::from_ref(term)).await {
            Ok(json) => json
                .get("labels")
                .and_then(|l| l.get("herdr.space"))
                .and_then(Value::as_str)
                .map(str::to_owned),
            Err(err) => {
                tracing::warn!(terminal = %term, error = %err, "cannot read the bridge's hc labels; lead gets no Herdr app tab");
                None
            }
        };
        let Some(space) = space.filter(|s| !s.is_empty()) else {
            return out;
        };
        for n in 1..100 {
            let tab = lead_tab_id(key, n);
            let rest = vec!["--label".to_owned(), format!("herdr.tab={tab}")];
            let count = match self.hc_json("ls", &rest).await {
                Ok(json) => json
                    .get("terminals")
                    .and_then(Value::as_array)
                    .map_or(0, |t| {
                        t.iter()
                            .filter(|t| t.get("state").and_then(Value::as_str) != Some("finished"))
                            .count()
                    }),
                Err(err) => {
                    tracing::warn!(error = %err, "cannot count Herdr app lead tabs; lead gets no tab");
                    return out;
                }
            };
            if count < LEADS_PER_TAB {
                out.insert("herdr.space".to_owned(), space);
                out.insert("herdr.tab".to_owned(), tab);
                return out;
            }
        }
        out
    }
}

fn parse_hc_status(val: &Value) -> LeadStatus {
    if val.get("state").and_then(Value::as_str) == Some("finished") {
        return LeadStatus::Gone;
    }
    let state_str = val
        .get("status")
        .and_then(|s| s.get("state"))
        .and_then(Value::as_str);
    let lead_state = match state_str {
        Some("idle") => LeadState::Idle,
        Some("working") => LeadState::Working,
        Some("blocked" | "error") => LeadState::Blocked,
        Some("done") => LeadState::Done,
        _ => LeadState::Unknown,
    };
    LeadStatus::Alive(lead_state)
}

fn sanitize_hc_name(name: &str) -> String {
    let raw = format!("omh-{name}");
    raw.chars().take(32).collect()
}

impl Backend for HcBackend {
    fn name(&self) -> &'static str {
        "hc"
    }

    fn start_lead<'a>(
        &'a self,
        name: &'a str,
        cwd: &'a Path,
        env: &'a BTreeMap<String, String>,
        labels: &'a BTreeMap<String, String>,
    ) -> Pin<Box<dyn Future<Output = Result<String, BackendError>> + Send + 'a>> {
        Box::pin(async move {
            let key = labels
                .get("project")
                .cloned()
                .unwrap_or_else(|| cwd.to_string_lossy().into_owned());
            let mut all_labels = labels.clone();
            all_labels.extend(self.placement(&key).await);
            let labels = &all_labels;
            let mut rest = vec![
                "--bg".to_owned(),
                "--outlive-parent".to_owned(),
                "--cwd".to_owned(),
                cwd.to_string_lossy().into_owned(),
                "--name".to_owned(),
                sanitize_hc_name(name),
            ];
            for (k, v) in labels {
                rest.push("--label".to_owned());
                rest.push(format!("{k}={v}"));
            }
            rest.push("--".to_owned());
            if !env.is_empty() {
                rest.push("env".to_owned());
                for (k, v) in env {
                    rest.push(format!("{k}={v}"));
                }
            }
            rest.extend(self.lead_command.iter().cloned());

            let json = self.hc_json("run", &rest).await?;
            let addr = json
                .get("address")
                .and_then(Value::as_str)
                .ok_or_else(|| BackendError::Cli(format!("hc run returned no address: {json}")))?;
            Ok(format!("{HC_PREFIX}{addr}"))
        })
    }

    fn wait_ready<'a>(
        &'a self,
        addr: &'a str,
        timeout: Duration,
    ) -> Pin<Box<dyn Future<Output = Result<(), BackendError>> + Send + 'a>> {
        Box::pin(async move {
            let deadline = Instant::now() + timeout;
            loop {
                match self.status(addr).await? {
                    LeadStatus::Alive(LeadState::Idle | LeadState::Done) => return Ok(()),
                    LeadStatus::Alive(LeadState::Blocked) => {
                        return Err(BackendError::Blocked(addr.to_owned()));
                    }
                    LeadStatus::Gone => {
                        return Err(BackendError::NotFound(format!(
                            "lead {addr} exited during startup"
                        )));
                    }
                    LeadStatus::Alive(LeadState::Working | LeadState::Unknown) => {}
                }

                if Instant::now() >= deadline {
                    return Err(BackendError::Timeout(format!(
                        "timed out waiting for {addr} to become ready"
                    )));
                }
                tokio::time::sleep(self.poll_interval).await;
            }
        })
    }

    fn send<'a>(
        &'a self,
        addr: &'a str,
        text: &'a str,
    ) -> Pin<Box<dyn Future<Output = Result<(), BackendError>> + Send + 'a>> {
        Box::pin(async move {
            let rest = vec![strip_hc_prefix(addr).to_owned(), text.to_owned()];
            self.hc_json("send", &rest).await?;
            Ok(())
        })
    }

    fn status<'a>(
        &'a self,
        addr: &'a str,
    ) -> Pin<Box<dyn Future<Output = Result<LeadStatus, BackendError>> + Send + 'a>> {
        Box::pin(async move {
            let rest = vec![strip_hc_prefix(addr).to_owned()];
            match self.hc_json("get", &rest).await {
                Ok(json) => Ok(parse_hc_status(&json)),
                Err(BackendError::NotFound(_)) => Ok(LeadStatus::Gone),
                Err(err) => Err(err),
            }
        })
    }

    fn close<'a>(
        &'a self,
        addr: &'a str,
    ) -> Pin<Box<dyn Future<Output = Result<(), BackendError>> + Send + 'a>> {
        Box::pin(async move {
            let raw = strip_hc_prefix(addr).to_owned();
            match self.hc_json("kill", std::slice::from_ref(&raw)).await {
                Ok(_) | Err(BackendError::NotFound(_)) => {}
                Err(err) => return Err(err),
            }
            let _ = self.hc_json("rm", &[raw]).await;
            Ok(())
        })
    }

    fn find<'a>(
        &'a self,
        labels: &'a BTreeMap<String, String>,
    ) -> Pin<Box<dyn Future<Output = Result<Vec<String>, BackendError>> + Send + 'a>> {
        Box::pin(async move {
            let mut rest = Vec::new();
            for (k, v) in labels {
                rest.push("--label".to_owned());
                rest.push(format!("{k}={v}"));
            }
            let json = self.hc_json("ls", &rest).await?;
            let terminals = json
                .get("terminals")
                .and_then(Value::as_array)
                .cloned()
                .unwrap_or_default();
            let mut addrs = Vec::new();
            for t in terminals {
                if t.get("state").and_then(Value::as_str) == Some("finished") {
                    continue;
                }
                if let Some(a) = t.get("address").and_then(Value::as_str) {
                    addrs.push(format!("{HC_PREFIX}{a}"));
                }
            }
            Ok(addrs)
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::backend::runner::CmdOutput;
    use std::sync::Mutex;

    /// Fake `hc`: the bridge's terminal t1 is in space sp1; tab w1 of project omh is full.
    struct FakeHc {
        space: Option<&'static str>,
        calls: Mutex<Vec<Vec<String>>>,
    }

    impl CommandRunner for FakeHc {
        fn run<'a>(
            &'a self,
            _program: &'a str,
            args: &'a [String],
        ) -> Pin<Box<dyn Future<Output = Result<CmdOutput, BackendError>> + Send + 'a>> {
            Box::pin(async move {
                self.calls.lock().unwrap().push(args.to_vec());
                let full = format!("herdr.tab={}", lead_tab_id("omh", 1));
                let stdout = match args[0].as_str() {
                    "get" => match self.space {
                        Some(s) => {
                            format!(r#"{{"address":"t1","labels":{{"herdr.space":"{s}"}}}}"#)
                        }
                        None => r#"{"address":"t1","labels":{}}"#.to_owned(),
                    },
                    "ls" if args.contains(&full) => {
                        let live = r#"{"state":"live"}"#;
                        format!(r#"{{"terminals":[{live},{live},{live},{live}]}}"#)
                    }
                    "ls" => r#"{"terminals":[{"state":"finished"}]}"#.to_owned(),
                    "run" => r#"{"address":"t9"}"#.to_owned(),
                    other => panic!("unexpected hc {other}"),
                };
                Ok(CmdOutput {
                    status: 0,
                    stdout,
                    stderr: String::new(),
                })
            })
        }
    }

    async fn run_args(space: Option<&'static str>, terminal: Option<&str>) -> Vec<String> {
        let fake = Arc::new(FakeHc {
            space,
            calls: Mutex::new(Vec::new()),
        });
        let backend = HcBackend::new(fake.clone()).with_herdr_terminal(terminal.map(str::to_owned));
        let labels = BTreeMap::from([("project".to_owned(), "omh".to_owned())]);
        let addr = backend
            .start_lead("r1", Path::new("/tmp"), &BTreeMap::new(), &labels)
            .await
            .unwrap();
        assert_eq!(addr, "hc:t9");
        let calls = fake.calls.lock().unwrap();
        calls.iter().find(|c| c[0] == "run").unwrap().clone()
    }

    #[test]
    fn path_key_matches_oh_my_herdr() {
        // Reference values from oh-my-herdr's JS `pathKey`.
        assert_eq!(path_key("omh"), "9f2f3e33");
        assert_eq!(path_key("/a/b/旅"), "7de4e454");
    }

    #[tokio::test]
    async fn inside_the_herdr_app_a_lead_opens_in_a_lead_tab_with_room() {
        let run = run_args(Some("sp1"), Some("t1")).await;
        assert!(run.contains(&"herdr.space=sp1".to_owned()));
        assert!(run.contains(&format!("herdr.tab={}", lead_tab_id("omh", 2))));
        assert!(run.contains(&"project=omh".to_owned()));
    }

    #[tokio::test]
    async fn outside_the_herdr_app_a_lead_gets_no_tab_labels() {
        for (space, term) in [(None, Some("t1")), (Some("sp1"), None)] {
            let run = run_args(space, term).await;
            assert!(!run.iter().any(|a| a.starts_with("herdr.")), "{run:?}");
        }
    }
}
