//! End-to-end tests on a real herdr-core (`hc`) server with a fake lead.
//!
//! Real: spool (in-process HTTP server), the bridge's mirror / intent / health loops, the hc CLI
//! and server, git worktrees, `.omh/` files. Fake: the lead. `tests/support/fake_lead.py` stands in
//! for `claude` + oh-my-herdr: it reports status with OSC 7501 and acts on `.omh/` the way
//! oh-my-herdr's `docs/external-contract.md` says a lead does. No model is called.
//!
//! Skipped unless `OMH_BRIDGE_E2E=1` (they need a running hc server and `python3`):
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

use omh_bridge::backend::hc::{HcBackend, strip_hc_prefix};
use omh_bridge::backend::runner::{ProcessRunner, default_child_env_allow};
use omh_bridge::backend::{Backend, LeadState, LeadStatus};
use omh_bridge::config::ProjectConfig;
use omh_bridge::health::HealthChecker;
use omh_bridge::intent::IntentProcessor;
use omh_bridge::mirror::ProjectMirror;
use omh_bridge::mirror::status::{BatchStatus, parse_draft_frontmatter, parse_status_md};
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
    let _ = tracing_subscriber::fmt()
        .with_env_filter(
            tracing_subscriber::EnvFilter::try_from_default_env()
                .unwrap_or_else(|_| "omh_bridge=info".into()),
        )
        .with_test_writer()
        .try_init();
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

/// Run `hc` directly, as a person or another tool would, outside the bridge.
fn hc(args: &[&str]) {
    let out = Command::new("hc").args(args).output().unwrap();
    assert!(
        out.status.success(),
        "hc {args:?}: {}{}",
        String::from_utf8_lossy(&out.stdout),
        String::from_utf8_lossy(&out.stderr)
    );
}

/// One project wired to a running bridge (mirror + intent + health loops) on real hc.
#[derive(Clone)]
struct Ctx {
    client: Client,
    prefix: String,
    batch: &'static str,
    omh: PathBuf,
    wt_root: PathBuf,
    backend: Arc<dyn Backend>,
}

impl Ctx {
    fn intent(&self, ulid: &str) -> String {
        format!("{}/batches/{}/intent/{ulid}.md", self.prefix, self.batch)
    }

    async fn put_request(&self, id: &str, body: &str) {
        self.client
            .put(
                &format!("{}/requests/{id}.md", self.prefix),
                format!("# {body}\n"),
                Precondition::None,
            )
            .await
            .unwrap();
    }

    async fn create(&self, key: &str, body: String) {
        self.client.create(key, body).await.unwrap();
    }

    async fn status(&self) -> Option<BatchStatus> {
        let key = format!("{}/batches/{}/status.md", self.prefix, self.batch);
        let doc = self.client.get(&key).await.ok()??;
        Some(parse_status_md(&doc.content).ok()?.0)
    }

    async fn logs(&self) -> String {
        let prefix = format!("{}/batches/{}/log/", self.prefix, self.batch);
        let mut out = String::new();
        for e in self.client.list(&prefix).await.unwrap_or_default() {
            if let Ok(Some(doc)) = self.client.get(&e.key).await {
                out.push_str(&doc.content);
            }
        }
        out
    }

    /// The mirrored draft whose run ends with `-<request>` (the fake lead names runs
    /// `<date>-fake-<batch>-<first request>`): (run, digest).
    async fn draft(&self, request: &str) -> Option<(String, String)> {
        let prefix = format!("{}/batches/{}/drafts/", self.prefix, self.batch);
        for e in self.client.list(&prefix).await.ok()? {
            let doc = self.client.get(&e.key).await.ok()??;
            let fm = parse_draft_frontmatter(&doc.content).ok()??;
            if fm.run.ends_with(&format!("-{request}")) {
                return Some((fm.run, fm.digest));
            }
        }
        None
    }

    /// Poll `probe` until it returns `Some`, or panic with `what`, the fake leads' logs, the
    /// events file and the batch's spool documents.
    async fn wait_for<T, F, Fut>(&self, what: &str, mut probe: F) -> T
    where
        F: FnMut() -> Fut,
        Fut: Future<Output = Option<T>>,
    {
        let deadline = tokio::time::Instant::now() + DEADLINE;
        loop {
            if let Some(v) = probe().await {
                return v;
            }
            if tokio::time::Instant::now() >= deadline {
                let mut dump = String::new();
                if let Ok(rd) = std::fs::read_dir(&self.omh) {
                    for e in rd.flatten() {
                        let name = e.file_name().to_string_lossy().into_owned();
                        if name.starts_with("fake-lead-") || name == "events.jsonl" {
                            dump.push_str(&format!("--- {name}\n"));
                            dump.push_str(&std::fs::read_to_string(e.path()).unwrap_or_default());
                        }
                    }
                }
                let key = format!("{}/batches/{}/status.md", self.prefix, self.batch);
                let status = self.client.get(&key).await.ok().flatten();
                dump.push_str(&format!(
                    "--- status.md\n{}\n--- log\n{}",
                    status.map(|d| d.content).unwrap_or_default(),
                    self.logs().await
                ));
                panic!("timed out waiting for {what}\n{dump}");
            }
            tokio::time::sleep(Duration::from_millis(250)).await;
        }
    }
}

/// Start spool, a git repo and the bridge's loops with the fake lead as `lead_command`, run
/// `scenario`, then stop the bridge and close every lead it started, pass or fail.
async fn with_bridge<F, Fut>(name: &str, batch: &'static str, scenario: F)
where
    F: FnOnce(Ctx) -> Fut,
    Fut: Future<Output = ()> + Send + 'static,
{
    let tmp = TempDir::new().unwrap();
    let spool_dir = tmp.path().join("spool");
    let repo = tmp.path().join("repo");
    let wt_root = tmp.path().join("worktrees");
    let state_dir = tmp.path().join("state");
    for d in [&spool_dir, &repo, &wt_root, &state_dir] {
        std::fs::create_dir_all(d).unwrap();
    }
    init_repo(&repo);
    let omh = repo.join(".omh");
    std::fs::create_dir_all(&omh).unwrap();

    let client = Client::new(&spawn_spool(&spool_dir).await, TOKEN);

    // Unique per test and process: hc labels carry it, so cleanup touches only our leads.
    let code = format!("e2e{name}{}", std::process::id());
    let project = ProjectConfig {
        code: code.clone(),
        repo,
        worktree_root: wt_root.clone(),
        prefix: code.clone(),
    };
    let lead_command = vec![
        "python3".to_owned(),
        "-I".to_owned(),
        fake_lead().to_string_lossy().into_owned(),
    ];
    let backend: Arc<dyn Backend> = Arc::new(
        HcBackend::new(Arc::new(ProcessRunner::with_allowlist(
            default_child_env_allow(),
        )))
        .with_lead_command(lead_command),
    );

    let (stop_tx, stop_rx) = watch::channel(false);
    let stopped = |mut rx: watch::Receiver<bool>| async move {
        let _ = rx.wait_for(|&s| s).await;
    };
    let mirror = ProjectMirror::new(project.clone(), client.clone(), &state_dir).unwrap();
    let processor = IntentProcessor::new(project.clone(), client.clone(), backend.clone(), 2)
        .with_timeouts(Duration::from_secs(30), Duration::from_secs(30));
    let health = HealthChecker::new(project.clone(), client.clone(), backend.clone());
    let tasks = [
        tokio::spawn(mirror.run(Duration::from_millis(200), stopped(stop_rx.clone()))),
        tokio::spawn(processor.run(stopped(stop_rx.clone()))),
        tokio::spawn(health.run(Duration::from_millis(500), stopped(stop_rx.clone()))),
    ];

    let ctx = Ctx {
        client,
        prefix: project.prefix.clone(),
        batch,
        omh,
        wt_root,
        backend: backend.clone(),
    };
    let result = tokio::spawn(scenario(ctx)).await;

    let _ = stop_tx.send(true);
    for t in tasks {
        let _ = tokio::time::timeout(Duration::from_secs(10), t).await;
    }
    let labels = [("project".to_owned(), code)].into_iter().collect();
    for addr in backend.find(&labels).await.unwrap_or_default() {
        let _ = backend.close(&addr).await;
    }
    if let Err(e) = result {
        std::panic::resume_unwind(e.into_panic());
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn triage_revise_approve_finish_on_real_hc() {
    if !enabled() {
        return;
    }
    with_bridge("flow", "b1", flow).await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn blocked_cancel_and_gone_leads_on_real_hc() {
    if !enabled() {
        return;
    }
    with_bridge("health", "b2", health).await;
}

/// triage -> draft mirrored -> revise -> approve -> execution lead claims the approval, works and
/// finishes -> duplicate approve is ignored -> the idle triage lead is closed.
async fn flow(ctx: Ctx) {
    ctx.put_request("req-1", "Add pagination").await;
    ctx.put_request("req-2", "Fix sorting").await;
    ctx.create(
        &ctx.intent("01JFE2E0000000000000000001"),
        "---\nkind: triage\nrequests: [req-1, req-2]\n---\n".to_owned(),
    )
    .await;

    // The bridge starts a triage lead on hc; the fake lead drafts; the mirror copies it.
    let triage_lead = ctx
        .wait_for("triage lead", || async { ctx.status().await?.triage_lead })
        .await;
    assert!(triage_lead.starts_with("hc:"), "triage lead {triage_lead}");
    let (run, digest1) = ctx.wait_for("mirrored draft", || ctx.draft("req-1")).await;
    let st = ctx.status().await.unwrap();
    assert_eq!(st.runs[&run].state, "draft");
    assert_eq!(st.runs[&run].lead, None, "a draft has no execution lead");
    let coverage = ctx
        .client
        .get(&format!("{}/batches/{}/coverage.md", ctx.prefix, ctx.batch))
        .await
        .unwrap()
        .expect("coverage.md");
    assert!(
        coverage.content.contains("ok: true"),
        "{}",
        coverage.content
    );

    // Revise: the same triage lead redrafts, so the digest changes.
    let feedback = format!("{}/batches/{}/feedback/fb1.md", ctx.prefix, ctx.batch);
    ctx.create(&feedback, "Split it per request.\n".to_owned())
        .await;
    ctx.create(
        &ctx.intent("01JFE2E0000000000000000002"),
        format!("---\nkind: revise\nrun: {run}\nfeedback: {feedback}\n---\n"),
    )
    .await;
    let digest2 = ctx
        .wait_for("revised draft", || async {
            let (_, d) = ctx.draft("req-1").await?;
            (d != digest1).then_some(d)
        })
        .await;
    let st = ctx.status().await.unwrap();
    assert_eq!(
        st.triage_lead.as_deref(),
        Some(triage_lead.as_str()),
        "revise reused the lead"
    );

    // Approve: worktree + execution lead with OMH_RUN, then the approval drop file; the fake
    // lead claims it like pollApprovals, approves, works and finishes.
    let approve = format!("---\nkind: approve\nrun: {run}\ndigest: {digest2}\n---\n");
    ctx.create(&ctx.intent("01JFE2E0000000000000000003"), approve.clone())
        .await;
    ctx.wait_for("run finished", || async {
        (ctx.status().await?.runs.get(&run)?.state == "finished").then_some(())
    })
    .await;

    let run_dir = ctx.omh.join("runs").join(&run);
    assert!(run_dir.join("plan.md").exists(), "plan.md");
    assert!(!run_dir.join("draft.md").exists(), "draft.md consumed");
    assert!(
        ctx.wt_root.join(&run).join("README.md").exists(),
        "worktree"
    );
    let lead: serde_json::Value =
        serde_json::from_str(&std::fs::read_to_string(run_dir.join("lead.json")).unwrap()).unwrap();
    let exec_lead = lead["pane"].as_str().unwrap().to_owned();
    assert!(exec_lead.starts_with("hc:"), "lead.json pane {exec_lead}");
    assert_ne!(exec_lead, triage_lead, "a separate execution lead");
    let st = ctx.status().await.unwrap();
    assert_eq!(st.runs[&run].lead.as_deref(), Some(exec_lead.as_str()));
    let approvals = ctx.omh.join("approvals");
    assert!(!approvals.join(&run).exists(), "approval claimed");
    assert!(
        !approvals.join(format!("{run}.rejected")).exists(),
        "not rejected"
    );

    // A duplicate approve after the draft is consumed starts nothing and drops nothing.
    ctx.create(&ctx.intent("01JFE2E0000000000000000004"), approve)
        .await;
    ctx.wait_for("duplicate approve processed", || async {
        ctx.status()
            .await?
            .processed_intents
            .contains("01JFE2E0000000000000000004")
            .then_some(())
    })
    .await;
    tokio::time::sleep(Duration::from_secs(1)).await;
    assert!(!approvals.join(&run).exists(), "no re-drop");
    assert!(
        !approvals.join(format!("{run}.rejected")).exists(),
        "no rejection"
    );
    assert_eq!(ctx.status().await.unwrap().runs[&run].state, "finished");

    // Every run is terminal, so the bridge closes the triage lead.
    ctx.wait_for("triage lead closed", || async {
        ctx.status().await?.triage_lead.is_none().then_some(())
    })
    .await;
}

/// A lead that reports `blocked` over OSC 7501 is logged once; cancelling one of two draft runs
/// leaves the batch's triage lead alone; a killed lead is noticed as gone.
async fn health(ctx: Ctx) {
    ctx.put_request("req-8", "Tidy up").await;
    ctx.put_request("req-9", "Rename things").await;
    ctx.create(
        &ctx.intent("01JFE2E0000000000000000011"),
        "---\nkind: triage\nrequests: [req-8]\n---\n".to_owned(),
    )
    .await;
    let triage_lead = ctx
        .wait_for("triage lead", || async { ctx.status().await?.triage_lead })
        .await;
    let (run, _) = ctx.wait_for("first draft", || ctx.draft("req-8")).await;
    // A second triage on the same batch reuses the lead and adds a second draft run.
    ctx.create(
        &ctx.intent("01JFE2E0000000000000000013"),
        "---\nkind: triage\nrequests: [req-9]\n---\n".to_owned(),
    )
    .await;
    let (other, _) = ctx.wait_for("second draft", || ctx.draft("req-9")).await;
    let st = ctx.status().await.unwrap();
    assert_eq!(
        st.triage_lead.as_deref(),
        Some(triage_lead.as_str()),
        "triage lead reused"
    );
    let term = strip_hc_prefix(&triage_lead).to_owned();

    // Blocked: the fake lead reports `kind=permission:state=blocked`.
    hc(&["send", &term, "FAKE_BLOCK"]);
    ctx.wait_for("blocked seen by hc", || async {
        matches!(
            ctx.backend.status(&triage_lead).await.ok()?,
            LeadStatus::Alive(LeadState::Blocked)
        )
        .then_some(())
    })
    .await;
    ctx.wait_for("blocked logged", || async {
        ctx.logs()
            .await
            .contains(&format!(
                "lead blocked, needs a human: triage lead {triage_lead}"
            ))
            .then_some(())
    })
    .await;
    tokio::time::sleep(Duration::from_secs(2)).await;
    let blocked_lines = ctx.logs().await.matches("lead blocked").count();
    assert_eq!(
        blocked_lines, 1,
        "blocked is logged once, not on every health tick"
    );

    // A person answers; the lead goes back to idle.
    hc(&["send", "--force", &term, "FAKE_UNBLOCK"]);
    ctx.wait_for("lead idle again", || async {
        matches!(
            ctx.backend.status(&triage_lead).await.ok()?,
            LeadStatus::Alive(LeadState::Idle)
        )
        .then_some(())
    })
    .await;

    // Cancel one draft run: it is cancelled, the other stays a draft, the triage lead keeps
    // running (before the mirror fix the draft run's `lead` was the triage lead and was closed).
    ctx.create(
        &ctx.intent("01JFE2E0000000000000000012"),
        format!("---\nkind: cancel\nrun: {run}\n---\n"),
    )
    .await;
    ctx.wait_for("run cancelled", || async {
        (ctx.status().await?.runs.get(&run)?.state == "cancelled").then_some(())
    })
    .await;
    tokio::time::sleep(Duration::from_secs(1)).await;
    let st = ctx.status().await.unwrap();
    assert_eq!(st.runs[&other].state, "draft");
    assert_eq!(st.triage_lead.as_deref(), Some(triage_lead.as_str()));
    assert!(
        matches!(
            ctx.backend.status(&triage_lead).await.unwrap(),
            LeadStatus::Alive(_)
        ),
        "cancelling one draft run must not close the batch's triage lead"
    );

    // Gone: kill the lead behind the bridge's back.
    hc(&["kill", &term]);
    ctx.wait_for("triage lead gone", || async {
        let st = ctx.status().await?;
        (st.triage_lead.is_none()
            && ctx
                .logs()
                .await
                .contains(&format!("lead gone: triage lead {triage_lead}")))
        .then_some(())
    })
    .await;
    let _ = Command::new("hc").args(["rm", &term]).output();
}
