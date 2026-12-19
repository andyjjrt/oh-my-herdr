//! YAML configuration loading and validation for `omh-bridge`.

use std::collections::BTreeMap;
use std::fmt;
use std::fs;
use std::path::{Path, PathBuf};

use serde::Deserialize;
use thiserror::Error;

use crate::backend::runner::{default_child_env_allow, is_env_allowed};

/// Default maximum number of parallel execution leads.
pub const DEFAULT_MAX_PARALLEL: usize = 2;

fn default_max_parallel() -> usize {
    DEFAULT_MAX_PARALLEL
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

fn default_lead_command() -> Vec<String> {
    vec!["claude".to_owned()]
}

#[derive(Debug, Deserialize)]
struct RawConfig {
    spool_url: String,
    #[serde(default)]
    token_env: Option<String>,
    #[serde(default)]
    token_file: Option<PathBuf>,
    #[serde(default)]
    backend: BackendKind,
    #[serde(default = "default_max_parallel")]
    max_parallel: usize,
    #[serde(default = "default_child_env_allow")]
    child_env_allow: Vec<String>,
    #[serde(default = "default_lead_command")]
    lead_command: Vec<String>,
    projects: BTreeMap<String, RawProjectConfig>,
    state_dir: PathBuf,
}

#[derive(Debug, Deserialize)]
struct RawProjectConfig {
    repo: PathBuf,
    worktree_root: PathBuf,
    #[serde(default)]
    prefix: Option<String>,
}

/// Validated per-project configuration.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ProjectConfig {
    pub code: String,
    pub repo: PathBuf,
    pub worktree_root: PathBuf,
    /// Spool key prefix without leading or trailing `/`.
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
    pub backend: BackendKind,
    pub max_parallel: usize,
    /// Allowlist of environment variable names (or `PREFIX*` globs) forwarded to
    /// child CLI processes after `env_clear()`.
    pub child_env_allow: Vec<String>,
    /// Program (and arguments) the hc backend runs as a lead. Defaults to `["claude"]`;
    /// tests point it at a fake lead that speaks the `.omh/` contract.
    pub lead_command: Vec<String>,
    pub projects: BTreeMap<String, ProjectConfig>,
    pub state_dir: PathBuf,
}

impl fmt::Debug for BridgeConfig {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("BridgeConfig")
            .field("spool_url", &self.spool_url)
            .field("token", &"<redacted>")
            .field("backend", &self.backend)
            .field("max_parallel", &self.max_parallel)
            .field("child_env_allow", &self.child_env_allow)
            .field("lead_command", &self.lead_command)
            .field("projects", &self.projects)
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
        if raw.projects.is_empty() {
            return Err(ConfigError::Validation(
                "projects map must not be empty".into(),
            ));
        }

        let mut projects = BTreeMap::new();
        for (code, p) in raw.projects {
            if code.trim().is_empty() {
                return Err(ConfigError::Validation(
                    "project code must not be empty".into(),
                ));
            }
            if p.repo.as_os_str().is_empty() {
                return Err(ConfigError::Validation(format!(
                    "project '{code}' repo must not be empty"
                )));
            }
            if p.worktree_root.as_os_str().is_empty() {
                return Err(ConfigError::Validation(format!(
                    "project '{code}' worktree_root must not be empty"
                )));
            }
            let prefix = p
                .prefix
                .unwrap_or_else(|| code.clone())
                .trim_matches('/')
                .to_owned();
            projects.insert(
                code.clone(),
                ProjectConfig {
                    code,
                    repo: p.repo,
                    worktree_root: p.worktree_root,
                    prefix,
                },
            );
        }

        Ok(Self {
            spool_url,
            token,
            backend: raw.backend,
            max_parallel: raw.max_parallel,
            child_env_allow,
            lead_command: raw.lead_command,
            projects,
            state_dir: raw.state_dir,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::NamedTempFile;

    #[test]
    fn loads_config_with_token_file_and_defaults() {
        let mut tok = NamedTempFile::new().unwrap();
        std::io::Write::write_all(&mut tok, b"my-secret-token\n").unwrap();

        let yaml = format!(
            r#"
spool_url: http://127.0.0.1:8787/
token_file: {}
state_dir: /tmp/bridge-state
projects:
  omh:
    repo: /tmp/repo
    worktree_root: /tmp/wt
"#,
            tok.path().display()
        );

        let cfg = BridgeConfig::from_yaml_str(&yaml).unwrap();
        assert_eq!(cfg.spool_url, "http://127.0.0.1:8787");
        assert_eq!(cfg.token, "my-secret-token");
        assert_eq!(cfg.backend, BackendKind::Auto);
        assert_eq!(cfg.max_parallel, DEFAULT_MAX_PARALLEL);
        assert_eq!(cfg.child_env_allow, default_child_env_allow());
        assert_eq!(cfg.projects["omh"].prefix, "omh");
        assert!(!format!("{cfg:?}").contains("my-secret-token"));
    }

    #[test]
    fn custom_child_env_allow_and_validation() {
        let mut tok = NamedTempFile::new().unwrap();
        std::io::Write::write_all(&mut tok, b"tok\n").unwrap();

        let custom_yaml = format!(
            r#"
spool_url: http://127.0.0.1:8787
token_file: {}
state_dir: /tmp/bridge-state
child_env_allow:
  - " PATH "
  - "  HC_*  "
projects:
  omh:
    repo: /tmp/repo
    worktree_root: /tmp/wt
"#,
            tok.path().display()
        );
        let cfg = BridgeConfig::from_yaml_str(&custom_yaml).unwrap();
        assert_eq!(cfg.child_env_allow, vec!["PATH", "HC_*"]);
        assert_eq!(cfg.lead_command, vec!["claude"]);

        let fake = custom_yaml.replace(
            "projects:",
            "lead_command: [python3, -I, fake_lead.py]\nprojects:",
        );
        let cfg = BridgeConfig::from_yaml_str(&fake).unwrap();
        assert_eq!(cfg.lead_command, vec!["python3", "-I", "fake_lead.py"]);
        for bad in ["lead_command: []", "lead_command: [\"  \"]"] {
            let yaml = custom_yaml.replace("projects:", &format!("{bad}\nprojects:"));
            assert!(
                matches!(
                    BridgeConfig::from_yaml_str(&yaml),
                    Err(ConfigError::Validation(_))
                ),
                "{bad} must be rejected"
            );
        }
        assert!(default_child_env_allow().contains(&"OMH_DIR".to_owned()));
        assert!(default_child_env_allow().contains(&"CLAUDE_CONFIG_DIR".to_owned()));

        let wildcard_yaml = format!(
            r#"
spool_url: http://127.0.0.1:8787
token_file: {}
state_dir: /tmp/bridge-state
child_env_allow:
  - "*"
projects:
  omh:
    repo: /tmp/repo
    worktree_root: /tmp/wt
"#,
            tok.path().display()
        );
        assert!(matches!(
            BridgeConfig::from_yaml_str(&wildcard_yaml),
            Err(ConfigError::Validation(_))
        ));

        // PATH is set in the test environment; using it as token_env while it is
        // in child_env_allow must be rejected.
        let overlapping_yaml = r#"
spool_url: http://127.0.0.1:8787
token_env: PATH
state_dir: /tmp/bridge-state
projects:
  omh:
    repo: /tmp/repo
    worktree_root: /tmp/wt
"#;
        assert!(matches!(
            BridgeConfig::from_yaml_str(overlapping_yaml),
            Err(ConfigError::Validation(_))
        ));
    }

    #[test]
    fn rejects_invalid_configs() {
        let missing_tok = r#"
spool_url: http://127.0.0.1:8787
state_dir: /tmp/state
projects:
  a:
    repo: /tmp/r
    worktree_root: /tmp/w
"#;
        assert!(matches!(
            BridgeConfig::from_yaml_str(missing_tok),
            Err(ConfigError::Validation(_))
        ));
    }
}
