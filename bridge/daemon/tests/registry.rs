use std::collections::BTreeMap;
use std::fs;
use std::future::Future;
use std::net::SocketAddr;
use std::path::Path;
use std::pin::Pin;
use std::process::Command;
use std::sync::Arc;
use std::time::Duration;

use omh_bridge::backend::{Backend, BackendError, LeadStatus};
use omh_bridge::config::{BackendKind, BridgeConfig};
use omh_bridge::registry::{
    ProjectRegistration, ProjectRegistry, parse_project_md, render_project_md,
    validate_project_registration,
};
use spool::config::{Config, ResolvedToken, default_allowed_hosts};
use spool::http::{AppState, router};
use spool::store::Store;
use spool_client::{Client, Precondition};
use tempfile::TempDir;
use tokio::net::TcpListener;

const TOKEN: &str = "tok-registry-test";

struct TestServer {
    base_url: String,
    _dir: TempDir,
    _handle: tokio::task::JoinHandle<()>,
}

async fn spawn_spool() -> TestServer {
    let dir = TempDir::new().unwrap();
    let config = Arc::new(Config {
        data_dir: dir.path().to_path_buf(),
        bind: "127.0.0.1:0".into(),
        allowed_hosts: default_allowed_hosts(),
        max_body_bytes: 16 * 1024 * 1024,
        ui: false,
        tokens: vec![ResolvedToken {
            name: "bridge".into(),
            secret: TOKEN.into(),
            read: vec!["".into()],
            write: vec!["".into()],
        }],
    });
    let store = Store::open(dir.path()).unwrap();
    let app = router(AppState { store, config });

    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr: SocketAddr = listener.local_addr().unwrap();
    let handle = tokio::spawn(async move {
        let _ = axum::serve(listener, app).await;
    });

    TestServer {
        base_url: format!("http://{addr}"),
        _dir: dir,
        _handle: handle,
    }
}

struct NoopBackend;

impl Backend for NoopBackend {
    fn name(&self) -> &'static str {
        "noop"
    }

    fn start_lead<'a>(
        &'a self,
        _name: &'a str,
        _cwd: &'a Path,
        _env: &'a BTreeMap<String, String>,
        _labels: &'a BTreeMap<String, String>,
    ) -> Pin<Box<dyn Future<Output = Result<String, BackendError>> + Send + 'a>> {
        Box::pin(async { Ok("hc:noop".into()) })
    }

    fn wait_ready<'a>(
        &'a self,
        _addr: &'a str,
        _timeout: Duration,
    ) -> Pin<Box<dyn Future<Output = Result<(), BackendError>> + Send + 'a>> {
        Box::pin(async { Ok(()) })
    }

    fn send<'a>(
        &'a self,
        _addr: &'a str,
        _text: &'a str,
    ) -> Pin<Box<dyn Future<Output = Result<(), BackendError>> + Send + 'a>> {
        Box::pin(async { Ok(()) })
    }

    fn status<'a>(
        &'a self,
        _addr: &'a str,
    ) -> Pin<Box<dyn Future<Output = Result<LeadStatus, BackendError>> + Send + 'a>> {
        Box::pin(async { Ok(LeadStatus::Gone) })
    }

    fn close<'a>(
        &'a self,
        _addr: &'a str,
    ) -> Pin<Box<dyn Future<Output = Result<(), BackendError>> + Send + 'a>> {
        Box::pin(async { Ok(()) })
    }

    fn find<'a>(
        &'a self,
        _labels: &'a BTreeMap<String, String>,
    ) -> Pin<Box<dyn Future<Output = Result<Vec<String>, BackendError>> + Send + 'a>> {
        Box::pin(async { Ok(Vec::new()) })
    }
}

fn init_git_repo(dir: &Path) {
    fs::create_dir_all(dir).unwrap();
    let run = |args: &[&str]| {
        let out = Command::new("git")
            .arg("-C")
            .arg(dir)
            .args(args)
            .output()
            .unwrap();
        assert!(
            out.status.success(),
            "git {args:?} failed: {}",
            String::from_utf8_lossy(&out.stderr)
        );
    };
    run(&["init", "-q"]);
    run(&["config", "user.email", "test@example.com"]);
    run(&["config", "user.name", "Test"]);
    fs::write(dir.join("README.md"), "# repo\n").unwrap();
    run(&["add", "README.md"]);
    run(&["commit", "-q", "-m", "init"]);
}

fn test_bridge_config(base_url: &str, projects_root: &Path, state_dir: &Path) -> BridgeConfig {
    BridgeConfig {
        spool_url: base_url.to_owned(),
        token: TOKEN.to_owned(),
        spool_root: "omh".to_owned(),
        projects_root: fs::canonicalize(projects_root).unwrap(),
        backend: BackendKind::Hc,
        max_parallel: 2,
        max_triage_parallel: 2,
        triage_timeout_secs: 900,
        child_env_allow: vec!["PATH".to_owned()],
        lead_command: vec!["claude".to_owned()],
        state_dir: state_dir.to_path_buf(),
    }
}

fn pending_md(name: &str) -> String {
    render_project_md(
        &ProjectRegistration {
            name: name.to_owned(),
            requested_by: Some("discord/1:2:3".to_owned()),
            state: "pending".to_owned(),
            error: None,
            repo: None,
            updated_at: "2026-12-20T15:00:00Z".to_owned(),
        },
        "",
    )
}

#[tokio::test]
async fn registration_ok_starts_loops_and_stops_cleanly() {
    let srv = spawn_spool().await;
    let client = Client::new(&srv.base_url, TOKEN);
    let projects_root = TempDir::new().unwrap();
    let state_dir = TempDir::new().unwrap();

    let repo_dir = projects_root.path().join("my-app");
    init_git_repo(&repo_dir);

    client
        .put(
            "omh/my-app/project.md",
            &pending_md("my-app"),
            Precondition::None,
        )
        .await
        .unwrap();

    let cfg = test_bridge_config(&srv.base_url, projects_root.path(), state_dir.path());
    let mut reg = ProjectRegistry::new(&cfg, client.clone(), Arc::new(NoopBackend));
    reg.scan_once().await.unwrap();

    let doc = client.get("omh/my-app/project.md").await.unwrap().unwrap();
    let (parsed, _) = parse_project_md(&doc.content).unwrap();
    assert_eq!(parsed.state, "ok");
    assert_eq!(parsed.error, None);
    assert_eq!(
        parsed.repo.as_deref(),
        Some(fs::canonicalize(&repo_dir).unwrap().to_str().unwrap())
    );
    assert_eq!(reg.running_projects(), vec!["my-app".to_owned()]);

    reg.stop_all().await;
    assert!(reg.running_projects().is_empty());
}

#[tokio::test]
async fn registration_rejects_name_mismatch_and_not_a_git_repo() {
    let srv = spawn_spool().await;
    let client = Client::new(&srv.base_url, TOKEN);
    let projects_root = TempDir::new().unwrap();
    let state_dir = TempDir::new().unwrap();

    // Valid git repo for name-mismatch test.
    init_git_repo(&projects_root.path().join("alpha"));
    // Non-git directory for git check test.
    fs::create_dir_all(projects_root.path().join("not-git")).unwrap();

    client
        .put(
            "omh/alpha/project.md",
            &pending_md("beta"),
            Precondition::None,
        )
        .await
        .unwrap();
    client
        .put(
            "omh/not-git/project.md",
            &pending_md("not-git"),
            Precondition::None,
        )
        .await
        .unwrap();

    let cfg = test_bridge_config(&srv.base_url, projects_root.path(), state_dir.path());
    let mut reg = ProjectRegistry::new(&cfg, client.clone(), Arc::new(NoopBackend));
    reg.scan_once().await.unwrap();

    let alpha_doc = client.get("omh/alpha/project.md").await.unwrap().unwrap();
    let (alpha, _) = parse_project_md(&alpha_doc.content).unwrap();
    assert_eq!(alpha.state, "error");
    assert!(alpha.error.as_deref().unwrap().contains("mismatch"));
    assert!(alpha.repo.is_none());

    let nongit_doc = client.get("omh/not-git/project.md").await.unwrap().unwrap();
    let (nongit, _) = parse_project_md(&nongit_doc.content).unwrap();
    assert_eq!(nongit.state, "error");
    assert!(nongit.error.as_deref().unwrap().contains("git"));
    assert!(nongit.repo.is_none());

    assert!(reg.running_projects().is_empty());

    // Now initialize git in `not-git` and CAS back to pending -> succeeds!
    init_git_repo(&projects_root.path().join("not-git"));
    client
        .put(
            "omh/not-git/project.md",
            &pending_md("not-git"),
            Precondition::None,
        )
        .await
        .unwrap();
    reg.reconcile_project_key("omh/not-git/project.md")
        .await
        .unwrap();
    let nongit_doc = client.get("omh/not-git/project.md").await.unwrap().unwrap();
    let (nongit, _) = parse_project_md(&nongit_doc.content).unwrap();
    assert_eq!(nongit.state, "ok");
    assert_eq!(reg.running_projects(), vec!["not-git".to_owned()]);
    reg.stop_all().await;
}

#[test]
fn registration_rejects_escape_via_dotdot() {
    let projects_root = TempDir::new().unwrap();
    for bad in ["..", ".", "../escape", "a/b"] {
        let reg = ProjectRegistration {
            name: bad.to_owned(),
            requested_by: None,
            state: "pending".to_owned(),
            error: None,
            repo: None,
            updated_at: "2026-12-20T15:00:00Z".to_owned(),
        };
        let err = validate_project_registration(projects_root.path(), "omh", bad, &reg)
            .expect_err("escape name must be rejected");
        assert!(err.contains("invalid project name"), "{err}");
    }
}

#[cfg(unix)]
#[tokio::test]
async fn registration_rejects_escape_via_symlink() {
    use std::os::unix::fs::symlink;

    let srv = spawn_spool().await;
    let client = Client::new(&srv.base_url, TOKEN);
    let projects_root = TempDir::new().unwrap();
    let outside = TempDir::new().unwrap();
    let state_dir = TempDir::new().unwrap();

    let outside_repo = outside.path().join("secret-repo");
    init_git_repo(&outside_repo);

    // 1. Symlink repo pointing outside projects_root.
    symlink(&outside_repo, projects_root.path().join("evil-link")).unwrap();
    client
        .put(
            "omh/evil-link/project.md",
            &pending_md("evil-link"),
            Precondition::None,
        )
        .await
        .unwrap();

    // 2. Valid repo whose `<name>-worktrees` is a symlink pointing outside projects_root.
    init_git_repo(&projects_root.path().join("good-repo"));
    let outside_wt = outside.path().join("wt-out");
    fs::create_dir_all(&outside_wt).unwrap();
    symlink(
        &outside_wt,
        projects_root.path().join("good-repo-worktrees"),
    )
    .unwrap();
    client
        .put(
            "omh/good-repo/project.md",
            &pending_md("good-repo"),
            Precondition::None,
        )
        .await
        .unwrap();

    let cfg = test_bridge_config(&srv.base_url, projects_root.path(), state_dir.path());
    let mut reg = ProjectRegistry::new(&cfg, client.clone(), Arc::new(NoopBackend));
    reg.scan_once().await.unwrap();

    let evil_doc = client
        .get("omh/evil-link/project.md")
        .await
        .unwrap()
        .unwrap();
    let (evil, _) = parse_project_md(&evil_doc.content).unwrap();
    assert_eq!(evil.state, "error");
    assert!(evil.error.as_deref().unwrap().contains("escapes"));

    let good_doc = client
        .get("omh/good-repo/project.md")
        .await
        .unwrap()
        .unwrap();
    let (good, _) = parse_project_md(&good_doc.content).unwrap();
    assert_eq!(good.state, "error");
    assert!(good.error.as_deref().unwrap().contains("escapes"));

    assert!(reg.running_projects().is_empty());
}
