//! End-to-end tests on a real herdr-core (`hc`) server with a fake lead (v2).
//!
//! Skipped unless `OMH_BRIDGE_E2E=1` (needs a running `hc` server and `python3`):
//!
//! ```sh
//! OMH_BRIDGE_E2E=1 cargo test -p omh-bridge --test e2e_hc -- --nocapture
//! ```

use std::future::Future;
use std::net::SocketAddr;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::Arc;
use std::time::Duration;

use omh_bridge::backend::Backend;
use omh_bridge::backend::hc::HcBackend;
use omh_bridge::backend::runner::{ProcessRunner, default_child_env_allow};
use omh_bridge::config::ProjectConfig;
use omh_bridge::health::HealthChecker;
use omh_bridge::intent::IntentProcessor;
use omh_bridge::mirror::ProjectMirror;
use omh_bridge::mirror::status::{ProjectStatus, parse_draft_frontmatter, parse_status_md};
use spool::config::{Config, ResolvedToken, default_allowed_hosts};
use spool::http::{AppState, router};
use spool::store::Store;
use spool_client::{Client, Precondition};
use tempfile::TempDir;
use tokio::net::TcpListener;
use tokio::sync::watch;

const TOKEN: &str = "e2e-bridge-token";
const DEADLINE: Duration = Duration::from_secs(60);

fn enabled() -> bool {
    if std::env::var("OMH_BRIDGE_E2E").as_deref() != Ok("1") {
        eprintln!("skipping: set OMH_BRIDGE_E2E=1 to run the hc end-to-end tests");
        return false;
    }
    let hc_ok = Command::new("hc")
        .args(["ls", "--json"])
        .output()
        .is_ok_and(|o| o.status.success());
    assert!(
        hc_ok,
        "OMH_BRIDGE_E2E=1 but `hc ls --json` fails: start the hc server first"
    );
    true
}

fn fake_lead() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/support/fake_lead.py")
}

async fn spawn_spool(dir: &Path) -> String {
    let config = Arc::new(Config {
        data_dir: dir.to_path_buf(),
        bind: "127.0.0.1:0".into(),
        allowed_hosts: default_allowed_hosts(),
        max_body_bytes: 16 * 1024 * 1024,
        ui: false,
        tokens: vec![ResolvedToken {
            name: "bridge".into(),
            secret: TOKEN.into(),
            read: vec![String::new()],
            write: vec![String::new()],
        }],
    });
    let store = Store::open(dir).unwrap();
    let app = router(AppState { store, config });
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr: SocketAddr = listener.local_addr().unwrap();
    tokio::spawn(async move {
        let _ = axum::serve(listener, app).await;
    });
    format!("http://{addr}")
}

fn git(dir: &Path, args: &[&str]) {
    let out = Command::new("git")
        .arg("-C")
        .arg(dir)
        .args(args)
        .output()
        .unwrap();
    assert!(
        out.status.success(),
        "git {args:?}: {}",
        String::from_utf8_lossy(&out.stderr)
    );
}

fn init_repo(dir: &Path) {
    git(dir, &["init", "-q"]);
    git(dir, &["config", "user.email", "e2e@example.com"]);
    git(dir, &["config", "user.name", "e2e"]);
    std::fs::write(dir.join("README.md"), "# e2e\n").unwrap();
    git(dir, &["add", "README.md"]);
    git(dir, &["commit", "-q", "-m", "init"]);
}

async fn wait_for<T, F, Fut>(what: &str, mut f: F) -> T
where
    F: FnMut() -> Fut,
    Fut: Future<Output = Option<T>>,
{
    let start = tokio::time::Instant::now();
    loop {
        if let Some(val) = f().await {
            return val;
        }
        assert!(
            start.elapsed() < DEADLINE,
            "timed out waiting for {what} after {DEADLINE:?}"
        );
        tokio::time::sleep(Duration::from_millis(200)).await;
    }
}

async fn read_status(client: &Client, prefix: &str) -> Option<ProjectStatus> {
    let doc = client.get(&format!("{prefix}/status.md")).await.ok()??;
    parse_status_md(&doc.content).ok().map(|(s, _)| s)
}

#[tokio::test]
async fn e2e_v2_triage_revise_approve_and_finish_on_real_hc() {
    if !enabled() {
        return;
    }

    let root = TempDir::new().unwrap();
    let spool_dir = root.path().join("spool");
    let repo_dir = root.path().join("repo");
    let wt_dir = root.path().join("repo-worktrees");
    let state_dir = root.path().join("state");
    std::fs::create_dir_all(&spool_dir).unwrap();
    std::fs::create_dir_all(&repo_dir).unwrap();
    std::fs::create_dir_all(&state_dir).unwrap();
    init_repo(&repo_dir);

    let url = spawn_spool(&spool_dir).await;
    let client = Client::new(&url, TOKEN);
    let prefix = "omh/e2e".to_owned();

    let runner = Arc::new(ProcessRunner::with_allowlist(default_child_env_allow()));
    let backend: Arc<dyn Backend> = Arc::new(HcBackend::new(runner).with_lead_command(vec![
        "python3".into(),
        "-u".into(),
        fake_lead().to_string_lossy().into_owned(),
    ]));

    let project = ProjectConfig {
        code: "e2e".into(),
        repo: repo_dir.clone(),
        worktree_root: wt_dir.clone(),
        prefix: prefix.clone(),
    };

    let (tx, rx) = watch::channel(false);

    let mirror = ProjectMirror::new(project.clone(), client.clone(), &state_dir).unwrap();
    let mut rx_m = rx.clone();
    let h_m = tokio::spawn(async move {
        mirror
            .run(Duration::from_millis(200), async move {
                let _ = rx_m.wait_for(|&s| s).await;
            })
            .await;
    });

    let proc = IntentProcessor::new(project.clone(), client.clone(), Arc::clone(&backend), 2);
    let mut rx_i = rx.clone();
    let h_i = tokio::spawn(async move {
        proc.run(async move {
            let _ = rx_i.wait_for(|&s| s).await;
        })
        .await;
    });

    let health = HealthChecker::new(project.clone(), client.clone(), Arc::clone(&backend))
        .with_timings(
            Duration::from_secs(60),
            Duration::from_secs(30),
            Duration::from_secs(1),
            Duration::from_secs(1),
        );
    let mut rx_h = rx;
    let h_h = tokio::spawn(async move {
        health
            .run(Duration::from_millis(500), async move {
                let _ = rx_h.wait_for(|&s| s).await;
            })
            .await;
    });

    // 1. Triage intent.
    let sub_ulid = "01JFA000000000000000000001";
    client
        .put(
            &format!("{prefix}/requests/req-1.md"),
            "# Add widget\n",
            Precondition::None,
        )
        .await
        .unwrap();
    client
        .put(
            &format!("{prefix}/intent/{sub_ulid}.md"),
            "---\nkind: triage\nrequests: [req-1]\n---\n",
            Precondition::None,
        )
        .await
        .unwrap();

    // Wait for draft mirrored and submission settled done.
    let (run_id, d1) = wait_for("mirrored draft", || async {
        let entries = client.list(&format!("{prefix}/drafts/")).await.ok()?;
        let first = entries.first()?;
        let doc = client.get(&first.key).await.ok()??;
        let fm = parse_draft_frontmatter(&doc.content).ok()??;
        Some((fm.run, fm.digest))
    })
    .await;

    wait_for("triage submission done", || async {
        let st = read_status(&client, &prefix).await?;
        let sub = st.submissions.get(sub_ulid)?;
        (sub.state == "done").then_some(())
    })
    .await;

    // 2. Revise intent.
    let rev_ulid = "01JFA000000000000000000002";
    let fb_key = format!("{prefix}/feedback/{run_id}-{rev_ulid}.md");
    client
        .put(&fb_key, "Please expand.\n", Precondition::None)
        .await
        .unwrap();
    client
        .put(
            &format!("{prefix}/intent/{rev_ulid}.md"),
            &format!("---\nkind: revise\nrun: {run_id}\nfeedback: {fb_key}\n---\n"),
            Precondition::None,
        )
        .await
        .unwrap();

    let d2 = wait_for("revised draft digest", || async {
        let doc = client
            .get(&format!("{prefix}/drafts/{run_id}.md"))
            .await
            .ok()??;
        let fm = parse_draft_frontmatter(&doc.content).ok()??;
        (fm.digest != d1).then_some(fm.digest)
    })
    .await;

    wait_for("revise lead closed", || async {
        let st = read_status(&client, &prefix).await?;
        let r = st.runs.get(&run_id)?;
        (r.revise_lead.is_none() && r.state == "draft").then_some(())
    })
    .await;

    // 3. Approve intent -> execution lead runs and finishes.
    let app_ulid = "01JFA000000000000000000003";
    client
        .put(
            &format!("{prefix}/intent/{app_ulid}.md"),
            &format!("---\nkind: approve\nrun: {run_id}\ndigest: \"{d2}\"\n---\n"),
            Precondition::None,
        )
        .await
        .unwrap();

    wait_for("run finished and req-1 done", || async {
        let st = read_status(&client, &prefix).await?;
        let r = st.runs.get(&run_id)?;
        let req = st.requests.get("req-1")?;
        (r.state == "finished" && req.state == "done").then_some(())
    })
    .await;

    let _ = tx.send(true);
    let _ = tokio::join!(h_m, h_i, h_h);
}
