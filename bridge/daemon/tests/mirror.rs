use std::fs::{self, OpenOptions};
use std::io::Write;
use std::net::SocketAddr;
use std::process::Command;
use std::sync::Arc;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::time::Duration;

use axum::http::StatusCode;
use axum::middleware::{self, Next};
use axum::response::IntoResponse;
use omh_bridge::config::ProjectConfig;
use omh_bridge::digest::draft_digest;
use omh_bridge::mirror::ProjectMirror;
use omh_bridge::mirror::status::{
    ProjectStatus, RequestStatus, RunStatus, SubmissionStatus, parse_draft_frontmatter,
    parse_status_md, render_status_md,
};
use spool::config::{Config, ResolvedToken, default_allowed_hosts};
use spool::http::{AppState, router};
use spool::store::Store;
use spool_client::{Client, Precondition};
use tempfile::TempDir;
use tokio::net::TcpListener;

const ULID_SUB_1: &str = "01JFA000000000000000000001";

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
            secret: "tok-bridge".into(),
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

fn init_repo() -> TempDir {
    let repo_dir = TempDir::new().unwrap();
    let status = Command::new("git")
        .arg("init")
        .arg("-q")
        .arg(repo_dir.path())
        .status()
        .expect("git init should succeed");
    assert!(status.success());
    repo_dir
}

fn append_event(events_path: &std::path::Path, line: &str) {
    let mut f = OpenOptions::new()
        .create(true)
        .append(true)
        .open(events_path)
        .unwrap();
    writeln!(f, "{line}").unwrap();
}

#[tokio::test]
async fn mirrors_drafts_request_state_machine_and_lifecycle_logs() {
    let srv = spawn_spool().await;
    let client = Client::new(&srv.base_url, "tok-bridge");
    let repo_dir = init_repo();
    let omh_dir = repo_dir.path().join(".omh");
    fs::create_dir_all(omh_dir.join("runs/20261220-run-a")).unwrap();
    let state_dir = TempDir::new().unwrap();

    // Seed status.md with an active triage submission on hc:t1 covering req-1 and req-2.
    let mut initial = ProjectStatus::default();
    initial.submissions.insert(
        ULID_SUB_1.into(),
        SubmissionStatus {
            state: "drafting".into(),
            lead: Some("hc:t1".into()),
            requests: vec!["req-1".into(), "req-2".into()],
            uncovered: vec![],
            reason: None,
            started_at: "2026-12-20T00:00:00Z".into(),
            updated_at: "2026-12-20T00:00:00Z".into(),
        },
    );
    for id in ["req-1", "req-2"] {
        initial.requests.insert(
            id.into(),
            RequestStatus {
                state: "submitted".into(),
                submission: Some(ULID_SUB_1.into()),
                run: None,
                reason: None,
                updated_at: "2026-12-20T00:00:00Z".into(),
            },
        );
    }
    client
        .put(
            "omh/proj/status.md",
            &render_status_md(&initial, "\n# Custom Body\n").unwrap(),
            Precondition::None,
        )
        .await
        .unwrap();

    // 1. Draft covering req-1 and req-2 -> mirrored to drafts/20261220-run-a.md, both `in_draft`.
    let draft_v1 = "# Plan A\n\ncovers: req-1, req-2\n\nBody v1.\n";
    let d1 = draft_digest(draft_v1);
    fs::write(omh_dir.join("runs/20261220-run-a/draft.md"), draft_v1).unwrap();
    let events_path = omh_dir.join("events.jsonl");
    append_event(
        &events_path,
        &format!(
            r#"{{"at":"2026-12-20T01:00:00Z","run":"20261220-run-a","event":"draft","session":"hc:t1","lines":5,"digest":"{d1}"}}"#
        ),
    );

    let project = ProjectConfig {
        code: "proj".into(),
        repo: repo_dir.path().to_path_buf(),
        worktree_root: repo_dir.path().join("wt"),
        prefix: "omh/proj".into(),
    };
    let mut mirror = ProjectMirror::new(project, client.clone(), state_dir.path()).unwrap();
    assert_eq!(mirror.tick().await.unwrap(), 1);

    let draft_doc = client
        .get("omh/proj/drafts/20261220-run-a.md")
        .await
        .unwrap()
        .unwrap();
    let fm = parse_draft_frontmatter(&draft_doc.content)
        .unwrap()
        .unwrap();
    assert_eq!(fm.run, "20261220-run-a");
    assert_eq!(fm.digest, d1);
    assert_eq!(fm.covers, vec!["req-1", "req-2"]);
    assert_eq!(fm.submission.as_deref(), Some(ULID_SUB_1));

    let st_doc = client.get("omh/proj/status.md").await.unwrap().unwrap();
    let (st, body) = parse_status_md(&st_doc.content).unwrap();
    assert_eq!(body, "\n# Custom Body\n");
    assert_eq!(st.requests["req-1"].state, "in_draft");
    assert_eq!(st.requests["req-1"].run.as_deref(), Some("20261220-run-a"));
    assert_eq!(st.requests["req-2"].state, "in_draft");
    assert_eq!(st.runs["20261220-run-a"].state, "draft");
    assert_eq!(
        st.runs["20261220-run-a"].submission.as_deref(),
        Some(ULID_SUB_1)
    );

    // 2. Revised draft drops req-2 -> req-2 returns to `unplanned`, req-1 stays `in_draft`,
    //    and submission is preserved.
    let draft_v2 = "# Plan A v2\n\ncovers: req-1\n\nBody v2.\n";
    let d2 = draft_digest(draft_v2);
    fs::write(omh_dir.join("runs/20261220-run-a/draft.md"), draft_v2).unwrap();
    append_event(
        &events_path,
        &format!(
            r#"{{"at":"2026-12-20T01:05:00Z","run":"20261220-run-a","event":"draft","session":"hc:t2","lines":5,"digest":"{d2}"}}"#
        ),
    );
    assert_eq!(mirror.tick().await.unwrap(), 1);

    let draft_doc2 = client
        .get("omh/proj/drafts/20261220-run-a.md")
        .await
        .unwrap()
        .unwrap();
    let fm2 = parse_draft_frontmatter(&draft_doc2.content)
        .unwrap()
        .unwrap();
    assert_eq!(fm2.digest, d2);
    assert_eq!(fm2.covers, vec!["req-1"]);
    assert_eq!(fm2.submission.as_deref(), Some(ULID_SUB_1));

    let (st, _) = parse_status_md(
        &client
            .get("omh/proj/status.md")
            .await
            .unwrap()
            .unwrap()
            .content,
    )
    .unwrap();
    assert_eq!(st.requests["req-1"].state, "in_draft");
    assert_eq!(st.requests["req-2"].state, "unplanned");
    assert!(st.requests["req-2"].run.is_none());
    assert!(st.requests["req-2"].submission.is_none());

    // 3. `approved` event -> req-1 becomes `approved`; `finished` -> req-1 becomes `done`.
    append_event(
        &events_path,
        r#"{"at":"2026-12-20T01:10:00Z","run":"20261220-run-a","event":"approved","session":"hc:t3","file":"plan.md"}"#,
    );
    assert_eq!(mirror.tick().await.unwrap(), 1);
    let (st, _) = parse_status_md(
        &client
            .get("omh/proj/status.md")
            .await
            .unwrap()
            .unwrap()
            .content,
    )
    .unwrap();
    assert_eq!(st.requests["req-1"].state, "approved");
    assert_eq!(st.runs["20261220-run-a"].state, "approved");

    append_event(
        &events_path,
        r#"{"at":"2026-12-20T01:20:00Z","run":"20261220-run-a","event":"finished","session":"hc:t3"}"#,
    );
    assert_eq!(mirror.tick().await.unwrap(), 1);
    let (st, _) = parse_status_md(
        &client
            .get("omh/proj/status.md")
            .await
            .unwrap()
            .unwrap()
            .content,
    )
    .unwrap();
    assert_eq!(st.requests["req-1"].state, "done");
    assert_eq!(st.runs["20261220-run-a"].state, "finished");
}

#[tokio::test]
async fn closed_without_finished_returns_requests_to_unplanned_and_with_finished_json_marks_done() {
    let srv = spawn_spool().await;
    let client = Client::new(&srv.base_url, "tok-bridge");
    let repo_dir = init_repo();
    let omh_dir = repo_dir.path().join(".omh");
    fs::create_dir_all(omh_dir.join("runs/run-aborted")).unwrap();
    fs::create_dir_all(omh_dir.join("runs/run-done")).unwrap();
    // run-done has finished.json even if finished event wasn't seen.
    fs::write(omh_dir.join("runs/run-done/finished.json"), "{}").unwrap();
    let state_dir = TempDir::new().unwrap();

    let mut st = ProjectStatus::default();
    st.runs.insert(
        "run-aborted".into(),
        RunStatus {
            state: "running".into(),
            covers: vec!["req-a".into()],
            ..Default::default()
        },
    );
    st.runs.insert(
        "run-done".into(),
        RunStatus {
            state: "running".into(),
            covers: vec!["req-b".into()],
            ..Default::default()
        },
    );
    st.requests.insert(
        "req-a".into(),
        RequestStatus {
            state: "approved".into(),
            submission: Some(ULID_SUB_1.into()),
            run: Some("run-aborted".into()),
            reason: None,
            updated_at: "2026-12-20T00:00:00Z".into(),
        },
    );
    st.requests.insert(
        "req-b".into(),
        RequestStatus {
            state: "approved".into(),
            submission: Some(ULID_SUB_1.into()),
            run: Some("run-done".into()),
            reason: None,
            updated_at: "2026-12-20T00:00:00Z".into(),
        },
    );
    client
        .put(
            "omh/proj/status.md",
            &render_status_md(&st, "").unwrap(),
            Precondition::None,
        )
        .await
        .unwrap();

    let events_path = omh_dir.join("events.jsonl");
    append_event(
        &events_path,
        r#"{"at":"2026-12-20T02:00:00Z","run":"run-aborted","event":"closed","forced":true,"session":"hc:t1"}"#,
    );
    append_event(
        &events_path,
        r#"{"at":"2026-12-20T02:01:00Z","run":"run-done","event":"closed","forced":false,"session":"hc:t2"}"#,
    );

    let project = ProjectConfig {
        code: "proj".into(),
        repo: repo_dir.path().to_path_buf(),
        worktree_root: repo_dir.path().join("wt"),
        prefix: "omh/proj".into(),
    };
    let mut mirror = ProjectMirror::new(project, client.clone(), state_dir.path()).unwrap();
    assert_eq!(mirror.tick().await.unwrap(), 2);

    let (after, _) = parse_status_md(
        &client
            .get("omh/proj/status.md")
            .await
            .unwrap()
            .unwrap()
            .content,
    )
    .unwrap();
    assert_eq!(after.requests["req-a"].state, "unplanned");
    assert!(after.requests["req-a"].run.is_none());
    assert!(after.requests["req-a"].submission.is_none());
    assert_eq!(
        after.requests["req-a"].reason.as_deref(),
        Some("run closed without finishing")
    );

    assert_eq!(after.requests["req-b"].state, "done");
    assert_eq!(after.requests["req-b"].run.as_deref(), Some("run-done"));
}

#[tokio::test]
async fn t15_draft_event_on_queued_run_with_new_digest_returns_to_draft_and_logs() {
    let srv = spawn_spool().await;
    let client = Client::new(&srv.base_url, "tok-bridge");
    let repo_dir = init_repo();
    let omh_dir = repo_dir.path().join(".omh");
    fs::create_dir_all(omh_dir.join("runs/run-q")).unwrap();
    let state_dir = TempDir::new().unwrap();

    let old_digest = draft_digest("# Old\n\ncovers: req-1\n");
    let new_draft = "# Revised\n\ncovers: req-1\n";
    let new_digest = draft_digest(new_draft);
    fs::write(omh_dir.join("runs/run-q/draft.md"), new_draft).unwrap();

    let mut st = ProjectStatus::default();
    st.runs.insert(
        "run-q".into(),
        RunStatus {
            state: "queued".into(),
            approved_digest: Some(old_digest.clone()),
            covers: vec!["req-1".into()],
            ..Default::default()
        },
    );
    client
        .put(
            "omh/proj/status.md",
            &render_status_md(&st, "").unwrap(),
            Precondition::None,
        )
        .await
        .unwrap();

    append_event(
        &omh_dir.join("events.jsonl"),
        &format!(
            r#"{{"at":"2026-12-20T03:00:00Z","run":"run-q","event":"draft","session":"hc:t9","digest":"{new_digest}"}}"#
        ),
    );

    let project = ProjectConfig {
        code: "proj".into(),
        repo: repo_dir.path().to_path_buf(),
        worktree_root: repo_dir.path().join("wt"),
        prefix: "omh/proj".into(),
    };
    let mut mirror = ProjectMirror::new(project, client.clone(), state_dir.path()).unwrap();
    assert_eq!(mirror.tick().await.unwrap(), 1);

    let (after, _) = parse_status_md(
        &client
            .get("omh/proj/status.md")
            .await
            .unwrap()
            .unwrap()
            .content,
    )
    .unwrap();
    assert_eq!(after.runs["run-q"].state, "draft");
    assert_eq!(after.runs["run-q"].approved_digest, None);

    let logs = client.list("omh/proj/log/").await.unwrap();
    assert!(!logs.is_empty());
    let log_text = client.get(&logs[0].key).await.unwrap().unwrap().content;
    assert!(log_text.contains("approval_rejected"), "{log_text}");
}

#[tokio::test]
async fn t7_unbound_clears_lead_and_blocked_report_is_logged() {
    let srv = spawn_spool().await;
    let client = Client::new(&srv.base_url, "tok-bridge");
    let repo_dir = init_repo();
    let omh_dir = repo_dir.path().join(".omh");
    fs::create_dir_all(&omh_dir).unwrap();
    let state_dir = TempDir::new().unwrap();

    let mut st = ProjectStatus::default();
    st.runs.insert(
        "run-1".into(),
        RunStatus {
            state: "running".into(),
            lead: Some("hc:t5".into()),
            ..Default::default()
        },
    );
    client
        .put(
            "omh/proj/status.md",
            &render_status_md(&st, "").unwrap(),
            Precondition::None,
        )
        .await
        .unwrap();

    let events_path = omh_dir.join("events.jsonl");
    append_event(
        &events_path,
        r#"{"at":"2026-12-20T04:00:00Z","run":"run-1","event":"blocked_report","worker":"w1","task":"T2","session":"hc:t5"}"#,
    );
    append_event(
        &events_path,
        r#"{"at":"2026-12-20T04:01:00Z","run":"run-1","event":"unbound","session":"hc:t5"}"#,
    );

    let project = ProjectConfig {
        code: "proj".into(),
        repo: repo_dir.path().to_path_buf(),
        worktree_root: repo_dir.path().join("wt"),
        prefix: "omh/proj".into(),
    };
    let mut mirror = ProjectMirror::new(project, client.clone(), state_dir.path()).unwrap();
    assert_eq!(mirror.tick().await.unwrap(), 2);

    let (after, _) = parse_status_md(
        &client
            .get("omh/proj/status.md")
            .await
            .unwrap()
            .unwrap()
            .content,
    )
    .unwrap();
    assert_eq!(after.runs["run-1"].lead, None);
    assert_eq!(after.runs["run-1"].last_event.as_deref(), Some("unbound"));

    let logs = client.list("omh/proj/log/").await.unwrap();
    assert_eq!(logs.len(), 2);
    let mut combined = String::new();
    for e in logs {
        combined.push_str(&client.get(&e.key).await.unwrap().unwrap().content);
    }
    assert!(combined.contains("blocked_report worker=w1 task=T2"));
    assert!(combined.contains("unbound"));
}

#[tokio::test]
async fn t17_unparsable_status_preserves_last_good_cache_and_manual_deferred_preserved() {
    let srv = spawn_spool().await;
    let client = Client::new(&srv.base_url, "tok-bridge");
    let repo_dir = init_repo();
    let omh_dir = repo_dir.path().join(".omh");
    fs::create_dir_all(omh_dir.join("runs/run-1")).unwrap();
    fs::create_dir_all(omh_dir.join("runs/run-2")).unwrap();
    let state_dir = TempDir::new().unwrap();

    // Seed valid status with active triage lead hc:t1 + manual deferred request.
    let mut st = ProjectStatus::default();
    st.submissions.insert(
        ULID_SUB_1.into(),
        SubmissionStatus {
            state: "drafting".into(),
            lead: Some("hc:t1".into()),
            requests: vec!["req-1".into()],
            uncovered: vec![],
            reason: None,
            started_at: "2026-12-20T00:00:00Z".into(),
            updated_at: "2026-12-20T00:00:00Z".into(),
        },
    );
    st.requests.insert(
        "req-def".into(),
        RequestStatus {
            state: "deferred".into(),
            submission: None,
            run: None,
            reason: Some("next quarter".into()),
            updated_at: "2026-12-20T00:00:00Z".into(),
        },
    );
    client
        .put(
            "omh/proj/status.md",
            &render_status_md(&st, "").unwrap(),
            Precondition::None,
        )
        .await
        .unwrap();

    let project = ProjectConfig {
        code: "proj".into(),
        repo: repo_dir.path().to_path_buf(),
        worktree_root: repo_dir.path().join("wt"),
        prefix: "omh/proj".into(),
    };
    let mut mirror = ProjectMirror::new(project, client.clone(), state_dir.path())
        .unwrap()
        .with_cache_ttl(Duration::ZERO);

    // First draft populates cache AND verifies manual `deferred` is not overwritten even if covered.
    let d1_text = "# R1\n\ncovers: req-1, req-def\n";
    fs::write(omh_dir.join("runs/run-1/draft.md"), d1_text).unwrap();
    append_event(
        &omh_dir.join("events.jsonl"),
        &format!(
            r#"{{"at":"2026-12-20T05:00:00Z","run":"run-1","event":"draft","session":"hc:t1","digest":"{}"}}"#,
            draft_digest(d1_text)
        ),
    );
    assert_eq!(mirror.tick().await.unwrap(), 1);

    let (after1, _) = parse_status_md(
        &client
            .get("omh/proj/status.md")
            .await
            .unwrap()
            .unwrap()
            .content,
    )
    .unwrap();
    assert_eq!(after1.requests["req-1"].state, "in_draft");
    assert_eq!(after1.requests["req-def"].state, "deferred");
    assert_eq!(
        after1.requests["req-def"].reason.as_deref(),
        Some("next quarter")
    );

    // Corrupt status.md in spool (valid YAML syntax accepted by spool, invalid ProjectStatus schema) (T17).
    let broken = "---\nruns: \"not-a-map\"\n---\n";
    client
        .put("omh/proj/status.md", broken, Precondition::None)
        .await
        .unwrap();

    // Mirror a second draft from hc:t1 -> cache must still remember hc:t1 -> ULID_SUB_1,
    // and broken status.md must NOT be overwritten.
    let d2_text = "# R2\n\ncovers: req-2\n";
    fs::write(omh_dir.join("runs/run-2/draft.md"), d2_text).unwrap();
    append_event(
        &omh_dir.join("events.jsonl"),
        &format!(
            r#"{{"at":"2026-12-20T05:01:00Z","run":"run-2","event":"draft","session":"hc:t1","digest":"{}"}}"#,
            draft_digest(d2_text)
        ),
    );
    assert_eq!(mirror.tick().await.unwrap(), 1);

    let doc2 = client
        .get("omh/proj/drafts/run-2.md")
        .await
        .unwrap()
        .unwrap();
    let fm2 = parse_draft_frontmatter(&doc2.content).unwrap().unwrap();
    assert_eq!(fm2.submission.as_deref(), Some(ULID_SUB_1));

    let still_broken = client
        .get("omh/proj/status.md")
        .await
        .unwrap()
        .unwrap()
        .content;
    assert_eq!(still_broken, broken);
}

#[tokio::test]
async fn offset_not_committed_on_transient_spool_error() {
    let dir = TempDir::new().unwrap();
    let config = Arc::new(Config {
        data_dir: dir.path().to_path_buf(),
        bind: "127.0.0.1:0".into(),
        allowed_hosts: default_allowed_hosts(),
        max_body_bytes: 16 * 1024 * 1024,
        ui: false,
        tokens: vec![ResolvedToken {
            name: "bridge".into(),
            secret: "tok-bridge".into(),
            read: vec!["".into()],
            write: vec!["".into()],
        }],
    });
    let store = Store::open(dir.path()).unwrap();
    let fail_puts = Arc::new(AtomicUsize::new(1));
    let fp = Arc::clone(&fail_puts);
    let app = router(AppState { store, config }).layer(middleware::from_fn(
        move |req: axum::extract::Request, next: Next| {
            let fp = Arc::clone(&fp);
            async move {
                if req.method() == axum::http::Method::PUT
                    && req.uri().path().contains("drafts/run-1.md")
                    && fp
                        .try_update(Ordering::SeqCst, Ordering::SeqCst, |v| v.checked_sub(1))
                        .is_ok()
                {
                    return StatusCode::INTERNAL_SERVER_ERROR.into_response();
                }
                next.run(req).await
            }
        },
    ));
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr: SocketAddr = listener.local_addr().unwrap();
    tokio::spawn(async move {
        let _ = axum::serve(listener, app).await;
    });

    let client = Client::new(format!("http://{addr}"), "tok-bridge");
    let repo_dir = init_repo();
    let omh_dir = repo_dir.path().join(".omh");
    fs::create_dir_all(omh_dir.join("runs/run-1")).unwrap();
    let draft = "# Plan\n\ncovers: req-1\n";
    fs::write(omh_dir.join("runs/run-1/draft.md"), draft).unwrap();
    append_event(
        &omh_dir.join("events.jsonl"),
        &format!(
            r#"{{"at":"2026-12-20T06:00:00Z","run":"run-1","event":"draft","session":"hc:t1","digest":"{}"}}"#,
            draft_digest(draft)
        ),
    );

    let state_dir = TempDir::new().unwrap();
    let project = ProjectConfig {
        code: "proj".into(),
        repo: repo_dir.path().to_path_buf(),
        worktree_root: repo_dir.path().join("wt"),
        prefix: "omh/proj".into(),
    };
    let mut mirror = ProjectMirror::new(project, client.clone(), state_dir.path()).unwrap();

    // First tick fails on injected 500 -> offset remains 0.
    assert!(mirror.tick().await.is_err());
    assert_eq!(mirror.committed_offset(), 0);

    // Second tick succeeds and commits offset.
    assert_eq!(mirror.tick().await.unwrap(), 1);
    assert!(mirror.committed_offset() > 0);
    assert!(
        client
            .get("omh/proj/drafts/run-1.md")
            .await
            .unwrap()
            .is_some()
    );
}
