use std::collections::{BTreeMap, HashMap, HashSet};
use std::fs::{self, OpenOptions};
use std::future::Future;
use std::io::Write;
use std::net::SocketAddr;
use std::path::{Path, PathBuf};
use std::pin::Pin;
use std::process::Command;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use axum::http::StatusCode;
use axum::middleware::{self, Next};
use axum::response::IntoResponse;
use chrono::Utc;
use omh_bridge::backend::BackendError;
use omh_bridge::backend::hc::HcBackend;
use omh_bridge::backend::runner::{CmdOutput, CommandRunner};
use omh_bridge::config::ProjectConfig;
use omh_bridge::digest::draft_digest;
use omh_bridge::health::HealthChecker;
use omh_bridge::intent::IntentProcessor;
use omh_bridge::mirror::ProjectMirror;
use omh_bridge::mirror::status::{
    ProjectStatus, RequestStatus, RunStatus, SubmissionStatus, parse_status_md, render_status_md,
};
use serde_json::json;
use spool::config::{Config, ResolvedToken, default_allowed_hosts};
use spool::http::{AppState, router};
use spool::store::Store;
use spool_client::{Client, Precondition};
use tempfile::TempDir;
use tokio::net::TcpListener;

const SECRET_TOKEN: &str = "tok-bridge-super-secret-never-in-argv";

const ULID_1: &str = "01JFA000000000000000000001";
const ULID_2: &str = "01JFA000000000000000000002";
const ULID_3: &str = "01JFA000000000000000000003";
const ULID_4: &str = "01JFA000000000000000000004";
const ULID_5: &str = "01JFA000000000000000000005";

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
            secret: SECRET_TOKEN.into(),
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

fn init_temp_git_repo() -> TempDir {
    let dir = TempDir::new().unwrap();
    let run = |args: &[&str]| {
        let out = Command::new("git")
            .arg("-C")
            .arg(dir.path())
            .args(args)
            .output()
            .expect("git command should run");
        assert!(
            out.status.success(),
            "git {args:?} failed: {}",
            String::from_utf8_lossy(&out.stderr)
        );
    };
    run(&["init", "-q"]);
    run(&["config", "user.email", "test@example.com"]);
    run(&["config", "user.name", "Test"]);
    fs::write(dir.path().join("README.md"), "# repo\n").unwrap();
    run(&["add", "README.md"]);
    run(&["commit", "-q", "-m", "init"]);
    dir
}

#[derive(Debug, Clone)]
struct FakeTerminal {
    address: String,
    /// `"live"` or `"finished"`
    life_state: String,
    /// `"idle"`, `"working"`, `"blocked"`, `"done"`
    status_state: String,
    labels: BTreeMap<String, String>,
    omh_run: Option<String>,
}

struct FakeHcState {
    next_id: usize,
    terminals: HashMap<String, FakeTerminal>,
    sends: Vec<(String, String)>,
    closed: Vec<String>,
    run_count: usize,
    omh_dir: PathBuf,
    fail_run: bool,
    fail_send: bool,
    never_ready: bool,
}

struct FakeHcRunner {
    state: Mutex<FakeHcState>,
}

impl FakeHcRunner {
    fn new(omh_dir: PathBuf) -> Arc<Self> {
        Arc::new(Self {
            state: Mutex::new(FakeHcState {
                next_id: 1,
                terminals: HashMap::new(),
                sends: Vec::new(),
                closed: Vec::new(),
                run_count: 0,
                omh_dir,
                fail_run: false,
                fail_send: false,
                never_ready: false,
            }),
        })
    }

    fn set_status(&self, addr: &str, status_state: &str) {
        let raw = addr.strip_prefix("hc:").unwrap_or(addr);
        if let Some(t) = self.state.lock().unwrap().terminals.get_mut(raw) {
            t.status_state = status_state.to_owned();
        }
    }

    fn mark_gone(&self, addr: &str) {
        let raw = addr.strip_prefix("hc:").unwrap_or(addr);
        if let Some(t) = self.state.lock().unwrap().terminals.get_mut(raw) {
            t.life_state = "finished".to_owned();
        }
    }

    fn insert_orphan(&self, raw_addr: &str, labels: BTreeMap<String, String>) {
        self.state.lock().unwrap().terminals.insert(
            raw_addr.to_owned(),
            FakeTerminal {
                address: raw_addr.to_owned(),
                life_state: "live".to_owned(),
                status_state: "idle".to_owned(),
                labels,
                omh_run: None,
            },
        );
    }

    fn sends(&self) -> Vec<(String, String)> {
        self.state.lock().unwrap().sends.clone()
    }

    fn closed(&self) -> Vec<String> {
        self.state.lock().unwrap().closed.clone()
    }

    fn run_count(&self) -> usize {
        self.state.lock().unwrap().run_count
    }

    fn terminal_labels(&self, addr: &str) -> Option<BTreeMap<String, String>> {
        let raw = addr.strip_prefix("hc:").unwrap_or(addr);
        self.state
            .lock()
            .unwrap()
            .terminals
            .get(raw)
            .map(|t| t.labels.clone())
    }

    fn terminal_omh_run(&self, addr: &str) -> Option<String> {
        let raw = addr.strip_prefix("hc:").unwrap_or(addr);
        self.state
            .lock()
            .unwrap()
            .terminals
            .get(raw)
            .and_then(|t| t.omh_run.clone())
    }
}

impl CommandRunner for FakeHcRunner {
    fn run<'a>(
        &'a self,
        _program: &'a str,
        args: &'a [String],
    ) -> Pin<Box<dyn Future<Output = Result<CmdOutput, BackendError>> + Send + 'a>> {
        Box::pin(async move {
            let mut st = self.state.lock().unwrap();
            let subcmd = args[0].as_str();
            match subcmd {
                "run" => {
                    if st.fail_run {
                        return Ok(CmdOutput {
                            status: 1,
                            stdout: String::new(),
                            stderr: "simulated hc run failure".into(),
                        });
                    }
                    st.run_count += 1;
                    let id = st.next_id;
                    st.next_id += 1;
                    let raw_addr = format!("t{id}");

                    let mut labels = BTreeMap::new();
                    let mut cwd = None;
                    let mut omh_run = None;
                    let mut i = 1;
                    while i < args.len() {
                        match args[i].as_str() {
                            "--label" => {
                                if let Some((k, v)) = args[i + 1].split_once('=') {
                                    labels.insert(k.to_owned(), v.to_owned());
                                }
                                i += 2;
                            }
                            "--cwd" => {
                                cwd = Some(args[i + 1].clone());
                                i += 2;
                            }
                            "--" => {
                                for token in &args[i + 1..] {
                                    if let Some(val) = token.strip_prefix("OMH_RUN=") {
                                        omh_run = Some(val.to_owned());
                                    }
                                }
                                break;
                            }
                            _ => i += 1,
                        }
                    }

                    // If started with OMH_RUN and role=exec, simulate writing lead.json.
                    if let (Some(run_id), Some(wt)) = (&omh_run, &cwd)
                        && labels.get("role").map(String::as_str) == Some("exec")
                    {
                        let run_dir = st.omh_dir.join("runs").join(run_id);
                        let _ = fs::create_dir_all(&run_dir);
                        let lj = json!({
                            "pane": format!("hc:{raw_addr}"),
                            "root": wt,
                        });
                        let _ = fs::write(run_dir.join("lead.json"), lj.to_string());
                    }

                    let init_status = if st.never_ready { "working" } else { "idle" };
                    st.terminals.insert(
                        raw_addr.clone(),
                        FakeTerminal {
                            address: raw_addr.clone(),
                            life_state: "live".to_owned(),
                            status_state: init_status.to_owned(),
                            labels,
                            omh_run,
                        },
                    );
                    Ok(CmdOutput {
                        status: 0,
                        stdout: json!({ "address": raw_addr }).to_string(),
                        stderr: String::new(),
                    })
                }
                "get" => {
                    let raw = args.last().unwrap();
                    let Some(t) = st.terminals.get(raw) else {
                        return Ok(CmdOutput {
                            status: 1,
                            stdout: json!({"error": {"kind": "not_found", "message": "gone"}})
                                .to_string(),
                            stderr: String::new(),
                        });
                    };
                    Ok(CmdOutput {
                        status: 0,
                        stdout: json!({
                            "address": t.address,
                            "state": t.life_state,
                            "status": { "state": t.status_state },
                            "labels": t.labels,
                        })
                        .to_string(),
                        stderr: String::new(),
                    })
                }
                "send" => {
                    if st.fail_send {
                        return Ok(CmdOutput {
                            status: 1,
                            stdout: String::new(),
                            stderr: "simulated hc send failure".into(),
                        });
                    }
                    let raw = args[2].clone();
                    let text = args[3].clone();
                    st.sends.push((format!("hc:{raw}"), text));
                    Ok(CmdOutput {
                        status: 0,
                        stdout: "{}".into(),
                        stderr: String::new(),
                    })
                }
                "kill" => {
                    let raw = args.last().unwrap().clone();
                    if let Some(t) = st.terminals.get_mut(&raw) {
                        t.life_state = "finished".to_owned();
                    }
                    st.closed.push(format!("hc:{raw}"));
                    Ok(CmdOutput {
                        status: 0,
                        stdout: "{}".into(),
                        stderr: String::new(),
                    })
                }
                "rm" => Ok(CmdOutput {
                    status: 0,
                    stdout: "{}".into(),
                    stderr: String::new(),
                }),
                "ls" => {
                    let mut wanted: BTreeMap<String, String> = BTreeMap::new();
                    let mut i = 1;
                    while i < args.len() {
                        if args[i] == "--label" {
                            if let Some((k, v)) = args[i + 1].split_once('=') {
                                wanted.insert(k.to_owned(), v.to_owned());
                            }
                            i += 2;
                        } else {
                            i += 1;
                        }
                    }
                    let mut terms = Vec::new();
                    for t in st.terminals.values() {
                        let matches = wanted
                            .iter()
                            .all(|(k, v)| t.labels.get(k).map(String::as_str) == Some(v.as_str()));
                        if matches {
                            terms.push(json!({
                                "address": t.address,
                                "state": t.life_state,
                            }));
                        }
                    }
                    Ok(CmdOutput {
                        status: 0,
                        stdout: json!({ "terminals": terms }).to_string(),
                        stderr: String::new(),
                    })
                }
                other => panic!("unexpected hc subcommand: {other}"),
            }
        })
    }
}

fn make_project(repo: &Path, wt_root: &Path) -> ProjectConfig {
    ProjectConfig {
        code: "proj".into(),
        repo: repo.to_path_buf(),
        worktree_root: wt_root.to_path_buf(),
        prefix: "omh/proj".into(),
    }
}

fn append_event(omh_dir: &Path, line: &str) {
    let mut f = OpenOptions::new()
        .create(true)
        .append(true)
        .open(omh_dir.join("events.jsonl"))
        .unwrap();
    writeln!(f, "{line}").unwrap();
}

async fn read_status(client: &Client) -> ProjectStatus {
    let doc = client.get("omh/proj/status.md").await.unwrap().unwrap();
    parse_status_md(&doc.content).unwrap().0
}

async fn read_all_logs(client: &Client) -> String {
    let entries = client.list("omh/proj/log/").await.unwrap();
    let mut out = String::new();
    for e in entries {
        if let Some(d) = client.get(&e.key).await.unwrap() {
            out.push_str(&d.content);
        }
    }
    out
}

#[tokio::test]
async fn triage_happy_path_and_uncovered_request_settling() {
    let srv = spawn_spool().await;
    let client = Client::new(&srv.base_url, SECRET_TOKEN);
    let repo = init_temp_git_repo();
    let wt_root = TempDir::new().unwrap();
    let state_dir = TempDir::new().unwrap();
    let omh_dir = repo.path().join(".omh");
    fs::create_dir_all(&omh_dir).unwrap();

    let runner = FakeHcRunner::new(omh_dir.clone());
    let backend =
        Arc::new(HcBackend::new(runner.clone()).with_poll_interval(Duration::from_millis(5)));
    let project = make_project(repo.path(), wt_root.path());

    let processor = IntentProcessor::new(project.clone(), client.clone(), backend.clone(), 2)
        .with_timeouts(Duration::from_secs(2), Duration::from_secs(2));
    let mut mirror = ProjectMirror::new(project.clone(), client.clone(), state_dir.path()).unwrap();
    let mut health = HealthChecker::new(project.clone(), client.clone(), backend.clone())
        .with_timings(
            Duration::from_secs(60),
            Duration::from_secs(30),
            Duration::from_millis(5),
            Duration::from_millis(10),
        );

    // An old run, closed without finishing, still lists req-2 in `covers`: it must not count
    // as covering req-2 when req-2 is submitted again.
    let mut seed = ProjectStatus::default();
    seed.runs.insert(
        "run-old".into(),
        RunStatus {
            state: "closed".into(),
            covers: vec!["req-2".into()],
            ..Default::default()
        },
    );
    client
        .put(
            "omh/proj/status.md",
            &render_status_md(&seed, "").unwrap(),
            Precondition::None,
        )
        .await
        .unwrap();

    // Post triage intent with duplicate req-1 + req-2.
    let intent_key = format!("omh/proj/intent/{ULID_1}.md");
    client
        .put(
            &intent_key,
            "---\nkind: triage\nrequests: [req-1, req-2, req-1]\n---\n",
            Precondition::None,
        )
        .await
        .unwrap();

    assert!(processor.process_intent_key(&intent_key).await.unwrap());

    // Verify disposable triage lead labels & prompt.
    let st = read_status(&client).await;
    let sub = &st.submissions[ULID_1];
    assert_eq!(sub.state, "drafting");
    let lead_addr = sub.lead.as_deref().unwrap().to_owned();
    assert_eq!(sub.requests, vec!["req-1", "req-2"]);
    assert_eq!(st.requests["req-1"].state, "submitted");
    assert_eq!(st.requests["req-2"].state, "submitted");

    let labels = runner.terminal_labels(&lead_addr).unwrap();
    assert_eq!(labels["bridge"], "omh");
    assert_eq!(labels["project"], "proj");
    assert_eq!(labels["role"], "triage");
    assert_eq!(labels["submission"], ULID_1);
    assert_eq!(runner.sends().len(), 1);
    assert!(runner.sends()[0].1.contains("omh/proj/requests/req-1.md"));

    // Simulate lead working and writing a draft covering only req-1 (req-2 stays uncovered).
    runner.set_status(&lead_addr, "working");
    health.tick().await.unwrap();

    fs::create_dir_all(omh_dir.join("runs/run-1")).unwrap();
    let draft = "# Plan 1\n\ncovers: req-1\n\nBody.\n";
    fs::write(omh_dir.join("runs/run-1/draft.md"), draft).unwrap();
    append_event(
        &omh_dir,
        &format!(
            r#"{{"at":"{}","run":"run-1","event":"draft","session":"{lead_addr}","digest":"{}"}}"#,
            Utc::now().to_rfc3339(),
            draft_digest(draft)
        ),
    );
    assert_eq!(mirror.tick().await.unwrap(), 1);

    let st = read_status(&client).await;
    assert_eq!(st.requests["req-1"].state, "in_draft");
    assert_eq!(st.requests["req-2"].state, "submitted");

    // Lead goes idle on two checks >= idle_confirm_interval apart -> closed & settled `done`.
    runner.set_status(&lead_addr, "idle");
    health.tick().await.unwrap();
    assert_eq!(
        read_status(&client).await.submissions[ULID_1].state,
        "drafting"
    );

    tokio::time::sleep(Duration::from_millis(15)).await;
    health.tick().await.unwrap();

    let st = read_status(&client).await;
    assert_eq!(st.submissions[ULID_1].state, "done");
    assert_eq!(st.submissions[ULID_1].lead, None);
    assert_eq!(st.submissions[ULID_1].uncovered, vec!["req-2"]);
    assert_eq!(st.requests["req-1"].state, "in_draft");
    assert_eq!(st.requests["req-2"].state, "unplanned");
    assert!(st.requests["req-2"].submission.is_none());
    assert!(runner.closed().contains(&lead_addr));
}

#[tokio::test]
async fn triage_failure_modes_settle_failed_and_return_requests() {
    let srv = spawn_spool().await;
    let client = Client::new(&srv.base_url, SECRET_TOKEN);
    let repo = init_temp_git_repo();
    let wt_root = TempDir::new().unwrap();
    let omh_dir = repo.path().join(".omh");
    fs::create_dir_all(&omh_dir).unwrap();
    let project = make_project(repo.path(), wt_root.path());

    // 1. start_lead failure
    {
        let runner = FakeHcRunner::new(omh_dir.clone());
        runner.state.lock().unwrap().fail_run = true;
        let backend = Arc::new(HcBackend::new(runner));
        let proc = IntentProcessor::new(project.clone(), client.clone(), backend, 2);
        let k = format!("omh/proj/intent/{ULID_1}.md");
        client
            .put(
                &k,
                "---\nkind: triage\nrequests: [req-start]\n---\n",
                Precondition::None,
            )
            .await
            .unwrap();
        assert!(proc.process_intent_key(&k).await.unwrap());
        let st = read_status(&client).await;
        assert_eq!(st.submissions[ULID_1].state, "failed");
        assert!(
            st.submissions[ULID_1]
                .reason
                .as_deref()
                .unwrap()
                .contains("start")
        );
        assert!(st.processed_intents.contains(ULID_1));
    }

    // 2. wait_ready timeout
    {
        let runner = FakeHcRunner::new(omh_dir.clone());
        runner.state.lock().unwrap().never_ready = true;
        let backend =
            Arc::new(HcBackend::new(runner.clone()).with_poll_interval(Duration::from_millis(5)));
        let proc = IntentProcessor::new(project.clone(), client.clone(), backend, 2)
            .with_timeouts(Duration::from_millis(20), Duration::from_secs(1));
        let k = format!("omh/proj/intent/{ULID_2}.md");
        client
            .put(
                &k,
                "---\nkind: triage\nrequests: [req-ready]\n---\n",
                Precondition::None,
            )
            .await
            .unwrap();
        assert!(proc.process_intent_key(&k).await.unwrap());
        let st = read_status(&client).await;
        assert_eq!(st.submissions[ULID_2].state, "failed");
        assert!(
            st.submissions[ULID_2]
                .reason
                .as_deref()
                .unwrap()
                .contains("not ready")
        );
        assert_eq!(runner.closed().len(), 1);
    }

    // 3. send failure
    {
        let runner = FakeHcRunner::new(omh_dir.clone());
        runner.state.lock().unwrap().fail_send = true;
        let backend = Arc::new(HcBackend::new(runner.clone()));
        let proc = IntentProcessor::new(project.clone(), client.clone(), backend, 2);
        let k = format!("omh/proj/intent/{ULID_3}.md");
        client
            .put(
                &k,
                "---\nkind: triage\nrequests: [req-send]\n---\n",
                Precondition::None,
            )
            .await
            .unwrap();
        assert!(proc.process_intent_key(&k).await.unwrap());
        let st = read_status(&client).await;
        assert_eq!(st.submissions[ULID_3].state, "failed");
        assert_eq!(st.requests["req-send"].state, "unplanned");
        assert!(st.requests["req-send"].submission.is_none());
        assert_eq!(runner.closed().len(), 1);
    }

    // 4. Execution timeout & 5. Gone without draft (via HealthChecker)
    {
        let runner = FakeHcRunner::new(omh_dir.clone());
        let backend = Arc::new(HcBackend::new(runner.clone()));
        let proc = IntentProcessor::new(project.clone(), client.clone(), backend.clone(), 2);
        let k4 = format!("omh/proj/intent/{ULID_4}.md");
        let k5 = format!("omh/proj/intent/{ULID_5}.md");
        client
            .put(
                &k4,
                "---\nkind: triage\nrequests: [req-timeout]\n---\n",
                Precondition::None,
            )
            .await
            .unwrap();
        client
            .put(
                &k5,
                "---\nkind: triage\nrequests: [req-gone]\n---\n",
                Precondition::None,
            )
            .await
            .unwrap();
        assert!(proc.process_intent_key(&k4).await.unwrap());
        assert!(proc.process_intent_key(&k5).await.unwrap());

        let st = read_status(&client).await;
        let addr4 = st.submissions[ULID_4].lead.clone().unwrap();
        let addr5 = st.submissions[ULID_5].lead.clone().unwrap();
        runner.set_status(&addr4, "working");
        runner.mark_gone(&addr5);

        let mut health = HealthChecker::new(project.clone(), client.clone(), backend).with_timings(
            Duration::from_millis(15),
            Duration::from_secs(30),
            Duration::from_secs(10),
            Duration::from_secs(5),
        );
        tokio::time::sleep(Duration::from_millis(25)).await;
        health.tick().await.unwrap();

        let st = read_status(&client).await;
        assert_eq!(st.submissions[ULID_4].state, "failed");
        assert!(
            st.submissions[ULID_4]
                .reason
                .as_deref()
                .unwrap()
                .contains("timed out")
        );
        assert_eq!(st.requests["req-timeout"].state, "unplanned");

        assert_eq!(st.submissions[ULID_5].state, "failed");
        assert!(
            st.submissions[ULID_5]
                .reason
                .as_deref()
                .unwrap()
                .contains("without producing")
        );
        assert_eq!(st.requests["req-gone"].state, "unplanned");
    }
}

#[tokio::test]
async fn t14_triage_and_revise_replay_never_resends_prompt() {
    // Fault-injecting spool server: fail the first PUT to status.md during triage,
    // verify send was NOT called before CAS, then retry adopts lead and sends ONCE,
    // and a subsequent replay after restart sends 0 additional times.
    let dir = TempDir::new().unwrap();
    let config = Arc::new(Config {
        data_dir: dir.path().to_path_buf(),
        bind: "127.0.0.1:0".into(),
        allowed_hosts: default_allowed_hosts(),
        max_body_bytes: 16 * 1024 * 1024,
        ui: false,
        tokens: vec![ResolvedToken {
            name: "bridge".into(),
            secret: SECRET_TOKEN.into(),
            read: vec!["".into()],
            write: vec!["".into()],
        }],
    });
    let store = Store::open(dir.path()).unwrap();
    let fail_status_puts = Arc::new(AtomicUsize::new(1));
    let fsp = Arc::clone(&fail_status_puts);
    let app = router(AppState { store, config }).layer(middleware::from_fn(
        move |req: axum::extract::Request, next: Next| {
            let fsp = Arc::clone(&fsp);
            async move {
                if req.method() == axum::http::Method::PUT
                    && req.uri().path().ends_with("/status.md")
                    && fsp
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

    let client = Client::new(format!("http://{addr}"), SECRET_TOKEN);
    let repo = init_temp_git_repo();
    let wt_root = TempDir::new().unwrap();
    let omh_dir = repo.path().join(".omh");
    fs::create_dir_all(&omh_dir).unwrap();

    let runner = FakeHcRunner::new(omh_dir);
    let backend = Arc::new(HcBackend::new(runner.clone()));
    let project = make_project(repo.path(), wt_root.path());
    let proc = IntentProcessor::new(project.clone(), client.clone(), backend.clone(), 2);

    let k1 = format!("omh/proj/intent/{ULID_1}.md");
    client
        .put(
            &k1,
            "---\nkind: triage\nrequests: [req-1]\n---\n",
            Precondition::None,
        )
        .await
        .unwrap();

    // First attempt: lead starts, CAS fails with 500 -> send NOT called!
    assert!(proc.process_intent_key(&k1).await.is_err());
    assert_eq!(runner.run_count(), 1);
    assert_eq!(runner.sends().len(), 0);

    // Retry: adopts existing lead via backend.find (run_count stays 1), records CAS, sends ONCE.
    assert!(proc.process_intent_key(&k1).await.unwrap());
    assert_eq!(runner.run_count(), 1);
    assert_eq!(runner.sends().len(), 1);

    // Replay after restart: ULID_1 already in processed_intents -> never resends!
    let proc2 = IntentProcessor::new(project.clone(), client.clone(), backend.clone(), 2);
    assert_eq!(proc2.scan_pending_intents().await.unwrap(), 0);
    assert_eq!(runner.sends().len(), 1);

    // Same T14 check for revise: seed run-1 in `draft`, arm 1 status PUT failure.
    let mut st = read_status(&client).await;
    st.submissions.get_mut(ULID_1).unwrap().state = "done".into();
    st.submissions.get_mut(ULID_1).unwrap().lead = None;
    st.runs.insert(
        "run-1".into(),
        RunStatus {
            state: "draft".into(),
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

    fail_status_puts.store(1, Ordering::SeqCst);
    let k2 = format!("omh/proj/intent/{ULID_2}.md");
    client
        .put(
            &k2,
            &format!("---\nkind: revise\nrun: run-1\nfeedback: omh/proj/feedback/run-1-{ULID_2}.md\n---\n"),
            Precondition::None,
        )
        .await
        .unwrap();

    // First attempt fails CAS before send.
    assert!(proc2.process_intent_key(&k2).await.is_err());
    assert_eq!(runner.run_count(), 2);
    assert_eq!(runner.sends().len(), 1);

    // Retry adopts revise lead and sends once.
    assert!(proc2.process_intent_key(&k2).await.unwrap());
    assert_eq!(runner.run_count(), 2);
    assert_eq!(runner.sends().len(), 2);

    // Replay never resends.
    assert_eq!(proc2.scan_pending_intents().await.unwrap(), 0);
    assert_eq!(runner.sends().len(), 2);
}

#[tokio::test]
async fn revise_lead_lifecycle_and_approve_rejected_while_revise_alive() {
    let srv = spawn_spool().await;
    let client = Client::new(&srv.base_url, SECRET_TOKEN);
    let repo = init_temp_git_repo();
    let wt_root = TempDir::new().unwrap();
    let omh_dir = repo.path().join(".omh");
    fs::create_dir_all(omh_dir.join("runs/run-1")).unwrap();
    let draft = "# Draft\n\ncovers: req-1\n";
    let d1 = draft_digest(draft);
    fs::write(omh_dir.join("runs/run-1/draft.md"), draft).unwrap();

    let mut st = ProjectStatus::default();
    st.runs.insert(
        "run-1".into(),
        RunStatus {
            state: "draft".into(),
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

    let runner = FakeHcRunner::new(omh_dir.clone());
    let backend = Arc::new(HcBackend::new(runner.clone()));
    let project = make_project(repo.path(), wt_root.path());
    let proc = IntentProcessor::new(project.clone(), client.clone(), backend.clone(), 2);
    let mut health = HealthChecker::new(project.clone(), client.clone(), backend.clone())
        .with_timings(
            Duration::from_secs(60),
            Duration::from_secs(30),
            Duration::from_millis(5),
            Duration::from_millis(10),
        );

    // Start revise lead.
    let k_rev = format!("omh/proj/intent/{ULID_1}.md");
    client
        .put(
            &k_rev,
            &format!("---\nkind: revise\nrun: run-1\nfeedback: omh/proj/feedback/run-1-{ULID_1}.md\n---\n"),
            Precondition::None,
        )
        .await
        .unwrap();
    assert!(proc.process_intent_key(&k_rev).await.unwrap());

    let st = read_status(&client).await;
    assert_eq!(st.runs["run-1"].state, "revising");
    let rev_addr = st.runs["run-1"].revise_lead.clone().unwrap();
    assert_eq!(runner.terminal_omh_run(&rev_addr).as_deref(), Some("run-1"));
    assert_eq!(runner.terminal_labels(&rev_addr).unwrap()["role"], "revise");

    // Approve while revise lead is alive -> rejected, no approval file dropped!
    let k_app1 = format!("omh/proj/intent/{ULID_2}.md");
    client
        .put(
            &k_app1,
            &format!("---\nkind: approve\nrun: run-1\ndigest: \"{d1}\"\n---\n"),
            Precondition::None,
        )
        .await
        .unwrap();
    assert!(proc.process_intent_key(&k_app1).await.unwrap());
    assert!(!omh_dir.join("approvals/run-1").exists());
    assert!(read_all_logs(&client).await.contains("revise lead"));

    // Settle revise lead via health idle -> closes revise lead, state back to `draft`.
    runner.set_status(&rev_addr, "working");
    health.tick().await.unwrap();
    runner.set_status(&rev_addr, "idle");
    health.tick().await.unwrap();
    tokio::time::sleep(Duration::from_millis(15)).await;
    health.tick().await.unwrap();

    let st = read_status(&client).await;
    assert_eq!(st.runs["run-1"].state, "draft");
    assert_eq!(st.runs["run-1"].revise_lead, None);
    assert!(runner.closed().contains(&rev_addr));

    // Now approve succeeds!
    let k_app2 = format!("omh/proj/intent/{ULID_3}.md");
    client
        .put(
            &k_app2,
            &format!("---\nkind: approve\nrun: run-1\ndigest: \"{d1}\"\n---\n"),
            Precondition::None,
        )
        .await
        .unwrap();
    assert!(proc.process_intent_key(&k_app2).await.unwrap());
    assert!(omh_dir.join("approvals/run-1").exists());
    assert_eq!(read_status(&client).await.runs["run-1"].state, "approved");
}

#[tokio::test]
async fn t15_queued_then_revised_returns_to_draft_and_later_approve_works() {
    let srv = spawn_spool().await;
    let client = Client::new(&srv.base_url, SECRET_TOKEN);
    let repo = init_temp_git_repo();
    let wt_root = TempDir::new().unwrap();
    let omh_dir = repo.path().join(".omh");
    fs::create_dir_all(omh_dir.join("runs/run-1")).unwrap();
    fs::create_dir_all(omh_dir.join("runs/run-2")).unwrap();

    let draft1 = "# Run 1\n\ncovers: req-1\n";
    let d1 = draft_digest(draft1);
    fs::write(omh_dir.join("runs/run-1/draft.md"), draft1).unwrap();

    let draft2_v1 = "# Run 2 v1\n\ncovers: req-2\n";
    let d2_v1 = draft_digest(draft2_v1);
    fs::write(omh_dir.join("runs/run-2/draft.md"), draft2_v1).unwrap();

    let runner = FakeHcRunner::new(omh_dir.clone());
    let backend = Arc::new(HcBackend::new(runner.clone()));
    let project = make_project(repo.path(), wt_root.path());
    // max_parallel = 1 so run-2 gets queued behind run-1.
    let proc = IntentProcessor::new(project, client.clone(), backend, 1);

    // 1. Approve run-1 -> launches exec lead hc:t1.
    let k1 = format!("omh/proj/intent/{ULID_1}.md");
    client
        .put(
            &k1,
            &format!("---\nkind: approve\nrun: run-1\ndigest: \"{d1}\"\n---\n"),
            Precondition::None,
        )
        .await
        .unwrap();
    assert!(proc.process_intent_key(&k1).await.unwrap());
    assert_eq!(read_status(&client).await.runs["run-1"].state, "approved");
    assert_eq!(runner.run_count(), 1);

    // 2. Approve run-2 with d2_v1 -> queued.
    let k2 = format!("omh/proj/intent/{ULID_2}.md");
    client
        .put(
            &k2,
            &format!("---\nkind: approve\nrun: run-2\ndigest: \"{d2_v1}\"\n---\n"),
            Precondition::None,
        )
        .await
        .unwrap();
    assert!(proc.process_intent_key(&k2).await.unwrap());
    assert_eq!(read_status(&client).await.runs["run-2"].state, "queued");

    // 3. Revise run-2 draft.md on disk to d2_v2, then mark run-1 finished.
    let draft2_v2 = "# Run 2 v2\n\ncovers: req-2\n\nUpdated.\n";
    let d2_v2 = draft_digest(draft2_v2);
    fs::write(omh_dir.join("runs/run-2/draft.md"), draft2_v2).unwrap();

    let mut st = read_status(&client).await;
    st.runs.get_mut("run-1").unwrap().state = "finished".into();
    client
        .put(
            "omh/proj/status.md",
            &render_status_md(&st, "").unwrap(),
            Precondition::None,
        )
        .await
        .unwrap();

    // 4. Drain queue: must detect digest mismatch, return run-2 to `draft`, clear approved_digest,
    //    NOT launch any lead, and log `approval_rejected`.
    proc.drain_queued_approvals().await.unwrap();
    assert_eq!(
        runner.run_count(),
        1,
        "must NOT launch a lead for stale digest"
    );
    assert!(!omh_dir.join("approvals/run-2").exists());
    let st = read_status(&client).await;
    assert_eq!(st.runs["run-2"].state, "draft");
    assert_eq!(st.runs["run-2"].approved_digest, None);
    assert!(read_all_logs(&client).await.contains("approval_rejected"));

    // 5. Later approve with the new digest d2_v2 succeeds!
    let k3 = format!("omh/proj/intent/{ULID_3}.md");
    client
        .put(
            &k3,
            &format!("---\nkind: approve\nrun: run-2\ndigest: \"{d2_v2}\"\n---\n"),
            Precondition::None,
        )
        .await
        .unwrap();
    assert!(proc.process_intent_key(&k3).await.unwrap());
    assert_eq!(runner.run_count(), 2);
    assert!(omh_dir.join("approvals/run-2").exists());
    assert_eq!(
        fs::read_to_string(omh_dir.join("approvals/run-2"))
            .unwrap()
            .trim(),
        d2_v2
    );
    assert_eq!(read_status(&client).await.runs["run-2"].state, "approved");
}

#[tokio::test]
async fn queued_launch_failure_is_retried_and_not_stranded_in_launching() {
    let srv = spawn_spool().await;
    let client = Client::new(&srv.base_url, SECRET_TOKEN);
    let repo = init_temp_git_repo();
    let wt_root = TempDir::new().unwrap();
    let omh_dir = repo.path().join(".omh");
    fs::create_dir_all(omh_dir.join("runs/run-1")).unwrap();
    fs::create_dir_all(omh_dir.join("runs/run-2")).unwrap();
    let draft1 = "# Run 1\n\ncovers: req-1\n";
    let d1 = draft_digest(draft1);
    fs::write(omh_dir.join("runs/run-1/draft.md"), draft1).unwrap();
    let draft2 = "# Run 2\n\ncovers: req-2\n";
    let d2 = draft_digest(draft2);
    fs::write(omh_dir.join("runs/run-2/draft.md"), draft2).unwrap();

    let runner = FakeHcRunner::new(omh_dir.clone());
    let backend = Arc::new(HcBackend::new(runner.clone()));
    let project = make_project(repo.path(), wt_root.path());
    let proc = IntentProcessor::new(project, client.clone(), backend, 1)
        .with_retry_backoff(Duration::ZERO, Duration::ZERO);

    for (ulid, run, digest) in [(ULID_1, "run-1", &d1), (ULID_2, "run-2", &d2)] {
        let key = format!("omh/proj/intent/{ulid}.md");
        client
            .put(
                &key,
                &format!("---\nkind: approve\nrun: {run}\ndigest: \"{digest}\"\n---\n"),
                Precondition::None,
            )
            .await
            .unwrap();
        assert!(proc.process_intent_key(&key).await.unwrap());
    }
    assert_eq!(read_status(&client).await.runs["run-2"].state, "queued");

    let mut st = read_status(&client).await;
    st.runs.get_mut("run-1").unwrap().state = "finished".into();
    client
        .put(
            "omh/proj/status.md",
            &render_status_md(&st, "").unwrap(),
            Precondition::None,
        )
        .await
        .unwrap();

    // The queued launch fails: the run is left `launching` with a launch retry pending.
    runner.state.lock().unwrap().fail_run = true;
    proc.drain_queued_approvals().await.unwrap();
    assert_eq!(read_status(&client).await.runs["run-2"].state, "launching");
    assert_eq!(proc.pending_retry_count(), 1);

    // The retry re-drives the launch to `approved`.
    runner.state.lock().unwrap().fail_run = false;
    proc.process_due_retries().await;
    assert_eq!(proc.pending_retry_count(), 0);
    assert_eq!(read_status(&client).await.runs["run-2"].state, "approved");
    assert!(omh_dir.join("approvals/run-2").exists());
}

#[tokio::test]
async fn approval_replay_with_plan_approved_skips_drop_and_marks_approved() {
    let srv = spawn_spool().await;
    let client = Client::new(&srv.base_url, SECRET_TOKEN);
    let repo = init_temp_git_repo();
    let wt_root = TempDir::new().unwrap();
    let omh_dir = repo.path().join(".omh");
    fs::create_dir_all(omh_dir.join("runs/run-replay")).unwrap();

    let digest = "a1b2c3d4";
    // draft.md is already gone, plan.approved holds matching digest.
    fs::write(
        omh_dir.join("runs/run-replay/plan.approved"),
        format!("{digest}\n"),
    )
    .unwrap();

    let mut st = ProjectStatus::default();
    st.runs.insert(
        "run-replay".into(),
        RunStatus {
            state: "launching".into(),
            approved_digest: Some(digest.into()),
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

    let runner = FakeHcRunner::new(omh_dir.clone());
    let backend = Arc::new(HcBackend::new(runner));
    let project = make_project(repo.path(), wt_root.path());
    let proc = IntentProcessor::new(project, client.clone(), backend, 2);

    let k = format!("omh/proj/intent/{ULID_1}.md");
    client
        .put(
            &k,
            &format!("---\nkind: approve\nrun: run-replay\ndigest: \"{digest}\"\n---\n"),
            Precondition::None,
        )
        .await
        .unwrap();
    assert!(proc.process_intent_key(&k).await.unwrap());

    assert!(!omh_dir.join("approvals/run-replay").exists());
    assert_eq!(
        read_status(&client).await.runs["run-replay"].state,
        "approved"
    );
}

#[tokio::test]
async fn cancel_unapproved_draft_and_reject_approved_cancel() {
    let srv = spawn_spool().await;
    let client = Client::new(&srv.base_url, SECRET_TOKEN);
    let repo = init_temp_git_repo();
    let wt_root = TempDir::new().unwrap();
    let omh_dir = repo.path().join(".omh");
    fs::create_dir_all(&omh_dir).unwrap();

    let runner = FakeHcRunner::new(omh_dir.clone());
    runner.insert_orphan("t9", BTreeMap::new());
    let backend = Arc::new(HcBackend::new(runner.clone()));
    let project = make_project(repo.path(), wt_root.path());
    let proc = IntentProcessor::new(project, client.clone(), backend, 2);

    let mut st = ProjectStatus::default();
    st.runs.insert(
        "run-draft".into(),
        RunStatus {
            state: "revising".into(),
            revise_lead: Some("hc:t9".into()),
            covers: vec!["req-1".into()],
            ..Default::default()
        },
    );
    st.runs.insert(
        "run-exec".into(),
        RunStatus {
            state: "running".into(),
            lead: Some("hc:t10".into()),
            covers: vec!["req-2".into()],
            ..Default::default()
        },
    );
    st.requests.insert(
        "req-1".into(),
        RequestStatus {
            state: "in_draft".into(),
            submission: Some(ULID_1.into()),
            run: Some("run-draft".into()),
            reason: None,
            updated_at: Utc::now().to_rfc3339(),
        },
    );
    st.requests.insert(
        "req-2".into(),
        RequestStatus {
            state: "approved".into(),
            submission: Some(ULID_1.into()),
            run: Some("run-exec".into()),
            reason: None,
            updated_at: Utc::now().to_rfc3339(),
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

    // Cancel unapproved draft -> closes revise lead, marks cancelled, req-1 back to unplanned.
    let k1 = format!("omh/proj/intent/{ULID_2}.md");
    client
        .put(
            &k1,
            "---\nkind: cancel\nrun: run-draft\n---\n",
            Precondition::None,
        )
        .await
        .unwrap();
    assert!(proc.process_intent_key(&k1).await.unwrap());

    let st = read_status(&client).await;
    assert_eq!(st.runs["run-draft"].state, "cancelled");
    assert_eq!(st.runs["run-draft"].revise_lead, None);
    assert_eq!(st.requests["req-1"].state, "unplanned");
    assert!(st.requests["req-1"].run.is_none());
    assert!(runner.closed().contains(&"hc:t9".to_owned()));

    // Cancel running run -> rejected, state unchanged.
    let k2 = format!("omh/proj/intent/{ULID_3}.md");
    client
        .put(
            &k2,
            "---\nkind: cancel\nrun: run-exec\n---\n",
            Precondition::None,
        )
        .await
        .unwrap();
    assert!(proc.process_intent_key(&k2).await.unwrap());
    let st = read_status(&client).await;
    assert_eq!(st.runs["run-exec"].state, "running");
    assert_eq!(st.requests["req-2"].state, "approved");
}

#[tokio::test]
async fn max_triage_parallel_cap_and_deferred_request_preservation() {
    let srv = spawn_spool().await;
    let client = Client::new(&srv.base_url, SECRET_TOKEN);
    let repo = init_temp_git_repo();
    let wt_root = TempDir::new().unwrap();
    let omh_dir = repo.path().join(".omh");
    fs::create_dir_all(&omh_dir).unwrap();

    // Seed a manually deferred request.
    let mut st = ProjectStatus::default();
    st.requests.insert(
        "req-def".into(),
        RequestStatus {
            state: "deferred".into(),
            submission: None,
            run: None,
            reason: Some("hold".into()),
            updated_at: Utc::now().to_rfc3339(),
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

    let runner = FakeHcRunner::new(omh_dir);
    let backend = Arc::new(HcBackend::new(runner.clone()));
    let project = make_project(repo.path(), wt_root.path());
    let proc = IntentProcessor::new(project.clone(), client.clone(), backend.clone(), 2)
        .with_max_triage_parallel(1);
    let mut health = HealthChecker::new(project, client.clone(), backend).with_timings(
        Duration::from_secs(60),
        Duration::from_secs(30),
        Duration::from_millis(5),
        Duration::from_millis(10),
    );

    let k1 = format!("omh/proj/intent/{ULID_1}.md");
    let k2 = format!("omh/proj/intent/{ULID_2}.md");
    client
        .put(
            &k1,
            "---\nkind: triage\nrequests: [req-a, req-def]\n---\n",
            Precondition::None,
        )
        .await
        .unwrap();
    client
        .put(
            &k2,
            "---\nkind: triage\nrequests: [req-b]\n---\n",
            Precondition::None,
        )
        .await
        .unwrap();

    // Scan processes ULID_1 (skips req-def, starts lead for req-a) and defers ULID_2 due to cap=1.
    assert_eq!(proc.scan_pending_intents().await.unwrap(), 1);
    let st = read_status(&client).await;
    assert_eq!(st.submissions[ULID_1].requests, vec!["req-a"]);
    assert_eq!(st.requests["req-def"].state, "deferred");
    assert!(!st.submissions.contains_key(ULID_2));
    assert!(!st.processed_intents.contains(ULID_2));

    // Settle first triage lead via health -> frees slot.
    let addr1 = st.submissions[ULID_1].lead.clone().unwrap();
    runner.set_status(&addr1, "working");
    health.tick().await.unwrap();
    runner.set_status(&addr1, "idle");
    health.tick().await.unwrap();
    tokio::time::sleep(Duration::from_millis(15)).await;
    health.tick().await.unwrap();

    // Now ULID_2 runs!
    assert_eq!(proc.scan_pending_intents().await.unwrap(), 1);
    let st = read_status(&client).await;
    assert_eq!(st.submissions[ULID_2].state, "drafting");
    assert_eq!(st.requests["req-def"].state, "deferred");
}

#[tokio::test]
async fn startup_orphan_cleanup_and_exec_lead_gone_frees_slot() {
    let srv = spawn_spool().await;
    let client = Client::new(&srv.base_url, SECRET_TOKEN);
    let repo = init_temp_git_repo();
    let wt_root = TempDir::new().unwrap();
    let omh_dir = repo.path().join(".omh");
    fs::create_dir_all(omh_dir.join("runs/run-q")).unwrap();
    let dq_text = "# Queued\n\ncovers: req-q\n";
    let dq = draft_digest(dq_text);
    fs::write(omh_dir.join("runs/run-q/draft.md"), dq_text).unwrap();

    let runner = FakeHcRunner::new(omh_dir.clone());
    // Insert one recorded triage lead (t1), one orphan triage lead (t2), one orphan revise lead (t3),
    // and one execution lead (t4) that will go gone.
    runner.insert_orphan(
        "t1",
        BTreeMap::from([
            ("bridge".into(), "omh".into()),
            ("project".into(), "proj".into()),
            ("role".into(), "triage".into()),
        ]),
    );
    runner.insert_orphan(
        "t2",
        BTreeMap::from([
            ("bridge".into(), "omh".into()),
            ("project".into(), "proj".into()),
            ("role".into(), "triage".into()),
        ]),
    );
    runner.insert_orphan(
        "t3",
        BTreeMap::from([
            ("bridge".into(), "omh".into()),
            ("project".into(), "proj".into()),
            ("role".into(), "revise".into()),
        ]),
    );
    runner.insert_orphan("t4", BTreeMap::new());

    let mut st = ProjectStatus::default();
    st.submissions.insert(
        ULID_1.into(),
        SubmissionStatus {
            state: "drafting".into(),
            lead: Some("hc:t1".into()),
            requests: vec!["req-1".into()],
            uncovered: vec![],
            reason: None,
            started_at: Utc::now().to_rfc3339(),
            updated_at: Utc::now().to_rfc3339(),
        },
    );
    st.runs.insert(
        "run-active".into(),
        RunStatus {
            state: "running".into(),
            lead: Some("hc:t4".into()),
            ..Default::default()
        },
    );
    st.runs.insert(
        "run-q".into(),
        RunStatus {
            state: "queued".into(),
            approved_digest: Some(dq.clone()),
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

    let backend = Arc::new(HcBackend::new(runner.clone()));
    let project = make_project(repo.path(), wt_root.path());
    let proc = IntentProcessor::new(project.clone(), client.clone(), backend.clone(), 1);
    let mut health = HealthChecker::new(project, client.clone(), backend);

    // Startup orphan cleanup closes t2 & t3, keeps t1.
    proc.recover_leads().await.unwrap();
    let closed: HashSet<String> = runner.closed().into_iter().collect();
    assert!(closed.contains("hc:t2"));
    assert!(closed.contains("hc:t3"));
    assert!(!closed.contains("hc:t1"));

    // Mark execution lead t4 gone -> health sets run-active to `gone`, freeing the max_parallel=1 slot.
    runner.mark_gone("hc:t4");
    health.tick().await.unwrap();
    assert_eq!(read_status(&client).await.runs["run-active"].state, "gone");

    // Draining queue now launches run-q!
    proc.drain_queued_approvals().await.unwrap();
    assert_eq!(read_status(&client).await.runs["run-q"].state, "approved");
    assert!(omh_dir.join("approvals/run-q").exists());
}

#[tokio::test]
async fn t18_append_log_returns_error_on_spool_failure() {
    // Point client at an unreachable port so append_log must return Err, never silently succeed.
    let client = Client::new("http://127.0.0.1:1", SECRET_TOKEN);
    let repo = init_temp_git_repo();
    let wt_root = TempDir::new().unwrap();
    let runner = FakeHcRunner::new(repo.path().join(".omh"));
    let backend = Arc::new(HcBackend::new(runner));
    let project = make_project(repo.path(), wt_root.path());
    let proc = IntentProcessor::new(project, client, backend, 2);

    assert!(proc.append_log("test log entry").await.is_err());
}
