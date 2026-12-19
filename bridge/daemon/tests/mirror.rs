use std::fs::{self, OpenOptions};
use std::io::Write;
use std::net::SocketAddr;
use std::process::Command;
use std::sync::Arc;
use std::sync::atomic::{AtomicUsize, Ordering};

use axum::http::StatusCode;
use axum::middleware::{self, Next};
use axum::response::IntoResponse;
use omh_bridge::config::ProjectConfig;
use omh_bridge::digest::draft_digest;
use omh_bridge::mirror::ProjectMirror;
use omh_bridge::mirror::status::{parse_draft_frontmatter, parse_status_md};
use spool::config::{Config, ResolvedToken, default_allowed_hosts};
use spool::http::{AppState, router};
use spool::store::Store;
use spool_client::{Client, Precondition};
use tempfile::TempDir;
use tokio::net::TcpListener;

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

#[tokio::test]
async fn mirrors_drafts_coverage_status_and_lifecycle_logs() {
    let srv = spawn_spool().await;
    let client = Client::new(&srv.base_url, "tok-bridge");

    // Initialize a temporary git repo with a fake .omh/ directory.
    let repo_dir = TempDir::new().unwrap();
    let status = Command::new("git")
        .arg("init")
        .arg("-q")
        .arg(repo_dir.path())
        .status()
        .expect("git init should succeed");
    assert!(status.success());

    let omh_dir = repo_dir.path().join(".omh");
    fs::create_dir_all(omh_dir.join("runs/20261219-run-a")).unwrap();
    fs::create_dir_all(omh_dir.join("runs/20261219-run-b")).unwrap();

    let state_dir = TempDir::new().unwrap();

    // Preseed batch b1 status.md in spool with triage_lead w9:p1 and two requests.
    let initial_status = r#"---
triage_lead: "w9:p1"
requests:
  - req-1
  - req-2
---

# Batch b1
"#;
    client
        .put(
            "omh/batches/b1/status.md",
            initial_status,
            Precondition::None,
        )
        .await
        .unwrap();

    // Write two draft.md files under .omh/runs/.
    let draft_a = "# Plan A\n\ncovers: req-1\n\nDetails for A.\n";
    let draft_b = "# Plan B\n\ncovers: req-2\n\nDetails for B.\n";
    fs::write(omh_dir.join("runs/20261219-run-a/draft.md"), draft_a).unwrap();
    fs::write(omh_dir.join("runs/20261219-run-b/draft.md"), draft_b).unwrap();

    let events_path = omh_dir.join("events.jsonl");
    let digest_a = draft_digest(draft_a);
    let digest_b = draft_digest(draft_b);

    // Append two draft events from w9:p1, plus an unrelated event from another session.
    {
        let mut f = OpenOptions::new()
            .create(true)
            .append(true)
            .open(&events_path)
            .unwrap();
        writeln!(
            f,
            r#"{{"at":"2026-12-19T01:00:00Z","run":"20261219-run-a","event":"draft","session":"w9:p1","lines":5,"digest":"{digest_a}"}}"#
        )
        .unwrap();
        writeln!(
            f,
            r#"{{"at":"2026-12-19T01:00:05Z","run":"20261219-unmapped","event":"draft","session":"w99:p9","lines":2,"digest":"00000000"}}"#
        )
        .unwrap();
        writeln!(
            f,
            r#"{{"at":"2026-12-19T01:00:10Z","run":"20261219-run-b","event":"draft","session":"w9:p1","lines":5,"digest":"{digest_b}"}}"#
        )
        .unwrap();
    }

    let project = ProjectConfig {
        code: "omh".into(),
        repo: repo_dir.path().to_path_buf(),
        worktree_root: repo_dir.path().join("wt"),
        prefix: "omh".into(),
    };
    let mut mirror = ProjectMirror::new(project, client.clone(), state_dir.path()).unwrap();

    let processed = mirror.tick().await.unwrap();
    assert_eq!(processed, 3);

    // Verify mirrored drafts/*.md.
    let doc_a = client
        .get("omh/batches/b1/drafts/20261219-run-a.md")
        .await
        .unwrap()
        .expect("draft A should be mirrored");
    let fm_a = parse_draft_frontmatter(&doc_a.content).unwrap().unwrap();
    assert_eq!(fm_a.run, "20261219-run-a");
    assert_eq!(fm_a.digest, digest_a);
    assert_eq!(fm_a.covers, vec!["req-1"]);
    assert!(doc_a.content.contains("Details for A."));

    let doc_b = client
        .get("omh/batches/b1/drafts/20261219-run-b.md")
        .await
        .unwrap()
        .expect("draft B should be mirrored");
    let fm_b = parse_draft_frontmatter(&doc_b.content).unwrap().unwrap();
    assert_eq!(fm_b.run, "20261219-run-b");
    assert_eq!(fm_b.digest, digest_b);
    assert_eq!(fm_b.covers, vec!["req-2"]);

    // Unmapped run should NOT be mirrored.
    assert!(
        client
            .get("omh/batches/b1/drafts/20261219-unmapped.md")
            .await
            .unwrap()
            .is_none()
    );

    // Verify coverage.md has ok: true and both requests mapped.
    let cov = client
        .get("omh/batches/b1/coverage.md")
        .await
        .unwrap()
        .expect("coverage.md should exist");
    assert!(cov.content.starts_with("---\nok: true\n---"));
    assert!(cov.content.contains("| req-1 | draft | 20261219-run-a |"));
    assert!(cov.content.contains("| req-2 | draft | 20261219-run-b |"));

    // A draft event comes from the triage lead: it must not become the run's (execution) lead.
    let status_doc = client
        .get("omh/batches/b1/status.md")
        .await
        .unwrap()
        .unwrap();
    let (drafted, _) = parse_status_md(&status_doc.content).unwrap();
    assert_eq!(drafted.runs["20261219-run-a"].state, "draft");
    assert_eq!(drafted.runs["20261219-run-a"].lead, None);
    assert_eq!(drafted.triage_lead.as_deref(), Some("w9:p1"));

    // Append lifecycle events for run-a (mapped by run id even from a new execution lead session).
    {
        let mut f = OpenOptions::new().append(true).open(&events_path).unwrap();
        writeln!(
            f,
            r#"{{"at":"2026-12-19T01:01:00Z","run":"20261219-run-a","event":"approved","session":"w10:p1"}}"#
        )
        .unwrap();
        writeln!(
            f,
            r#"{{"at":"2026-12-19T01:02:00Z","run":"20261219-run-a","event":"wave_settled","session":"w10:p1","wave":1,"tasks":["T1=reported"]}}"#
        )
        .unwrap();
        writeln!(
            f,
            r#"{{"at":"2026-12-19T01:03:00Z","run":"20261219-run-a","event":"finished","session":"w10:p1"}}"#
        )
        .unwrap();
    }

    let processed2 = mirror.tick().await.unwrap();
    assert_eq!(processed2, 3);

    // Verify status.md reflects run-a finished at wave 1 with lead w10:p1.
    let status_doc = client
        .get("omh/batches/b1/status.md")
        .await
        .unwrap()
        .unwrap();
    let (parsed_status, _) = parse_status_md(&status_doc.content).unwrap();
    let run_a = parsed_status.runs.get("20261219-run-a").unwrap();
    assert_eq!(run_a.state, "finished");
    assert_eq!(run_a.wave, Some(1));
    assert_eq!(run_a.last_event.as_deref(), Some("finished"));
    assert_eq!(run_a.lead.as_deref(), Some("w10:p1"));

    // Verify log entries were appended under batches/b1/log/.
    let logs = client.list("omh/batches/b1/log/").await.unwrap();
    assert_eq!(logs.len(), 3);
}

fn init_temp_repo() -> (TempDir, std::path::PathBuf, ProjectConfig) {
    let repo_dir = TempDir::new().unwrap();
    let status = Command::new("git")
        .arg("init")
        .arg("-q")
        .arg(repo_dir.path())
        .status()
        .expect("git init should succeed");
    assert!(status.success());

    let omh_dir = repo_dir.path().join(".omh");
    fs::create_dir_all(omh_dir.join("runs")).unwrap();

    let project = ProjectConfig {
        code: "omh".into(),
        repo: repo_dir.path().to_path_buf(),
        worktree_root: repo_dir.path().join("wt"),
        prefix: "omh".into(),
    };
    (repo_dir, omh_dir, project)
}

async fn spawn_flaky_spool(fail_put_calls_remaining: Arc<AtomicUsize>) -> TestServer {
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
    let base_app = router(AppState { store, config });
    let app = base_app.layer(middleware::from_fn(
        move |req: axum::extract::Request, next: Next| {
            let counter = Arc::clone(&fail_put_calls_remaining);
            async move {
                if req.method() == axum::http::Method::PUT
                    && req.uri().path().contains("/log/")
                    && counter
                        .try_update(Ordering::SeqCst, Ordering::SeqCst, |v| {
                            if v > 0 { Some(v - 1) } else { None }
                        })
                        .is_ok()
                {
                    return (StatusCode::SERVICE_UNAVAILABLE, "injected 503").into_response();
                }
                next.run(req).await
            }
        },
    ));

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

#[tokio::test]
async fn handler_failure_mid_batch_resumes_after_recovery_without_losing_events() {
    let fail_log_puts = Arc::new(AtomicUsize::new(0));
    let srv = spawn_flaky_spool(Arc::clone(&fail_log_puts)).await;
    let client = Client::new(&srv.base_url, "tok-bridge");

    let (_repo, omh_dir, project) = init_temp_repo();
    let state_dir = TempDir::new().unwrap();

    client
        .put(
            "omh/batches/b1/status.md",
            "---\nruns:\n  20261219-run-a:\n    state: draft\n---\n\n# Batch b1\n",
            Precondition::None,
        )
        .await
        .unwrap();

    // First write 1 event and succeed, then fail on the 2nd event's log write,
    // leaving event 2 and event 3 uncommitted.
    let events_path = omh_dir.join("events.jsonl");
    {
        let mut f = OpenOptions::new()
            .create(true)
            .append(true)
            .open(&events_path)
            .unwrap();
        writeln!(
            f,
            r#"{{"at":"2026-12-19T02:00:00Z","run":"20261219-run-a","event":"approved","session":"w1:p1"}}"#
        )
        .unwrap();
        writeln!(
            f,
            r#"{{"at":"2026-12-19T02:01:00Z","run":"20261219-run-a","event":"wave_settled","session":"w1:p1","wave":1,"tasks":["T1=reported"]}}"#
        )
        .unwrap();
        writeln!(
            f,
            r#"{{"at":"2026-12-19T02:02:00Z","run":"20261219-run-a","event":"finished","session":"w1:p1"}}"#
        )
        .unwrap();
    }

    let mut mirror = ProjectMirror::new(project, client.clone(), state_dir.path()).unwrap();

    // Fail the 1st log PUT (which happens on event 1). Next tick recovers and processes all 3.
    fail_log_puts.store(1, Ordering::SeqCst);
    assert!(mirror.tick().await.is_err());
    assert_eq!(
        mirror.committed_offset(),
        0,
        "offset must stay before the failed event"
    );

    // Now the transient error clears; next tick processes all 3 events without losing any.
    let processed = mirror.tick().await.unwrap();
    assert_eq!(processed, 3);
    assert!(mirror.committed_offset() > 0);

    let status_doc = client
        .get("omh/batches/b1/status.md")
        .await
        .unwrap()
        .unwrap();
    let (status, _) = parse_status_md(&status_doc.content).unwrap();
    let run_a = status.runs.get("20261219-run-a").unwrap();
    assert_eq!(run_a.state, "finished");
    assert_eq!(run_a.wave, Some(1));

    let logs = client.list("omh/batches/b1/log/").await.unwrap();
    assert_eq!(logs.len(), 3);
}

#[tokio::test]
async fn unparsable_status_md_surfaces_error_and_does_not_overwrite() {
    let srv = spawn_spool().await;
    let client = Client::new(&srv.base_url, "tok-bridge");

    let (_repo, omh_dir, project) = init_temp_repo();
    let state_dir = TempDir::new().unwrap();

    // Seed b1 valid and b2 valid initially so b2/run-b is discoverable, then corrupt b2/status.md.
    client
        .put(
            "omh/batches/b1/status.md",
            "---\nruns:\n  20261219-run-a:\n    state: draft\n---\n\n# Batch b1\n",
            Precondition::None,
        )
        .await
        .unwrap();
    client
        .put(
            "omh/batches/b2/status.md",
            "---\nruns:\n  20261219-run-b:\n    state: draft\n---\n\n# Batch b2\n",
            Precondition::None,
        )
        .await
        .unwrap();

    let events_path = omh_dir.join("events.jsonl");
    let mut mirror = ProjectMirror::new(project, client.clone(), state_dir.path()).unwrap();

    // Prime the lookup cache with one event for b1 so b2/run-b is cached in run_to_batch.
    fs::write(
        &events_path,
        r#"{"at":"2026-12-19T03:00:00Z","run":"20261219-run-a","event":"approved","session":"w1:p1"}
"#,
    )
    .unwrap();
    assert_eq!(mirror.tick().await.unwrap(), 1);
    let offset_after_first = mirror.committed_offset();
    assert!(offset_after_first > 0);

    // Corrupt b2/status.md with valid YAML that fails BatchStatus deserialization
    // (missing required `state` field and wrong type for `wave`).
    let corrupt_md = "---\nruns:\n  20261219-run-b:\n    wave: not-a-number\n---\n\n# Broken\n";
    client
        .put("omh/batches/b2/status.md", corrupt_md, Precondition::None)
        .await
        .unwrap();

    // Append event for b2 (will fail on parse) followed by event for b1 (must not be lost!).
    {
        let mut f = OpenOptions::new().append(true).open(&events_path).unwrap();
        writeln!(
            f,
            r#"{{"at":"2026-12-19T03:01:00Z","run":"20261219-run-b","event":"approved","session":"w2:p1"}}"#
        )
        .unwrap();
        writeln!(
            f,
            r#"{{"at":"2026-12-19T03:02:00Z","run":"20261219-run-a","event":"finished","session":"w1:p1"}}"#
        )
        .unwrap();
    }

    // Tick must fail with a parse error and NOT advance past event 2 or overwrite b2/status.md.
    assert!(mirror.tick().await.is_err());
    assert_eq!(mirror.committed_offset(), offset_after_first);
    let still_corrupt = client
        .get("omh/batches/b2/status.md")
        .await
        .unwrap()
        .unwrap();
    assert_eq!(still_corrupt.content, corrupt_md);

    // Repair b2/status.md; next tick processes both the b2 event and the following b1 event.
    client
        .put(
            "omh/batches/b2/status.md",
            "---\nruns:\n  20261219-run-b:\n    state: draft\n---\n\n# Batch b2\n",
            Precondition::None,
        )
        .await
        .unwrap();

    assert_eq!(mirror.tick().await.unwrap(), 2);

    let b1_doc = client
        .get("omh/batches/b1/status.md")
        .await
        .unwrap()
        .unwrap();
    let (b1_status, _) = parse_status_md(&b1_doc.content).unwrap();
    assert_eq!(b1_status.runs["20261219-run-a"].state, "finished");

    let b2_doc = client
        .get("omh/batches/b2/status.md")
        .await
        .unwrap()
        .unwrap();
    let (b2_status, _) = parse_status_md(&b2_doc.content).unwrap();
    assert_eq!(b2_status.runs["20261219-run-b"].state, "approved");
}

#[tokio::test]
async fn replay_produces_no_duplicate_log_entries_and_corrupt_tail_state_recovers() {
    let srv = spawn_spool().await;
    let client = Client::new(&srv.base_url, "tok-bridge");

    let (_repo, omh_dir, project) = init_temp_repo();
    let state_dir = TempDir::new().unwrap();

    client
        .put(
            "omh/batches/b1/status.md",
            "---\nruns:\n  20261219-run-a:\n    state: draft\n---\n\n# Batch b1\n",
            Precondition::None,
        )
        .await
        .unwrap();

    let events_path = omh_dir.join("events.jsonl");
    {
        let mut f = OpenOptions::new()
            .create(true)
            .append(true)
            .open(&events_path)
            .unwrap();
        writeln!(
            f,
            r#"{{"at":"2026-12-19T04:00:00Z","run":"20261219-run-a","event":"approved","session":"w1:p1"}}"#
        )
        .unwrap();
        writeln!(
            f,
            r#"{{"at":"2026-12-19T04:01:00Z","run":"20261219-run-a","event":"wave_settled","session":"w1:p1","wave":1,"tasks":["T1=reported"]}}"#
        )
        .unwrap();
        writeln!(
            f,
            r#"{{"at":"2026-12-19T04:02:00Z","run":"20261219-run-a","event":"finished","session":"w1:p1"}}"#
        )
        .unwrap();
    }

    let mut mirror1 =
        ProjectMirror::new(project.clone(), client.clone(), state_dir.path()).unwrap();
    assert_eq!(mirror1.tick().await.unwrap(), 3);
    let logs_first = client.list("omh/batches/b1/log/").await.unwrap();
    assert_eq!(logs_first.len(), 3);

    // Corrupt the tail state file so reopening resets offset to 0 and replays all 3 events.
    let state_file = state_dir.path().join("omh.events.json");
    fs::write(&state_file, b"{corrupt json").unwrap();

    let mut mirror2 = ProjectMirror::new(project, client.clone(), state_dir.path()).unwrap();
    assert_eq!(mirror2.committed_offset(), 0);
    assert_eq!(mirror2.tick().await.unwrap(), 3);

    // Replay must produce zero duplicate log entries.
    let logs_after_replay = client.list("omh/batches/b1/log/").await.unwrap();
    assert_eq!(logs_after_replay.len(), 3);
    assert_eq!(
        logs_first.iter().map(|e| &e.key).collect::<Vec<_>>(),
        logs_after_replay.iter().map(|e| &e.key).collect::<Vec<_>>()
    );
}

#[tokio::test]
async fn invalid_run_id_is_skipped_without_stopping_batch() {
    let srv = spawn_spool().await;
    let client = Client::new(&srv.base_url, "tok-bridge");

    let (_repo, omh_dir, project) = init_temp_repo();
    let state_dir = TempDir::new().unwrap();

    fs::create_dir_all(omh_dir.join("runs/20261219-good-1")).unwrap();
    fs::create_dir_all(omh_dir.join("runs/20261219-good-2")).unwrap();
    fs::write(
        omh_dir.join("runs/20261219-good-1/draft.md"),
        "# Good 1\n\ncovers: req-1\n",
    )
    .unwrap();
    fs::write(
        omh_dir.join("runs/20261219-good-2/draft.md"),
        "# Good 2\n\ncovers: req-2\n",
    )
    .unwrap();

    client
        .put(
            "omh/batches/b1/status.md",
            "---\ntriage_lead: \"w9:p1\"\nrequests:\n  - req-1\n  - req-2\n---\n\n# Batch b1\n",
            Precondition::None,
        )
        .await
        .unwrap();

    let events_path = omh_dir.join("events.jsonl");
    {
        let mut f = OpenOptions::new()
            .create(true)
            .append(true)
            .open(&events_path)
            .unwrap();
        writeln!(
            f,
            r#"{{"at":"2026-12-19T05:00:00Z","run":"20261219-good-1","event":"draft","session":"w9:p1"}}"#
        )
        .unwrap();
        writeln!(
            f,
            r#"{{"at":"2026-12-19T05:00:01Z","run":"../../etc/passwd","event":"draft","session":"w9:p1"}}"#
        )
        .unwrap();
        writeln!(
            f,
            r#"{{"at":"2026-12-19T05:00:02Z","run":"/abs/escape","event":"finished","session":"w9:p1"}}"#
        )
        .unwrap();
        writeln!(
            f,
            r#"{{"at":"2026-12-19T05:00:03Z","run":"20261219-good-2","event":"draft","session":"w9:p1"}}"#
        )
        .unwrap();
    }

    let mut mirror = ProjectMirror::new(project, client.clone(), state_dir.path()).unwrap();
    let processed = mirror.tick().await.unwrap();
    assert_eq!(processed, 4);

    assert!(
        client
            .get("omh/batches/b1/drafts/20261219-good-1.md")
            .await
            .unwrap()
            .is_some()
    );
    assert!(
        client
            .get("omh/batches/b1/drafts/20261219-good-2.md")
            .await
            .unwrap()
            .is_some()
    );
    let drafts = client.list("omh/batches/b1/drafts/").await.unwrap();
    assert_eq!(drafts.len(), 2);
}

#[tokio::test]
async fn run_mapping_wins_over_stale_session_mapping() {
    let srv = spawn_spool().await;
    let client = Client::new(&srv.base_url, "tok-bridge");

    let (_repo, omh_dir, project) = init_temp_repo();
    let state_dir = TempDir::new().unwrap();

    // b1 owns session w9:p1 as triage_lead; b2 owns run 20261219-run-b2.
    client
        .put(
            "omh/batches/b1/status.md",
            "---\ntriage_lead: \"w9:p1\"\nruns:\n  20261219-run-b1:\n    state: draft\n---\n\n# Batch b1\n",
            Precondition::None,
        )
        .await
        .unwrap();
    client
        .put(
            "omh/batches/b2/status.md",
            "---\nruns:\n  20261219-run-b2:\n    state: draft\n---\n\n# Batch b2\n",
            Precondition::None,
        )
        .await
        .unwrap();

    let events_path = omh_dir.join("events.jsonl");
    let mut mirror = ProjectMirror::new(project, client.clone(), state_dir.path()).unwrap();

    // Prime the cache with an event from w9:p1 on b1, so session_to_batch["w9:p1"] == "b1".
    {
        let mut f = OpenOptions::new()
            .create(true)
            .append(true)
            .open(&events_path)
            .unwrap();
        writeln!(
            f,
            r#"{{"at":"2026-12-19T06:00:00Z","run":"20261219-run-b1","event":"approved","session":"w9:p1"}}"#
        )
        .unwrap();
    }
    assert_eq!(mirror.tick().await.unwrap(), 1);

    // Now an event for 20261219-run-b2 arrives with the same session w9:p1.
    // Exact run -> batch mapping must win over the session mapping to b1.
    {
        let mut f = OpenOptions::new().append(true).open(&events_path).unwrap();
        writeln!(
            f,
            r#"{{"at":"2026-12-19T06:01:00Z","run":"20261219-run-b2","event":"finished","session":"w9:p1"}}"#
        )
        .unwrap();
    }
    assert_eq!(mirror.tick().await.unwrap(), 1);

    let b2_doc = client
        .get("omh/batches/b2/status.md")
        .await
        .unwrap()
        .unwrap();
    let (b2_status, _) = parse_status_md(&b2_doc.content).unwrap();
    assert_eq!(b2_status.runs["20261219-run-b2"].state, "finished");

    // b1 must NOT have received run-b2.
    let b1_doc = client
        .get("omh/batches/b1/status.md")
        .await
        .unwrap()
        .unwrap();
    let (b1_status, _) = parse_status_md(&b1_doc.content).unwrap();
    assert!(!b1_status.runs.contains_key("20261219-run-b2"));
}

#[tokio::test]
async fn approval_rejected_does_not_regress_running_or_finished_run() {
    let srv = spawn_spool().await;
    let client = Client::new(&srv.base_url, "tok-bridge");

    let (_repo, omh_dir, project) = init_temp_repo();
    let state_dir = TempDir::new().unwrap();

    client
        .put(
            "omh/batches/b1/status.md",
            "---\nruns:\n  20261219-run-a:\n    state: running\n    lead: \"hc:t2\"\n    at: \"2026-12-19T07:00:00Z\"\n---\n\n# Batch b1\n",
            Precondition::None,
        )
        .await
        .unwrap();

    let events_path = omh_dir.join("events.jsonl");
    {
        let mut f = OpenOptions::new()
            .create(true)
            .append(true)
            .open(&events_path)
            .unwrap();
        writeln!(
            f,
            r#"{{"at":"2026-12-19T07:01:00Z","run":"20261219-run-a","event":"approval_rejected","session":"hc:t2","digest":"deadbeef"}}"#
        )
        .unwrap();
    }

    let mut mirror = ProjectMirror::new(project, client.clone(), state_dir.path()).unwrap();
    assert_eq!(mirror.tick().await.unwrap(), 1);

    // State must remain `running` (not regressed to `approval_rejected`).
    let doc = client
        .get("omh/batches/b1/status.md")
        .await
        .unwrap()
        .unwrap();
    let (status, _) = parse_status_md(&doc.content).unwrap();
    assert_eq!(status.runs["20261219-run-a"].state, "running");
    assert_eq!(status.runs["20261219-run-a"].lead.as_deref(), Some("hc:t2"));

    // The rejection event is still recorded in the batch log.
    let logs = client.list("omh/batches/b1/log/").await.unwrap();
    assert_eq!(logs.len(), 1);
    let log_doc = client.get(&logs[0].key).await.unwrap().unwrap();
    assert!(log_doc.content.contains("approval rejected"));
}

#[tokio::test]
async fn replaying_draft_event_after_approve_does_not_regress_status_or_lead() {
    let srv = spawn_spool().await;
    let client = Client::new(&srv.base_url, "tok-bridge");

    let (_repo, omh_dir, project) = init_temp_repo();
    let state_dir = TempDir::new().unwrap();

    fs::create_dir_all(omh_dir.join("runs/20261219-run-a")).unwrap();
    fs::write(
        omh_dir.join("runs/20261219-run-a/draft.md"),
        "# Run A\n\ncovers: req-1\n",
    )
    .unwrap();

    // Run is already approved with execution lead `hc:t2`, while `hc:t1` is the triage lead.
    client
        .put(
            "omh/batches/b1/status.md",
            "---\ntriage_lead: \"hc:t1\"\nrequests:\n  - req-1\nruns:\n  20261219-run-a:\n    state: approved\n    lead: \"hc:t2\"\n    at: \"2026-12-19T08:00:00Z\"\n---\n\n# Batch b1\n",
            Precondition::None,
        )
        .await
        .unwrap();

    let events_path = omh_dir.join("events.jsonl");
    {
        let mut f = OpenOptions::new()
            .create(true)
            .append(true)
            .open(&events_path)
            .unwrap();
        // Older replayed draft event from triage lead.
        writeln!(
            f,
            r#"{{"at":"2026-12-19T07:55:00Z","run":"20261219-run-a","event":"draft","session":"hc:t1"}}"#
        )
        .unwrap();
        // Even a draft event with a later timestamp must not regress `approved` or overwrite `hc:t2`.
        writeln!(
            f,
            r#"{{"at":"2026-12-19T08:05:00Z","run":"20261219-run-a","event":"draft","session":"hc:t1"}}"#
        )
        .unwrap();
    }

    let mut mirror = ProjectMirror::new(project, client.clone(), state_dir.path()).unwrap();
    assert_eq!(mirror.tick().await.unwrap(), 2);

    let doc = client
        .get("omh/batches/b1/status.md")
        .await
        .unwrap()
        .unwrap();
    let (status, _) = parse_status_md(&doc.content).unwrap();
    assert_eq!(status.runs["20261219-run-a"].state, "approved");
    assert_eq!(status.runs["20261219-run-a"].lead.as_deref(), Some("hc:t2"));
}
