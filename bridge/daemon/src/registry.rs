//! Dynamic project registration (`{spool_root}/{project}/project.md`) and per-project
//! loop lifecycle manager (mirror, intent, health).

use std::collections::{BTreeMap, BTreeSet};
use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::Arc;
use std::time::Duration;

use chrono::Utc;
use serde::{Deserialize, Serialize};
use spool_client::Client;
use thiserror::Error;
use tokio::sync::watch;
use tokio::task::JoinHandle;

use crate::backend::Backend;
use crate::config::{BridgeConfig, ProjectConfig};
use crate::health::HealthChecker;
use crate::intent::IntentProcessor;
use crate::intent::parse::is_valid_id;
use crate::mirror::ProjectMirror;
use crate::mirror::status::{split_frontmatter, yaml_quote};

const MIRROR_POLL_INTERVAL: Duration = Duration::from_secs(1);
const HEALTH_POLL_INTERVAL: Duration = Duration::from_secs(5);
const INITIAL_RETRY_BACKOFF: Duration = Duration::from_millis(200);
const MAX_RETRY_BACKOFF: Duration = Duration::from_secs(30);
/// How often `project.md` keys whose reconcile failed are retried.
const RECONCILE_RETRY_INTERVAL: Duration = Duration::from_secs(5);

/// Errors returned by project registry operations.
#[derive(Debug, Error)]
pub enum RegistryError {
    #[error("spool client error: {0}")]
    Spool(#[from] spool_client::Error),

    #[error("project.md YAML error: {0}")]
    Yaml(#[from] yaml_serde::Error),

    #[error("project.md is missing valid YAML frontmatter")]
    MissingFrontmatter,

    #[error("mirror initialization error: {0}")]
    Mirror(#[from] crate::mirror::MirrorError),
}

/// YAML frontmatter of `{spool_root}/{project}/project.md`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ProjectRegistration {
    pub name: String,
    #[serde(default)]
    pub requested_by: Option<String>,
    /// `pending | ok | error`
    pub state: String,
    #[serde(default)]
    pub error: Option<String>,
    #[serde(default)]
    pub repo: Option<String>,
    #[serde(default)]
    pub updated_at: String,
}

/// Parse `ProjectRegistration` frontmatter and markdown body from `project.md`.
pub fn parse_project_md(md: &str) -> Result<(ProjectRegistration, String), RegistryError> {
    let Some((yaml, body)) = split_frontmatter(md) else {
        return Err(RegistryError::MissingFrontmatter);
    };
    let reg: ProjectRegistration = yaml_serde::from_str(yaml)?;
    Ok((reg, body.to_owned()))
}

/// Render `project.md` with quote-safe YAML frontmatter and preserved markdown body.
#[must_use]
pub fn render_project_md(reg: &ProjectRegistration, body: &str) -> String {
    let opt = |v: Option<&str>| match v {
        Some(s) => yaml_quote(s),
        None => "null".to_owned(),
    };
    let mut out = String::new();
    out.push_str("---\n");
    out.push_str(&format!("name: {}\n", yaml_quote(&reg.name)));
    out.push_str(&format!(
        "requested_by: {}\n",
        opt(reg.requested_by.as_deref())
    ));
    out.push_str(&format!("state: {}\n", yaml_quote(&reg.state)));
    out.push_str(&format!("error: {}\n", opt(reg.error.as_deref())));
    out.push_str(&format!("repo: {}\n", opt(reg.repo.as_deref())));
    out.push_str(&format!("updated_at: {}\n", yaml_quote(&reg.updated_at)));
    out.push_str("---\n");
    out.push_str(body);
    out
}

/// Validate a project registration under `projects_root` per PROTOCOL.md §Project registration.
///
/// Checks in order:
/// 1. Name rule (`path_project == reg.name`, valid ID, not `.` or `..`).
/// 2. `projects_root` exists and is a directory (canonicalized).
/// 3. Candidate `<projects_root>/<name>` exists, canonicalizes strictly inside `canonical_root`,
///    and any existing `<name>-worktrees` directory also canonicalizes strictly inside `canonical_root`.
/// 4. Candidate is a git repository (`.git` exists and `git -C <repo> rev-parse --git-common-dir` exits 0).
pub fn validate_project_registration(
    projects_root: &Path,
    spool_root: &str,
    path_project: &str,
    reg: &ProjectRegistration,
) -> Result<ProjectConfig, String> {
    // 1. Name rule.
    if !is_valid_id(path_project) || !is_valid_id(&reg.name) || reg.name != path_project {
        return Err(format!(
            "invalid project name '{path_project}' or mismatch with frontmatter name '{}'",
            reg.name
        ));
    }

    // 2. Canonicalize projects_root.
    let canonical_root =
        fs::canonicalize(projects_root).map_err(|_| "projects_root is unavailable".to_owned())?;
    if !canonical_root.is_dir() {
        return Err("projects_root is not a directory".to_owned());
    }

    // 3. Candidate <projects_root>/<name> must exist and stay strictly inside canonical_root.
    let candidate = canonical_root.join(path_project);
    if !candidate.exists() {
        return Err(format!("project directory '{path_project}' does not exist"));
    }
    let canonical_repo = fs::canonicalize(&candidate)
        .map_err(|_| format!("project directory '{path_project}' cannot be resolved"))?;
    if !canonical_repo.starts_with(&canonical_root) || canonical_repo == canonical_root {
        return Err(format!(
            "project '{path_project}' path escapes projects_root"
        ));
    }
    if !canonical_repo.is_dir() {
        return Err(format!("project '{path_project}' is not a directory"));
    }

    // Check existing <name>-worktrees directory the same way.
    let worktree_root = canonical_root.join(format!("{path_project}-worktrees"));
    if worktree_root.symlink_metadata().is_ok() {
        let canonical_wt = fs::canonicalize(&worktree_root)
            .map_err(|_| format!("worktree root for '{path_project}' cannot be resolved"))?;
        if !canonical_wt.starts_with(&canonical_root) || canonical_wt == canonical_root {
            return Err(format!(
                "worktree root for '{path_project}' escapes projects_root"
            ));
        }
        if !canonical_wt.is_dir() {
            return Err(format!(
                "worktree root for '{path_project}' is not a directory"
            ));
        }
    }

    // 4. Must be a git repository.
    if !canonical_repo.join(".git").exists() {
        return Err(format!("project '{path_project}' is not a git repository"));
    }
    let git_out = Command::new("git")
        .arg("-C")
        .arg(&canonical_repo)
        .args(["rev-parse", "--git-common-dir"])
        .output()
        .map_err(|_| "failed to run git to verify repository".to_owned())?;
    if !git_out.status.success() {
        return Err(format!("project '{path_project}' is not a git repository"));
    }

    let prefix = if spool_root.is_empty() {
        path_project.to_owned()
    } else {
        format!("{spool_root}/{path_project}")
    };

    Ok(ProjectConfig {
        code: path_project.to_owned(),
        repo: canonical_repo,
        worktree_root,
        prefix,
    })
}

/// Extract `{project}` from `{spool_root}/{project}/project.md`.
#[must_use]
pub fn extract_project_md_key<'a>(spool_root: &str, key: &'a str) -> Option<&'a str> {
    let prefix = if spool_root.is_empty() {
        String::new()
    } else {
        format!("{spool_root}/")
    };
    let rest = key.strip_prefix(&prefix)?;
    let project = rest.strip_suffix("/project.md")?;
    if !project.is_empty() && !project.contains('/') {
        Some(project)
    } else {
        None
    }
}

struct RunningProject {
    config: ProjectConfig,
    shutdown_tx: watch::Sender<bool>,
    handles: Vec<JoinHandle<()>>,
}

/// Watches `{spool_root}/*/project.md`, validates registrations, and spawns/stops
/// the per-project mirror, intent, and health loops dynamically.
pub struct ProjectRegistry {
    spool_root: String,
    projects_root: PathBuf,
    state_dir: PathBuf,
    max_parallel: usize,
    max_triage_parallel: usize,
    triage_timeout: Duration,
    client: Client,
    backend: Arc<dyn Backend>,
    running: BTreeMap<String, RunningProject>,
    /// `project.md` keys whose last reconcile failed; retried until one succeeds, so a failed
    /// scan or a `pending` write whose event has passed is never lost.
    failed_keys: BTreeSet<String>,
}

impl ProjectRegistry {
    #[must_use]
    pub fn new(config: &BridgeConfig, client: Client, backend: Arc<dyn Backend>) -> Self {
        Self {
            spool_root: config.spool_root.clone(),
            projects_root: config.projects_root.clone(),
            state_dir: config.state_dir.clone(),
            max_parallel: config.max_parallel,
            max_triage_parallel: config.max_triage_parallel,
            triage_timeout: Duration::from_secs(config.triage_timeout_secs),
            client,
            backend,
            running: BTreeMap::new(),
            failed_keys: BTreeSet::new(),
        }
    }

    /// Return the sorted list of currently running project codes.
    #[must_use]
    pub fn running_projects(&self) -> Vec<String> {
        self.running.keys().cloned().collect()
    }

    fn watch_prefix(&self) -> String {
        if self.spool_root.is_empty() {
            String::new()
        } else {
            format!("{}/", self.spool_root)
        }
    }

    /// Scan all existing `{spool_root}/*/project.md` keys once and reconcile them.
    pub async fn scan_once(&mut self) -> Result<(), RegistryError> {
        let prefix = self.watch_prefix();
        let entries = self.client.list(&prefix).await?;
        for entry in entries {
            if extract_project_md_key(&self.spool_root, &entry.key).is_some() {
                self.reconcile_tracked(&entry.key).await;
            }
        }
        Ok(())
    }

    /// Reconcile `key`, remembering it for a retry if that fails.
    async fn reconcile_tracked(&mut self, key: &str) {
        match self.reconcile_project_key(key).await {
            Ok(()) => {
                self.failed_keys.remove(key);
            }
            Err(err) => {
                tracing::error!(key = %key, error = %err, "failed to reconcile project.md; will retry");
                self.failed_keys.insert(key.to_owned());
            }
        }
    }

    /// Retry every `project.md` key whose last reconcile failed.
    pub async fn retry_failed(&mut self) {
        let keys: Vec<String> = self.failed_keys.iter().cloned().collect();
        for key in keys {
            self.reconcile_tracked(&key).await;
        }
    }

    /// Number of `project.md` keys waiting for a reconcile retry.
    #[must_use]
    pub fn failed_count(&self) -> usize {
        self.failed_keys.len()
    }

    /// Reconcile a single `{spool_root}/{project}/project.md` key.
    pub async fn reconcile_project_key(&mut self, key: &str) -> Result<(), RegistryError> {
        let Some(project_name) = extract_project_md_key(&self.spool_root, key).map(str::to_owned)
        else {
            return Ok(());
        };

        let Some(doc) = self.client.get(key).await? else {
            self.stop_project(&project_name).await;
            return Ok(());
        };

        let (reg, _) = match parse_project_md(&doc.content) {
            Ok(parsed) => parsed,
            Err(err) => {
                tracing::error!(
                    key = %key,
                    error = %err,
                    "unparsable project.md; skipping without overwriting"
                );
                return Ok(());
            }
        };

        match reg.state.as_str() {
            "pending" => {
                match validate_project_registration(
                    &self.projects_root,
                    &self.spool_root,
                    &project_name,
                    &reg,
                ) {
                    Ok(proj_cfg) => {
                        let repo_str = proj_cfg.repo.to_string_lossy().into_owned();
                        let now = Utc::now().to_rfc3339();
                        let updated = self
                            .client
                            .update(key, |cur| {
                                let (mut r, body) = parse_project_md(cur?).ok()?;
                                if r.state != "pending" {
                                    return None;
                                }
                                r.state = "ok".to_owned();
                                r.repo = Some(repo_str.clone());
                                r.error = None;
                                r.updated_at = now.clone();
                                Some(render_project_md(&r, &body))
                            })
                            .await?;

                        if updated.is_some() {
                            tracing::info!(
                                project = %project_name,
                                repo = %proj_cfg.repo.display(),
                                "registered project"
                            );
                            self.ensure_running(proj_cfg).await?;
                        }
                    }
                    Err(reason) => {
                        let now = Utc::now().to_rfc3339();
                        let reason_clone = reason.clone();
                        let _ = self
                            .client
                            .update(key, |cur| {
                                let (mut r, body) = parse_project_md(cur?).ok()?;
                                if r.state != "pending" {
                                    return None;
                                }
                                r.state = "error".to_owned();
                                r.error = Some(reason_clone.clone());
                                r.repo = None;
                                r.updated_at = now.clone();
                                Some(render_project_md(&r, &body))
                            })
                            .await?;
                        tracing::warn!(
                            project = %project_name,
                            reason = %reason,
                            "rejected project registration"
                        );
                        self.stop_project(&project_name).await;
                    }
                }
            }
            "ok" => {
                match validate_project_registration(
                    &self.projects_root,
                    &self.spool_root,
                    &project_name,
                    &reg,
                ) {
                    Ok(proj_cfg) => {
                        self.ensure_running(proj_cfg).await?;
                    }
                    Err(reason) => {
                        let now = Utc::now().to_rfc3339();
                        let reason_clone = reason.clone();
                        let _ = self
                            .client
                            .update(key, |cur| {
                                let (mut r, body) = parse_project_md(cur?).ok()?;
                                if r.state != "ok" {
                                    return None;
                                }
                                r.state = "error".to_owned();
                                r.error = Some(reason_clone.clone());
                                r.repo = None;
                                r.updated_at = now.clone();
                                Some(render_project_md(&r, &body))
                            })
                            .await?;
                        tracing::warn!(
                            project = %project_name,
                            reason = %reason,
                            "previously ok project failed validation; stopping loops"
                        );
                        self.stop_project(&project_name).await;
                    }
                }
            }
            _ => {
                self.stop_project(&project_name).await;
            }
        }

        Ok(())
    }

    async fn ensure_running(&mut self, project: ProjectConfig) -> Result<(), RegistryError> {
        if let Some(existing) = self.running.get(&project.code)
            && existing.config == project
        {
            return Ok(());
        }

        self.stop_project(&project.code).await;

        let (shutdown_tx, shutdown_rx) = watch::channel(false);
        let mut handles = Vec::with_capacity(3);

        let mirror = ProjectMirror::new(project.clone(), self.client.clone(), &self.state_dir)?;
        let mut rx_m = shutdown_rx.clone();
        let code_m = project.code.clone();
        handles.push(tokio::spawn(async move {
            tracing::info!(project = %code_m, "starting omh mirror loop");
            mirror
                .run(MIRROR_POLL_INTERVAL, async move {
                    let _ = rx_m.wait_for(|&stopped| stopped).await;
                })
                .await;
        }));

        let processor = IntentProcessor::new(
            project.clone(),
            self.client.clone(),
            Arc::clone(&self.backend),
            self.max_parallel,
        )
        .with_max_triage_parallel(self.max_triage_parallel);
        let mut rx_i = shutdown_rx.clone();
        let code_i = project.code.clone();
        handles.push(tokio::spawn(async move {
            tracing::info!(project = %code_i, "starting intent loop");
            processor
                .run(async move {
                    let _ = rx_i.wait_for(|&stopped| stopped).await;
                })
                .await;
        }));

        let health = HealthChecker::new(
            project.clone(),
            self.client.clone(),
            Arc::clone(&self.backend),
        )
        .with_triage_timeout(self.triage_timeout);
        let mut rx_h = shutdown_rx;
        let code_h = project.code.clone();
        handles.push(tokio::spawn(async move {
            tracing::info!(project = %code_h, "starting health check loop");
            health
                .run(HEALTH_POLL_INTERVAL, async move {
                    let _ = rx_h.wait_for(|&stopped| stopped).await;
                })
                .await;
        }));

        self.running.insert(
            project.code.clone(),
            RunningProject {
                config: project,
                shutdown_tx,
                handles,
            },
        );
        Ok(())
    }

    async fn stop_project(&mut self, name: &str) {
        if let Some(running) = self.running.remove(name) {
            tracing::info!(project = %name, "stopping project loops");
            let _ = running.shutdown_tx.send(true);
            for handle in running.handles {
                let _ = handle.await;
            }
        }
    }

    /// Stop all running per-project loops cleanly.
    pub async fn stop_all(&mut self) {
        let names: Vec<String> = self.running.keys().cloned().collect();
        for name in names {
            self.stop_project(&name).await;
        }
    }

    /// Run the registry loop (startup scan + long-poll watch) until `shutdown` resolves.
    pub async fn run<F>(mut self, shutdown: F)
    where
        F: std::future::Future<Output = ()>,
    {
        tokio::pin!(shutdown);

        let watch_prefix = self.watch_prefix();
        let mut backoff = INITIAL_RETRY_BACKOFF;
        let mut cursor = loop {
            let startup_fut = async {
                let (_events, c) = self
                    .client
                    .events_poll(&watch_prefix, None, Duration::ZERO)
                    .await?;
                Ok::<u64, RegistryError>(c)
            };
            tokio::select! {
                res = startup_fut => {
                    match res {
                        Ok(c) => {
                            if let Err(err) = self.scan_once().await {
                                tracing::error!(error = %err, "initial project registry scan failed; retrying");
                            } else {
                                break Some(c);
                            }
                        }
                        Err(err) => {
                            tracing::error!(error = %err, "failed to capture registry event cursor; retrying");
                        }
                    }
                }
                () = &mut shutdown => {
                    self.stop_all().await;
                    return;
                }
            }

            tokio::select! {
                () = tokio::time::sleep(backoff) => {
                    backoff = backoff.saturating_mul(2).min(MAX_RETRY_BACKOFF);
                }
                () = &mut shutdown => {
                    self.stop_all().await;
                    return;
                }
            }
        };

        let mut reconnect_backoff = INITIAL_RETRY_BACKOFF;
        let mut retry_at = tokio::time::Instant::now() + RECONCILE_RETRY_INTERVAL;
        loop {
            let mut stream = self.client.watch(watch_prefix.clone(), cursor);
            loop {
                tokio::select! {
                    ev = stream.next() => {
                        match ev {
                            Ok(event) => {
                                reconnect_backoff = INITIAL_RETRY_BACKOFF;
                                cursor = Some(cursor.map_or(event.seq, |c| c.max(event.seq)));
                                if extract_project_md_key(&self.spool_root, &event.key).is_some() {
                                    self.reconcile_tracked(&event.key).await;
                                }
                            }
                            Err(err) => {
                                if let Some(c) = stream.cursor() {
                                    cursor = Some(cursor.map_or(c, |prev| prev.max(c)));
                                }
                                tracing::error!(
                                    error = %err,
                                    backoff_ms = reconnect_backoff.as_millis(),
                                    "registry event stream error; reconnecting"
                                );
                                break;
                            }
                        }
                    }
                    () = tokio::time::sleep_until(retry_at), if !self.failed_keys.is_empty() => {
                        self.retry_failed().await;
                        retry_at = tokio::time::Instant::now() + RECONCILE_RETRY_INTERVAL;
                    }
                    () = &mut shutdown => {
                        tracing::info!("registry shutting down, stopping all project loops");
                        self.stop_all().await;
                        return;
                    }
                }
            }

            tokio::select! {
                () = tokio::time::sleep(reconnect_backoff) => {
                    reconnect_backoff = reconnect_backoff.saturating_mul(2).min(MAX_RETRY_BACKOFF);
                }
                () = &mut shutdown => {
                    self.stop_all().await;
                    return;
                }
            }
        }
    }
}
