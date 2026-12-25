//! YAML configuration loading and validation for `omh-bridge` (v2).

use std::fmt;
use std::fs;
use std::path::{Path, PathBuf};

use serde::Deserialize;
use thiserror::Error;

use crate::backend::runner::{default_child_env_allow, is_env_allowed};
use crate::intent::parse::is_valid_id;

/// Default maximum number of parallel execution leads.
pub const DEFAULT_MAX_PARALLEL: usize = 2;

/// Default maximum number of parallel disposable triage/revise leads.
pub const DEFAULT_MAX_TRIAGE_PARALLEL: usize = 2;

/// Default execution timeout (in seconds) for disposable triage/revise leads (15 minutes).
pub const DEFAULT_TRIAGE_TIMEOUT_SECS: u64 = 900;

/// Default spool root prefix.
pub const DEFAULT_SPOOL_ROOT: &str = "omh";

fn default_max_parallel() -> usize {
    DEFAULT_MAX_PARALLEL
}

fn default_max_triage_parallel() -> usize {
    DEFAULT_MAX_TRIAGE_PARALLEL
}

fn default_triage_timeout_secs() -> u64 {
    DEFAULT_TRIAGE_TIMEOUT_SECS
}

fn default_spool_root() -> String {
    DEFAULT_SPOOL_ROOT.to_owned()
}

fn default_lead_command() -> Vec<String> {
    vec!["claude".to_owned()]
}

/// Lead process backend selection.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum BackendKind {
    #[default]
    Auto,
    Herdr,
    Hc,
}

/// Errors returned when loading or validating [`BridgeConfig`].
#[derive(Debug, Error)]
pub enum ConfigError {
    #[error("failed to read config file {path}: {source}")]
    Read {
        path: PathBuf,
        source: std::io::Error,
    },

    #[error("failed to parse YAML config: {0}")]
    Parse(#[from] yaml_serde::Error),

    #[error("invalid configuration: {0}")]
    Validation(String),
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct RawConfig {
    spool_url: String,
    #[serde(default)]
    token_env: Option<String>,
    #[serde(default)]
    token_file: Option<PathBuf>,
    #[serde(default = "default_spool_root")]
    spool_root: String,
    projects_root: PathBuf,
    #[serde(default)]
    backend: BackendKind,
    #[serde(default = "default_max_parallel")]
    max_parallel: usize,
    #[serde(default = "default_max_triage_parallel")]
    max_triage_parallel: usize,
    #[serde(default = "default_triage_timeout_secs")]
    triage_timeout_secs: u64,
    #[serde(default = "default_child_env_allow")]
    child_env_allow: Vec<String>,
    #[serde(default = "default_lead_command")]
    lead_command: Vec<String>,
    state_dir: PathBuf,
}

/// Validate a `spool_root` prefix (single or multi-level, e.g. `omh` or `omh/v2`).
///
/// Must not be empty, start/end with `/`, contain `//`, or contain any segment
/// that is not a valid ID (including `.` and `..`).
#[must_use]
pub fn is_valid_spool_root(root: &str) -> bool {
    if root.is_empty() || root.starts_with('/') || root.ends_with('/') || root.contains("//") {
        return false;
    }
    root.split('/').all(is_valid_id)
}

/// Validated per-project configuration (constructed dynamically by [`crate::registry::ProjectRegistry`]).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ProjectConfig {
    pub code: String,
    pub repo: PathBuf,
    pub worktree_root: PathBuf,
    /// Spool key prefix without leading or trailing `/` (e.g. `omh/my-project`).
    pub prefix: String,
}

impl ProjectConfig {
    /// Build a spool key under this project's prefix.
    #[must_use]
    pub fn key(&self, rel: &str) -> String {
        let rel = rel.trim_start_matches('/');
        if self.prefix.is_empty() {
            rel.to_owned()
        } else if rel.is_empty() {
            self.prefix.clone()
        } else {
            format!("{}/{rel}", self.prefix)
        }
    }
}

/// Validated runtime configuration for `omh-bridge`.
#[derive(Clone)]
pub struct BridgeConfig {
    pub spool_url: String,
    pub token: String,
    /// Validated spool root prefix (default `"omh"`).
    pub spool_root: String,
    /// Canonicalized directory under which registered projects live.
    pub projects_root: PathBuf,
    pub backend: BackendKind,
    pub max_parallel: usize,
    pub max_triage_parallel: usize,
    pub triage_timeout_secs: u64,
    /// Allowlist of environment variable names (or `PREFIX*` globs) forwarded to
    /// child CLI processes after `env_clear()`.
    pub child_env_allow: Vec<String>,
    /// Program (and arguments) the hc backend runs as a lead. Defaults to `["claude"]`;
    /// tests point it at a fake lead that speaks the `.omh/` contract.
    pub lead_command: Vec<String>,
    pub state_dir: PathBuf,
}

impl fmt::Debug for BridgeConfig {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("BridgeConfig")
            .field("spool_url", &self.spool_url)
            .field("token", &"<redacted>")
            .field("spool_root", &self.spool_root)
            .field("projects_root", &self.projects_root)
            .field("backend", &self.backend)
            .field("max_parallel", &self.max_parallel)
            .field("max_triage_parallel", &self.max_triage_parallel)
            .field("triage_timeout_secs", &self.triage_timeout_secs)
            .field("child_env_allow", &self.child_env_allow)
            .field("lead_command", &self.lead_command)
            .field("state_dir", &self.state_dir)
            .finish()
    }
}

impl BridgeConfig {
    /// Load and validate configuration from a YAML file.
    pub fn load(path: impl AsRef<Path>) -> Result<Self, ConfigError> {
        let path = path.as_ref();
        let raw = fs::read_to_string(path).map_err(|source| ConfigError::Read {
            path: path.to_path_buf(),
            source,
        })?;
        Self::from_yaml_str(&raw)
    }

    /// Parse and validate configuration from a YAML string.
    pub fn from_yaml_str(yaml: &str) -> Result<Self, ConfigError> {
        let raw: RawConfig = yaml_serde::from_str(yaml)?;
        Self::from_raw(raw)
    }

    fn from_raw(raw: RawConfig) -> Result<Self, ConfigError> {
        let spool_url = raw.spool_url.trim().trim_end_matches('/').to_owned();
        if !(spool_url.starts_with("http://") || spool_url.starts_with("https://")) {
            return Err(ConfigError::Validation(
                "spool_url must start with http:// or https://".into(),
            ));
        }

        let spool_root = raw.spool_root.trim().to_owned();
        if !is_valid_spool_root(&spool_root) {
            return Err(ConfigError::Validation(format!(
                "invalid spool_root '{spool_root}': must be non-empty, without leading/trailing '/', '//', or '..'"
            )));
        }

        if raw.projects_root.as_os_str().is_empty() {
            return Err(ConfigError::Validation(
                "projects_root must not be empty".into(),
            ));
        }
        let projects_root = fs::canonicalize(&raw.projects_root).map_err(|e| {
            ConfigError::Validation(format!(
                "projects_root '{}' cannot be resolved: {e}",
                raw.projects_root.display()
            ))
        })?;
        if !projects_root.is_dir() {
            return Err(ConfigError::Validation(format!(
                "projects_root '{}' is not a directory",
                projects_root.display()
            )));
        }

        let mut child_env_allow = Vec::with_capacity(raw.child_env_allow.len());
        for entry in &raw.child_env_allow {
            let trimmed = entry.trim();
            if trimmed.is_empty() || trimmed == "*" {
                return Err(ConfigError::Validation(format!(
                    "invalid child_env_allow entry '{entry}': must be non-empty and not '*'"
                )));
            }
            child_env_allow.push(trimmed.to_owned());
        }

        let (token, token_env_name) = match (raw.token_env, raw.token_file) {
            (Some(var), None) => {
                if var.trim().is_empty() {
                    return Err(ConfigError::Validation(
                        "token_env must not be empty".into(),
                    ));
                }
                let val = std::env::var(&var).map_err(|_| {
                    ConfigError::Validation(format!(
                        "token_env references unset environment variable '{var}'"
                    ))
                })?;
                let trimmed = val.trim().to_owned();
                if trimmed.is_empty() {
                    return Err(ConfigError::Validation(format!(
                        "environment variable '{var}' is empty"
                    )));
                }
                (trimmed, Some(var))
            }
            (None, Some(file)) => {
                let val = fs::read_to_string(&file).map_err(|e| {
                    ConfigError::Validation(format!(
                        "failed to read token_file '{}': {e}",
                        file.display()
                    ))
                })?;
                let trimmed = val.trim().to_owned();
                if trimmed.is_empty() {
                    return Err(ConfigError::Validation(format!(
                        "token_file '{}' is empty",
                        file.display()
                    )));
                }
                (trimmed, None)
            }
            (Some(_), Some(_)) => {
                return Err(ConfigError::Validation(
                    "specify only one of token_env or token_file".into(),
                ));
            }
            (None, None) => {
                return Err(ConfigError::Validation(
                    "must specify either token_env or token_file".into(),
                ));
            }
        };

        if let Some(ref var) = token_env_name
            && is_env_allowed(var, &child_env_allow)
        {
            return Err(ConfigError::Validation(format!(
                "token_env '{var}' must not match child_env_allow"
            )));
        }

        if raw.max_parallel == 0 {
            return Err(ConfigError::Validation(
                "max_parallel must be greater than 0".into(),
            ));
        }
        if raw.max_triage_parallel == 0 {
            return Err(ConfigError::Validation(
                "max_triage_parallel must be greater than 0".into(),
            ));
        }
        if raw.triage_timeout_secs == 0 {
            return Err(ConfigError::Validation(
                "triage_timeout_secs must be greater than 0".into(),
            ));
        }
        if raw.state_dir.as_os_str().is_empty() {
            return Err(ConfigError::Validation(
                "state_dir must not be empty".into(),
            ));
        }
        if raw.lead_command.first().is_none_or(|c| c.trim().is_empty()) {
            return Err(ConfigError::Validation(
                "lead_command must name a program".into(),
            ));
        }

        Ok(Self {
            spool_url,
            token,
            spool_root,
            projects_root,
            backend: raw.backend,
            max_parallel: raw.max_parallel,
            max_triage_parallel: raw.max_triage_parallel,
            triage_timeout_secs: raw.triage_timeout_secs,
            child_env_allow,
            lead_command: raw.lead_command,
            state_dir: raw.state_dir,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::{NamedTempFile, TempDir};

    #[test]
    fn loads_v2_config_with_defaults() {
        let mut tok = NamedTempFile::new().unwrap();
        std::io::Write::write_all(&mut tok, b"my-secret-token\n").unwrap();
        let projects_root = TempDir::new().unwrap();

        let yaml = format!(
            r#"
spool_url: http://127.0.0.1:8787/
token_file: {}
projects_root: {}
state_dir: ./state
"#,
            tok.path().display(),
            projects_root.path().display()
        );

        let cfg = BridgeConfig::from_yaml_str(&yaml).unwrap();
        assert_eq!(cfg.spool_url, "http://127.0.0.1:8787");
        assert_eq!(cfg.token, "my-secret-token");
        assert_eq!(cfg.spool_root, DEFAULT_SPOOL_ROOT);
        assert_eq!(
            cfg.projects_root,
            fs::canonicalize(projects_root.path()).unwrap()
        );
        assert_eq!(cfg.backend, BackendKind::Auto);
        assert_eq!(cfg.max_parallel, DEFAULT_MAX_PARALLEL);
        assert_eq!(cfg.max_triage_parallel, DEFAULT_MAX_TRIAGE_PARALLEL);
        assert_eq!(cfg.triage_timeout_secs, DEFAULT_TRIAGE_TIMEOUT_SECS);
        assert_eq!(cfg.child_env_allow, default_child_env_allow());
        assert!(!format!("{cfg:?}").contains("my-secret-token"));
    }

    #[test]
    fn validates_spool_root_and_rejects_v1_projects_field() {
        let mut tok = NamedTempFile::new().unwrap();
        std::io::Write::write_all(&mut tok, b"tok\n").unwrap();
        let projects_root = TempDir::new().unwrap();

        let ok_multi = format!(
            r#"
spool_url: http://127.0.0.1:8787
token_file: {}
spool_root: omh/v2
projects_root: {}
max_triage_parallel: 3
triage_timeout_secs: 600
state_dir: ./state
"#,
            tok.path().display(),
            projects_root.path().display()
        );
        let cfg = BridgeConfig::from_yaml_str(&ok_multi).unwrap();
        assert_eq!(cfg.spool_root, "omh/v2");
        assert_eq!(cfg.max_triage_parallel, 3);
        assert_eq!(cfg.triage_timeout_secs, 600);

        for bad_root in ["", "/", "/omh", "omh/", "omh//v2", "omh/../v2", "..", "."] {
            assert!(
                !is_valid_spool_root(bad_root),
                "expected '{bad_root}' to be rejected"
            );
        }

        // Legacy v1 `projects:` field must be rejected.
        let v1_yaml = format!(
            r#"
spool_url: http://127.0.0.1:8787
token_file: {}
projects_root: {}
state_dir: ./state
projects:
  omh:
    repo: /x
    worktree_root: /y
"#,
            tok.path().display(),
            projects_root.path().display()
        );
        assert!(BridgeConfig::from_yaml_str(&v1_yaml).is_err());
    }

    #[test]
    fn custom_child_env_allow_and_validation() {
        let mut tok = NamedTempFile::new().unwrap();
        std::io::Write::write_all(&mut tok, b"tok\n").unwrap();
        let projects_root = TempDir::new().unwrap();

        let custom_yaml = format!(
            r#"
spool_url: http://127.0.0.1:8787
token_file: {}
projects_root: {}
state_dir: ./state
child_env_allow:
  - " PATH "
  - "  HC_*  "
"#,
            tok.path().display(),
            projects_root.path().display()
        );
        let cfg = BridgeConfig::from_yaml_str(&custom_yaml).unwrap();
        assert_eq!(cfg.child_env_allow, vec!["PATH", "HC_*"]);
        assert_eq!(cfg.lead_command, vec!["claude"]);

        let fake = format!("{custom_yaml}lead_command: [python3, -I, fake_lead.py]\n");
        let cfg = BridgeConfig::from_yaml_str(&fake).unwrap();
        assert_eq!(cfg.lead_command, vec!["python3", "-I", "fake_lead.py"]);
        for bad in ["lead_command: []", "lead_command: [\"  \"]"] {
            let yaml = format!("{custom_yaml}{bad}\n");
            assert!(
                matches!(
                    BridgeConfig::from_yaml_str(&yaml),
                    Err(ConfigError::Validation(_))
                ),
                "{bad} must be rejected"
            );
        }

        let wildcard_yaml = format!(
            r#"
spool_url: http://127.0.0.1:8787
token_file: {}
projects_root: {}
state_dir: ./state
child_env_allow:
  - "*"
"#,
            tok.path().display(),
            projects_root.path().display()
        );
        assert!(matches!(
            BridgeConfig::from_yaml_str(&wildcard_yaml),
            Err(ConfigError::Validation(_))
        ));

        let overlapping_yaml = format!(
            r#"
spool_url: http://127.0.0.1:8787
token_env: PATH
projects_root: {}
state_dir: ./state
"#,
            projects_root.path().display()
        );
        assert!(matches!(
            BridgeConfig::from_yaml_str(&overlapping_yaml),
            Err(ConfigError::Validation(_))
        ));
    }

    #[test]
    fn rejects_missing_or_non_dir_projects_root() {
        let mut tok = NamedTempFile::new().unwrap();
        std::io::Write::write_all(&mut tok, b"tok\n").unwrap();
        let not_a_dir = NamedTempFile::new().unwrap();

        let file_as_root = format!(
            r#"
spool_url: http://127.0.0.1:8787
token_file: {}
projects_root: {}
state_dir: ./state
"#,
            tok.path().display(),
            not_a_dir.path().display()
        );
        assert!(matches!(
            BridgeConfig::from_yaml_str(&file_as_root),
            Err(ConfigError::Validation(_))
        ));
    }
}
