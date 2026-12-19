//! `herdr` app CLI lead backend.

use std::collections::BTreeMap;
use std::future::Future;
use std::path::Path;
use std::pin::Pin;
use std::sync::Arc;
use std::time::Duration;

use serde_json::Value;

use crate::backend::runner::CommandRunner;
use crate::backend::{Backend, BackendError, LeadState, LeadStatus};

/// `herdr` CLI backend (panes addressed as e.g. `w1:p2`).
pub struct HerdrBackend {
    runner: Arc<dyn CommandRunner>,
}

impl HerdrBackend {
    #[must_use]
    pub fn new(runner: Arc<dyn CommandRunner>) -> Self {
        Self { runner }
    }

    async fn herdr_json(&self, args: &[String]) -> Result<Value, BackendError> {
        let out = self.runner.run("herdr", args).await?;
        let trimmed = out.stdout.trim();
        if out.status != 0 {
            let err_text = if !out.stderr.trim().is_empty() {
                out.stderr.trim()
            } else {
                trimmed
            };
            if let Ok(val) = serde_json::from_str::<Value>(err_text)
                && let Some(err) = val.get("error").and_then(Value::as_object)
            {
                let code = err.get("code").and_then(Value::as_str).unwrap_or("");
                let msg = err
                    .get("message")
                    .and_then(Value::as_str)
                    .unwrap_or(err_text)
                    .to_owned();
                if matches!(code, "agent_not_found" | "pane_not_found" | "not_found") {
                    return Err(BackendError::NotFound(msg));
                }
                if code == "agent_blocked" {
                    return Err(BackendError::Blocked(msg));
                }
                return Err(BackendError::Cli(format!("herdr: {msg}")));
            }
            return Err(BackendError::Cli(if err_text.is_empty() {
                format!("herdr exited with status {}", out.status)
            } else {
                err_text.to_owned()
            }));
        }

        if trimmed.is_empty() {
            return Ok(Value::Object(Default::default()));
        }
        Ok(
            serde_json::from_str(trimmed)
                .unwrap_or_else(|_| serde_json::json!({ "text": trimmed })),
        )
    }
}

fn sanitize_herdr_agent_name(name: &str) -> String {
    let mut out = String::from("omh-");
    for ch in name.chars() {
        if out.len() >= 32 {
            break;
        }
        let lower = ch.to_ascii_lowercase();
        if lower.is_ascii_alphanumeric() || lower == '-' || lower == '_' {
            out.push(lower);
        } else {
            out.push('-');
        }
    }
    out
}

impl Backend for HerdrBackend {
    fn name(&self) -> &'static str {
        "herdr"
    }

    fn start_lead<'a>(
        &'a self,
        name: &'a str,
        cwd: &'a Path,
        env: &'a BTreeMap<String, String>,
        _labels: &'a BTreeMap<String, String>,
    ) -> Pin<Box<dyn Future<Output = Result<String, BackendError>> + Send + 'a>> {
        Box::pin(async move {
            let agent_name = sanitize_herdr_agent_name(name);

            let mut ws_args = vec![
                "workspace".to_owned(),
                "create".to_owned(),
                "--cwd".to_owned(),
                cwd.to_string_lossy().into_owned(),
                "--label".to_owned(),
                agent_name.clone(),
            ];
            for (k, v) in env {
                ws_args.push("--env".to_owned());
                ws_args.push(format!("{k}={v}"));
            }
            let ws_json = self.herdr_json(&ws_args).await?;
            let pane_id = ws_json
                .get("result")
                .and_then(|r| r.get("root_pane"))
                .and_then(|p| p.get("pane_id"))
                .and_then(Value::as_str)
                .ok_or_else(|| {
                    BackendError::Cli(format!(
                        "herdr workspace create returned no pane_id: {ws_json}"
                    ))
                })?
                .to_owned();

            let start_args = vec![
                "agent".to_owned(),
                "start".to_owned(),
                agent_name,
                "--kind".to_owned(),
                "claude".to_owned(),
                "--pane".to_owned(),
                pane_id.clone(),
            ];
            self.herdr_json(&start_args).await?;
            Ok(pane_id)
        })
    }

    fn wait_ready<'a>(
        &'a self,
        addr: &'a str,
        timeout: Duration,
    ) -> Pin<Box<dyn Future<Output = Result<(), BackendError>> + Send + 'a>> {
        Box::pin(async move {
            let ms = timeout.as_millis().to_string();
            let args = vec![
                "agent".to_owned(),
                "wait".to_owned(),
                addr.to_owned(),
                "--until".to_owned(),
                "idle".to_owned(),
                "--until".to_owned(),
                "done".to_owned(),
                "--until".to_owned(),
                "blocked".to_owned(),
                "--timeout".to_owned(),
                ms,
            ];
            self.herdr_json(&args).await?;
            match self.status(addr).await? {
                LeadStatus::Alive(LeadState::Blocked) => {
                    Err(BackendError::Blocked(addr.to_owned()))
                }
                LeadStatus::Gone => Err(BackendError::NotFound(addr.to_owned())),
                LeadStatus::Alive(_) => Ok(()),
            }
        })
    }

    fn send<'a>(
        &'a self,
        addr: &'a str,
        text: &'a str,
    ) -> Pin<Box<dyn Future<Output = Result<(), BackendError>> + Send + 'a>> {
        Box::pin(async move {
            let args = vec![
                "agent".to_owned(),
                "prompt".to_owned(),
                addr.to_owned(),
                text.to_owned(),
            ];
            self.herdr_json(&args).await?;
            Ok(())
        })
    }

    fn status<'a>(
        &'a self,
        addr: &'a str,
    ) -> Pin<Box<dyn Future<Output = Result<LeadStatus, BackendError>> + Send + 'a>> {
        Box::pin(async move {
            let args = vec!["agent".to_owned(), "get".to_owned(), addr.to_owned()];
            match self.herdr_json(&args).await {
                Ok(json) => {
                    let agent = json.get("result").and_then(|r| r.get("agent"));
                    let st = agent
                        .and_then(|a| a.get("agent_status").or_else(|| a.get("status")))
                        .and_then(Value::as_str);
                    let state = match st {
                        Some("idle") => LeadState::Idle,
                        Some("working") => LeadState::Working,
                        Some("blocked") => LeadState::Blocked,
                        Some("done") => LeadState::Done,
                        _ => LeadState::Unknown,
                    };
                    Ok(LeadStatus::Alive(state))
                }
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
            let args = vec!["pane".to_owned(), "close".to_owned(), addr.to_owned()];
            match self.herdr_json(&args).await {
                Ok(_) | Err(BackendError::NotFound(_)) => Ok(()),
                Err(err) => Err(err),
            }
        })
    }

    fn find<'a>(
        &'a self,
        labels: &'a BTreeMap<String, String>,
    ) -> Pin<Box<dyn Future<Output = Result<Vec<String>, BackendError>> + Send + 'a>> {
        Box::pin(async move {
            let args = vec!["agent".to_owned(), "list".to_owned()];
            let json = self.herdr_json(&args).await?;
            let expected_name = labels
                .get("run")
                .or_else(|| labels.get("batch"))
                .map(|v| sanitize_herdr_agent_name(v));

            let agents = json
                .get("result")
                .and_then(|r| r.get("agents"))
                .and_then(Value::as_array)
                .cloned()
                .unwrap_or_default();

            let mut out = Vec::new();
            for agent in agents {
                let name = agent.get("name").and_then(Value::as_str).unwrap_or("");
                let matches = match &expected_name {
                    Some(target) => name == target,
                    None => name.starts_with("omh-"),
                };
                if matches && let Some(pane) = agent.get("pane_id").and_then(Value::as_str) {
                    out.push(pane.to_owned());
                }
            }
            Ok(out)
        })
    }
}
