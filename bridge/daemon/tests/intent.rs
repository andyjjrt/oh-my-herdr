use std::collections::{BTreeMap, HashMap, HashSet};
use std::fs;
use std::future::Future;
use std::net::SocketAddr;
use std::path::{Path, PathBuf};
use std::pin::Pin;
use std::process::Command;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use omh_bridge::backend::BackendError;
use omh_bridge::backend::hc::HcBackend;
use omh_bridge::backend::runner::{CmdOutput, CommandRunner};
use omh_bridge::config::ProjectConfig;
use omh_bridge::digest::draft_digest;
use omh_bridge::health::HealthChecker;
use omh_bridge::intent::{IntentProcessor, lead_json_matches};
use omh_bridge::mirror::status::parse_status_md;
use serde_json::json;
use spool::config::{Config, ResolvedToken, default_allowed_hosts};
use spool::http::{AppState, router};
use spool::store::Store;
use spool_client::{Client, Precondition};
use tempfile::TempDir;
use tokio::net::TcpListener;
use tokio::sync::oneshot;

const SECRET_TOKEN: &str = "tok-bridge-super-secret-never-in-argv";

// Valid 26-character Crockford Base32 ULIDs for tests.
const ULID_1: &str = "01JFA000000000000000000001";
const ULID_2: &str = "01JFA000000000000000000002";
const ULID_3: &str = "01JFA000000000000000000003";
const ULID_4: &str = "01JFA000000000000000000004";
const ULID_5: &str = "01JFA000000000000000000005";
const ULID_6: &str = "01JFA000000000000000000006";
const ULID_7: &str = "01JFA000000000000000000007";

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
    state: String,
    labels: BTreeMap<String, String>,
    omh_run: Option<String>,
    cwd: Option<String>,
    get_polls: usize,
    /// Number of `hc get` polls before transitioning from `working` to `idle` and writing `lead.json`.
    ready_after_polls: usize,
}

struct FakeHcState {
    next_id: usize,
    calls: Vec<(String, Vec<String>)>,
    terminals: HashMap<String, FakeTerminal>,
    omh_dir: PathBuf,
    approval_existed_before_ready: bool,
    /// If > 0, the next `hc get` call returns a transient CLI error and decrements this counter.
    fail_next_gets: usize,
    /// Addresses for which `hc get` always returns a CLI error (for testing continue-on-error).
    error_addrs: HashSet<String>,
}

struct FakeHcRunner {
    state: Mutex<FakeHcState>,
}

impl FakeHcRunner {
    fn new(omh_dir: PathBuf) -> Arc<Self> {
        Arc::new(Self {
            state: Mutex::new(FakeHcState {
                next_id: 1,
                calls: Vec::new(),
                terminals: HashMap::new(),
                omh_dir,
                approval_existed_before_ready: false,
                fail_next_gets: 0,
                error_addrs: HashSet::new(),
            }),
        })
    }

    fn calls(&self) -> Vec<(String, Vec<String>)> {
        self.state.lock().unwrap().calls.clone()
    }

    fn run_call_count(&self) -> usize {
        self.state
            .lock()
            .unwrap()
            .calls
            .iter()
            .filter(|(_, args)| args.first().map(String::as_str) == Some("run"))
            .count()
    }

    fn set_terminal_state(&self, addr: &str, state: &str) {
        let raw = addr.strip_prefix("hc:").unwrap_or(addr);
        if let Some(t) = self.state.lock().unwrap().terminals.get_mut(raw) {
            t.state = state.to_owned();
        }
    }

    fn remove_terminal(&self, addr: &str) {
        let raw = addr.strip_prefix("hc:").unwrap_or(addr);
        self.state.lock().unwrap().terminals.remove(raw);
    }

    fn fail_next_gets(&self, count: usize) {
        self.state.lock().unwrap().fail_next_gets = count;
    }

    fn set_error_addr(&self, addr: &str) {
        let raw = addr.strip_prefix("hc:").unwrap_or(addr);
        self.state
            .lock()
            .unwrap()
            .error_addrs
            .insert(raw.to_owned());
    }

    fn approval_existed_before_ready(&self) -> bool {
        self.state.lock().unwrap().approval_existed_before_ready
    }
}

impl CommandRunner for FakeHcRunner {
    fn run<'a>(
        &'a self,
        program: &'a str,
        args: &'a [String],
    ) -> Pin<Box<dyn Future<Output = Result<CmdOutput, BackendError>> + Send + 'a>> {
        let program = program.to_owned();
        let args = args.to_vec();
        Box::pin(async move {
            let mut st = self.state.lock().unwrap();
            st.calls.push((program.clone(), args.clone()));

            assert_eq!(program, "hc");
            let sub = args.first().map(String::as_str).unwrap_or("");
            match sub {
                "run" => {
                    let addr = format!("t{}", st.next_id);
                    st.next_id += 1;

                    let mut labels = BTreeMap::new();
                    let mut omh_run = None;
                    let mut cwd = None;
                    for i in 0..args.len() {
                        if args[i] == "--label"
                            && let Some(kv) = args.get(i + 1)
                            && let Some((k, v)) = kv.split_once('=')
                        {
                            labels.insert(k.to_owned(), v.to_owned());
                        }
                        if args[i] == "--cwd"
                            && let Some(val) = args.get(i + 1)
                        {
                            cwd = Some(val.clone());
                        }
                        if let Some(val) = args[i].strip_prefix("OMH_RUN=") {
                            omh_run = Some(val.to_owned());
                        }
                    }

                    // Execution leads stay `working` for 1 poll so tests verify approval waits for ready.
                    let ready_after_polls = if omh_run.is_some() { 2 } else { 1 };
                    st.terminals.insert(
                        addr.clone(),
                        FakeTerminal {
                            address: addr.clone(),
                            state: "working".to_owned(),
                            labels,
                            omh_run,
                            cwd,
                            get_polls: 0,
                            ready_after_polls,
                        },
                    );
                    Ok(CmdOutput {
                        status: 0,
                        stdout: json!({ "address": addr }).to_string(),
                        stderr: String::new(),
                    })
                }
                "get" => {
                    let addr = args.last().cloned().unwrap_or_default();
                    if st.error_addrs.contains(&addr) {
                        return Err(BackendError::Cli(format!("injected get error for {addr}")));
                    }
                    if st.fail_next_gets > 0 {
                        st.fail_next_gets -= 1;
                        return Err(BackendError::Cli("injected transient get failure".into()));
                    }

                    let omh_dir = st.omh_dir.clone();
                    let became_ready = {
                        let Some(term) = st.terminals.get_mut(&addr) else {
                            return Ok(CmdOutput {
                                status: 1,
                                stdout: json!({
                                    "error": { "kind": "not_found", "message": "not found" }
                                })
                                .to_string(),
                                stderr: String::new(),
                            });
                        };

                        term.get_polls += 1;
                        if term.state == "working" && term.get_polls >= term.ready_after_polls {
                            term.state = "idle".to_owned();
                            term.omh_run.clone().map(|r| (r, term.cwd.clone()))
                        } else {
                            None
                        }
                    };

                    if let Some((run, cwd)) = became_ready {
                        // Verify approval file was NOT written before ready!
                        if omh_dir.join("approvals").join(&run).exists() {
                            st.approval_existed_before_ready = true;
                        }
                        let run_dir = omh_dir.join("runs").join(&run);
                        let _ = fs::create_dir_all(&run_dir);
                        let _ = fs::write(
                            run_dir.join("lead.json"),
                            json!({ "pane": format!("hc:{addr}"), "root": cwd }).to_string(),
                        );
                    }

                    let term_state = st.terminals[&addr].state.clone();
                    let body = if term_state == "finished" {
                        json!({ "address": addr, "state": "finished" })
                    } else {
                        json!({ "address": addr, "state": "running", "status": { "state": term_state } })
                    };
                    Ok(CmdOutput {
                        status: 0,
                        stdout: body.to_string(),
                        stderr: String::new(),
                    })
                }
                "send" | "kill" | "rm" => {
                    if sub == "kill"
                        && let Some(addr) = args.last()
                    {
                        st.terminals.remove(addr);
                    }
                    Ok(CmdOutput {
                        status: 0,
                        stdout: "{}".to_owned(),
                        stderr: String::new(),
                    })
                }
                "ls" => {
                    let mut required = BTreeMap::new();
                    for i in 0..args.len() {
                        if args[i] == "--label"
                            && let Some(kv) = args.get(i + 1)
                            && let Some((k, v)) = kv.split_once('=')
                        {
                            required.insert(k.to_owned(), v.to_owned());
                        }
                    }
                    let matching: Vec<_> = st
                        .terminals
                        .values()
                        .filter(|t| required.iter().all(|(k, v)| t.labels.get(k) == Some(v)))
                        .map(|t| json!({ "address": t.address, "state": "running" }))
                        .collect();
                    Ok(CmdOutput {
                        status: 0,
                        stdout: json!({ "terminals": matching }).to_string(),
                        stderr: String::new(),
                    })
                }
                other => panic!("unexpected hc subcommand: {other}"),
            }
        })
    }
}

struct TestEnv {
    _srv: TestServer,
    _repo: TempDir,
    wt_root: TempDir,
    omh_dir: PathBuf,
    client: Client,
    runner: Arc<FakeHcRunner>,
    backend: Arc<HcBackend>,
    project: ProjectConfig,
    processor: IntentProcessor,
}

async fn setup_env(max_parallel: usize) -> TestEnv {
    let srv = spawn_spool().await;
    let client = Client::new(&srv.base_url, SECRET_TOKEN);
    let repo = init_temp_git_repo();
    let wt_root = TempDir::new().unwrap();
    let omh_dir = repo.path().join(".omh");
    fs::create_dir_all(&omh_dir).unwrap();

    let runner = FakeHcRunner::new(omh_dir.clone());
    let backend =
        Arc::new(HcBackend::new(runner.clone()).with_poll_interval(Duration::from_millis(10)));

    let project = ProjectConfig {
        code: "omh".into(),
        repo: repo.path().to_path_buf(),
        worktree_root: wt_root.path().to_path_buf(),
        prefix: "omh".into(),
    };
    let processor = IntentProcessor::new(
        project.clone(),
        client.clone(),
        backend.clone(),
        max_parallel,
    )
    .with_omh_dir(omh_dir.clone())
    .with_timeouts(Duration::from_secs(5), Duration::from_secs(5));

    TestEnv {
        _srv: srv,
        _repo: repo,
        wt_root,
        omh_dir,
        client,
        runner,
        backend,
        project,
        processor,
    }
}

async fn seed_draft(omh_dir: &Path, client: &Client, batch: &str, run: &str, owns: &str) -> String {
    let body = format!("# {run}\nowns: {owns}\n");
    let digest = draft_digest(&body);
    let run_dir = omh_dir.join("runs").join(run);
    fs::create_dir_all(&run_dir).unwrap();
    fs::write(run_dir.join("draft.md"), &body).unwrap();
    client
        .put(
            &format!("omh/batches/{batch}/drafts/{run}.md"),
            format!(
                "---\nrun: {run}\ndigest: {digest}\ncovers: [req-1]\nupdated_at: \"2026-12-19T00:00:00Z\"\n---\n{body}"
            ),
            Precondition::None,
        )
        .await
        .unwrap();
    digest
}

#[tokio::test]
async fn intent_triage_revise_approve_cancel_health_and_secret_safety() {
    let env = setup_env(1).await;

    // Seed a request document containing a prompt-injection sentinel string.
    let sentinel = "PROMPT_INJECTION_DO_NOT_PASTE_INTO_LEAD";
    env.client
        .put(
            "omh/requests/req-1.md",
            format!("# Req 1\n\n{sentinel}\n"),
            Precondition::None,
        )
        .await
        .unwrap();

    // 1. Triage intent -> creates status.md, starts triage lead, sends fixed template (NO request body).
    let k1 = format!("omh/batches/b1/intent/{ULID_1}.md");
    env.client
        .put(
            &k1,
            format!("---\nkind: triage\nrequests: [req-1]\n---\n{sentinel}\n"),
            Precondition::None,
        )
        .await
        .unwrap();

    assert!(env.processor.process_intent_key(&k1).await.unwrap());
    // Duplicate delivery of the same ULID is a no-op.
    assert!(!env.processor.process_intent_key(&k1).await.unwrap());

    let status_doc = env
        .client
        .get("omh/batches/b1/status.md")
        .await
        .unwrap()
        .unwrap();
    let (st, _) = parse_status_md(&status_doc.content).unwrap();
    assert_eq!(st.triage_lead.as_deref(), Some("hc:t1"));
    assert_eq!(st.requests, vec!["req-1"]);
    assert!(st.processed_intents.contains(ULID_1));

    // Verify sent triage prompt does NOT contain the request body sentinel.
    let sent_triage = env
        .runner
        .calls()
        .into_iter()
        .find(|(_, args)| args.first().map(String::as_str) == Some("send"))
        .expect("triage prompt should have been sent");
    let triage_text = sent_triage.1.last().unwrap();
    assert!(triage_text.contains("omh/requests/req-1.md"));
    assert!(!triage_text.contains(sentinel));

    // 2. Non-whitelisted intent kind is rejected and recorded as processed.
    let k2 = format!("omh/batches/b1/intent/{ULID_2}.md");
    env.client
        .put(
            &k2,
            "---\nkind: run_shell\n---\nrm -rf /\n",
            Precondition::None,
        )
        .await
        .unwrap();
    assert!(env.processor.process_intent_key(&k2).await.unwrap());
    let logs = env.client.list("omh/batches/b1/log/").await.unwrap();
    let mut found_rejected = false;
    for entry in &logs {
        let doc = env.client.get(&entry.key).await.unwrap().unwrap();
        if doc.content.contains(&format!("rejected intent {ULID_2}")) {
            found_rejected = true;
        }
    }
    assert!(found_rejected, "expected rejected intent log entry");

    // 3. Revise intent -> routes to the same triage lead (`hc:t1`) with fixed template.
    env.client
        .put(
            "omh/batches/b1/feedback/fb1.md",
            "please split task 2\n",
            Precondition::None,
        )
        .await
        .unwrap();
    let k3 = format!("omh/batches/b1/intent/{ULID_3}.md");
    env.client
        .put(
            &k3,
            "---\nkind: revise\nrun: run-1\nfeedback: omh/batches/b1/feedback/fb1.md\n---\n",
            Precondition::None,
        )
        .await
        .unwrap();
    assert!(env.processor.process_intent_key(&k3).await.unwrap());
    let send_calls: Vec<_> = env
        .runner
        .calls()
        .into_iter()
        .filter(|(_, args)| args.first().map(String::as_str) == Some("send"))
        .collect();
    assert_eq!(send_calls.len(), 2);
    assert_eq!(send_calls[1].1[2], "t1");
    assert!(send_calls[1].1[3].contains("omh/batches/b1/feedback/fb1.md"));
    assert!(!send_calls[1].1[3].contains("please split task 2"));

    // Seed mirrored draft for run-1 and run-2 (with owns overlap test).
    let d1 = seed_draft(&env.omh_dir, &env.client, "b1", "run-1", "src/a.rs").await;
    let d2 = seed_draft(&env.omh_dir, &env.client, "b1", "run-2", "src/a.rs").await;

    // 4. Approve with wrong digest -> rejected, no approval file written.
    let k4 = format!("omh/batches/b1/intent/{ULID_4}.md");
    env.client
        .put(
            &k4,
            "---\nkind: approve\nrun: run-1\ndigest: 12345678\n---\n",
            Precondition::None,
        )
        .await
        .unwrap();
    env.processor.process_intent_key(&k4).await.unwrap();
    assert!(!env.omh_dir.join("approvals/run-1").exists());

    // 5. Approve with matching digest -> worktree created under wt_root, lead started with OMH_RUN,
    //    approval file written with digest ONLY AFTER ready and lead.json match.
    let k5 = format!("omh/batches/b1/intent/{ULID_5}.md");
    env.client
        .put(
            &k5,
            format!("---\nkind: approve\nrun: run-1\ndigest: {d1}\n---\n"),
            Precondition::None,
        )
        .await
        .unwrap();
    env.processor.process_intent_key(&k5).await.unwrap();

    assert!(Path::new(&env.wt_root.path().join("run-1")).exists());
    assert!(!env.runner.approval_existed_before_ready());
    assert_eq!(
        fs::read_to_string(env.omh_dir.join("approvals/run-1")).unwrap(),
        format!("{d1}\n")
    );

    let run_start = env
        .runner
        .calls()
        .into_iter()
        .find(|(_, args)| {
            args.first().map(String::as_str) == Some("run")
                && args.iter().any(|a| a == "OMH_RUN=run-1")
        })
        .expect("execution lead should have been started with OMH_RUN=run-1");
    assert!(run_start.1.iter().any(|a| a == "batch=b1"));

    // 6. Second approve while run-1 is active (max_parallel=1 and owns overlap) -> queued.
    let k6 = format!("omh/batches/b1/intent/{ULID_6}.md");
    env.client
        .put(
            &k6,
            format!("---\nkind: approve\nrun: run-2\ndigest: {d2}\n---\n"),
            Precondition::None,
        )
        .await
        .unwrap();
    env.processor.process_intent_key(&k6).await.unwrap();
    let st_after_q = parse_status_md(
        &env.client
            .get("omh/batches/b1/status.md")
            .await
            .unwrap()
            .unwrap()
            .content,
    )
    .unwrap()
    .0;
    assert_eq!(st_after_q.runs["run-2"].state, "queued");

    // 7. Health loop: blocked logs once per episode (never sends); gone marks run gone.
    let mut health =
        HealthChecker::new(env.project.clone(), env.client.clone(), env.backend.clone());
    env.runner.set_terminal_state("hc:t2", "blocked");
    let logs_before_blocked = env.client.list("omh/batches/b1/log/").await.unwrap().len();
    health.tick().await.unwrap();
    health.tick().await.unwrap(); // second tick in same blocked episode must NOT duplicate log
    let logs_after_blocked = env.client.list("omh/batches/b1/log/").await.unwrap().len();
    assert_eq!(logs_after_blocked, logs_before_blocked + 1);

    env.runner.remove_terminal("hc:t2");
    health.tick().await.unwrap();
    let st_after_gone = parse_status_md(
        &env.client
            .get("omh/batches/b1/status.md")
            .await
            .unwrap()
            .unwrap()
            .content,
    )
    .unwrap()
    .0;
    assert_eq!(st_after_gone.runs["run-1"].state, "gone");

    // 8. Cancel batch -> closes triage lead `hc:t1` and marks runs cancelled.
    let k7 = format!("omh/batches/b1/intent/{ULID_7}.md");
    env.client
        .put(&k7, "---\nkind: cancel\n---\n", Precondition::None)
        .await
        .unwrap();
    env.processor.process_intent_key(&k7).await.unwrap();
    let st_final = parse_status_md(
        &env.client
            .get("omh/batches/b1/status.md")
            .await
            .unwrap()
            .unwrap()
            .content,
    )
    .unwrap()
    .0;
    assert_eq!(st_final.triage_lead, None);
    assert_eq!(st_final.runs["run-1"].state, "cancelled");
    assert!(
        env.runner
            .calls()
            .iter()
            .any(|(_, args)| args.first().map(String::as_str) == Some("kill")
                && args.last().map(String::as_str) == Some("t1"))
    );

    // 9. Security check: NO CLI argv ever contained the spool secret token.
    for (prog, args) in env.runner.calls() {
        assert!(!prog.contains(SECRET_TOKEN));
        for a in args {
            assert!(
                !a.contains(SECRET_TOKEN),
                "spool token leaked into argv: {a}"
            );
        }
    }
}

#[tokio::test]
async fn readme_in_intent_dir_does_not_poison_processing() {
    let env = setup_env(2).await;

    // Write README.md (non-ULID, lexicographically > all ULIDs) into intent/.
    env.client
        .put(
            "omh/batches/b1/intent/README.md",
            "# Intents\nDo not process me.\n",
            Precondition::None,
        )
        .await
        .unwrap();

    // Processing README.md directly must be ignored without creating status.md.
    assert!(
        !env.processor
            .process_intent_key("omh/batches/b1/intent/README.md")
            .await
            .unwrap()
    );
    assert!(
        env.client
            .get("omh/batches/b1/status.md")
            .await
            .unwrap()
            .is_none(),
        "README.md must not create or mutate status.md"
    );

    // Now write a valid ULID intent and scan -> must still be processed!
    let k1 = format!("omh/batches/b1/intent/{ULID_1}.md");
    env.client
        .put(
            &k1,
            "---\nkind: triage\nrequests: [req-1]\n---\n",
            Precondition::None,
        )
        .await
        .unwrap();

    let count = env.processor.scan_pending_intents().await.unwrap();
    assert_eq!(count, 1);

    let doc = env
        .client
        .get("omh/batches/b1/status.md")
        .await
        .unwrap()
        .unwrap();
    let (st, _) = parse_status_md(&doc.content).unwrap();
    assert_eq!(st.triage_lead.as_deref(), Some("hc:t1"));
    assert!(st.processed_intents.contains(ULID_1));
    assert!(!st.processed_intents.contains("README"));
    assert_eq!(st.intent_cursor, None);
}

#[tokio::test]
async fn out_of_order_ulids_are_both_processed() {
    let env = setup_env(2).await;
    let d1 = seed_draft(&env.omh_dir, &env.client, "b1", "run-1", "src/a.rs").await;
    let d2 = seed_draft(&env.omh_dir, &env.client, "b1", "run-2", "src/b.rs").await;

    // Process the HIGHER ULID first, then the LOWER ULID (lowercase to also verify normalization).
    let high_key = format!("omh/batches/b1/intent/{ULID_5}.md");
    let low_key = format!("omh/batches/b1/intent/{}.md", ULID_1.to_ascii_lowercase());

    env.client
        .put(
            &high_key,
            format!("---\nkind: approve\nrun: run-2\ndigest: {d2}\n---\n"),
            Precondition::None,
        )
        .await
        .unwrap();
    assert!(env.processor.process_intent_key(&high_key).await.unwrap());

    env.client
        .put(
            &low_key,
            format!("---\nkind: approve\nrun: run-1\ndigest: {d1}\n---\n"),
            Precondition::None,
        )
        .await
        .unwrap();
    assert!(
        env.processor.process_intent_key(&low_key).await.unwrap(),
        "lower ULID arriving after higher ULID must still be processed"
    );

    // Re-processing either one is a no-op.
    assert!(!env.processor.process_intent_key(&high_key).await.unwrap());
    assert!(!env.processor.process_intent_key(&low_key).await.unwrap());

    let doc = env
        .client
        .get("omh/batches/b1/status.md")
        .await
        .unwrap()
        .unwrap();
    let (st, _) = parse_status_md(&doc.content).unwrap();
    assert_eq!(st.runs["run-1"].state, "approved");
    assert_eq!(st.runs["run-2"].state, "approved");
    assert!(st.processed_intents.contains(ULID_1));
    assert!(st.processed_intents.contains(ULID_5));
}

#[tokio::test]
async fn replay_after_mid_approve_failure_starts_exactly_one_lead() {
    let env = setup_env(2).await;
    let d1 = seed_draft(&env.omh_dir, &env.client, "b1", "run-1", "src/a.rs").await;

    let key = format!("omh/batches/b1/intent/{ULID_1}.md");
    env.client
        .put(
            &key,
            format!("---\nkind: approve\nrun: run-1\ndigest: {d1}\n---\n"),
            Precondition::None,
        )
        .await
        .unwrap();

    // Inject a failure on the first `hc get` (during `wait_ready`, right after `hc run` succeeded).
    env.runner.fail_next_gets(1);
    let err = env.processor.process_intent_key(&key).await;
    assert!(err.is_err(), "first attempt should fail during wait_ready");
    assert_eq!(env.runner.run_call_count(), 1);

    // Verify status.md recorded `launching` + lead + worktree before failing.
    let mid_doc = env
        .client
        .get("omh/batches/b1/status.md")
        .await
        .unwrap()
        .unwrap();
    let (mid_st, _) = parse_status_md(&mid_doc.content).unwrap();
    assert_eq!(mid_st.runs["run-1"].state, "launching");
    assert_eq!(mid_st.runs["run-1"].lead.as_deref(), Some("hc:t1"));
    assert!(mid_st.runs["run-1"].worktree.is_some());
    assert!(!mid_st.processed_intents.contains(ULID_1));

    // Replay the same intent -> must recover the live lead and NOT start a second one!
    assert!(env.processor.process_intent_key(&key).await.unwrap());
    assert_eq!(
        env.runner.run_call_count(),
        1,
        "replay must not start a second lead"
    );

    let final_doc = env
        .client
        .get("omh/batches/b1/status.md")
        .await
        .unwrap()
        .unwrap();
    let (final_st, _) = parse_status_md(&final_doc.content).unwrap();
    assert_eq!(final_st.runs["run-1"].state, "approved");
    assert_eq!(final_st.runs["run-1"].lead.as_deref(), Some("hc:t1"));
    assert!(final_st.processed_intents.contains(ULID_1));
    assert_eq!(
        fs::read_to_string(env.omh_dir.join("approvals/run-1")).unwrap(),
        format!("{d1}\n")
    );
}

#[tokio::test]
async fn second_approve_for_same_run_with_live_lead_starts_no_lead() {
    let env = setup_env(2).await;
    let d1 = seed_draft(&env.omh_dir, &env.client, "b1", "run-1", "src/a.rs").await;

    // First approve starts the execution lead and writes the approval file.
    let k1 = format!("omh/batches/b1/intent/{ULID_1}.md");
    env.client
        .put(
            &k1,
            format!("---\nkind: approve\nrun: run-1\ndigest: {d1}\n---\n"),
            Precondition::None,
        )
        .await
        .unwrap();
    assert!(env.processor.process_intent_key(&k1).await.unwrap());
    assert_eq!(env.runner.run_call_count(), 1);
    assert_eq!(
        fs::read_to_string(env.omh_dir.join("approvals/run-1")).unwrap(),
        format!("{d1}\n")
    );

    // Simulate oh-my-herdr consuming the approval file and moving draft.md -> plan.md.
    fs::remove_file(env.omh_dir.join("approvals/run-1")).unwrap();
    fs::rename(
        env.omh_dir.join("runs/run-1/draft.md"),
        env.omh_dir.join("runs/run-1/plan.md"),
    )
    .unwrap();

    // Second approve (new ULID) with same digest after draft consumed ->
    // starts NO new lead, writes NO approval file, logs "duplicate approve ignored".
    let k2 = format!("omh/batches/b1/intent/{ULID_2}.md");
    env.client
        .put(
            &k2,
            format!("---\nkind: approve\nrun: run-1\ndigest: {d1}\n---\n"),
            Precondition::None,
        )
        .await
        .unwrap();
    assert!(env.processor.process_intent_key(&k2).await.unwrap());
    assert_eq!(
        env.runner.run_call_count(),
        1,
        "second approve for live lead must not start another lead"
    );
    assert!(
        !env.omh_dir.join("approvals/run-1").exists(),
        "duplicate approve after draft consumed must NOT re-drop approval file"
    );

    let logs = env.client.list("omh/batches/b1/log/").await.unwrap();
    let mut found_dup_log = false;
    for entry in &logs {
        let doc = env.client.get(&entry.key).await.unwrap().unwrap();
        if doc.content.contains("duplicate approve ignored") {
            found_dup_log = true;
        }
    }
    assert!(
        found_dup_log,
        "expected 'duplicate approve ignored' log line"
    );

    // Third approve with a DIFFERENT digest (after draft updated) while live lead is still running -> rejected, no new lead, no new approval file.
    let d_new = seed_draft(&env.omh_dir, &env.client, "b1", "run-1", "src/b.rs").await;
    assert_ne!(d_new, d1);
    let k3 = format!("omh/batches/b1/intent/{ULID_3}.md");
    env.client
        .put(
            &k3,
            format!("---\nkind: approve\nrun: run-1\ndigest: {d_new}\n---\n"),
            Precondition::None,
        )
        .await
        .unwrap();
    assert!(env.processor.process_intent_key(&k3).await.unwrap());
    assert_eq!(env.runner.run_call_count(), 1);
    assert!(
        !env.omh_dir.join("approvals/run-1").exists(),
        "mismatched digest approve for live lead must be rejected"
    );
}

#[tokio::test]
async fn triage_twice_starts_only_one_triage_lead() {
    let env = setup_env(2).await;

    let k1 = format!("omh/batches/b1/intent/{ULID_1}.md");
    env.client
        .put(
            &k1,
            "---\nkind: triage\nrequests: [req-1]\n---\n",
            Precondition::None,
        )
        .await
        .unwrap();
    assert!(env.processor.process_intent_key(&k1).await.unwrap());
    assert_eq!(env.runner.run_call_count(), 1);

    let k2 = format!("omh/batches/b1/intent/{ULID_2}.md");
    env.client
        .put(
            &k2,
            "---\nkind: triage\nrequests: [req-1, req-2]\n---\n",
            Precondition::None,
        )
        .await
        .unwrap();
    assert!(env.processor.process_intent_key(&k2).await.unwrap());
    assert_eq!(
        env.runner.run_call_count(),
        1,
        "second triage with live triage_lead must reuse it"
    );

    let doc = env
        .client
        .get("omh/batches/b1/status.md")
        .await
        .unwrap()
        .unwrap();
    let (st, _) = parse_status_md(&doc.content).unwrap();
    assert_eq!(st.triage_lead.as_deref(), Some("hc:t1"));
    assert_eq!(st.requests, vec!["req-1", "req-2"]);
}

#[tokio::test]
async fn unparsable_status_md_is_not_overwritten() {
    let env = setup_env(2).await;

    // Case 1: Valid YAML (accepted by spool), but invalid BatchStatus schema
    // (run entry missing required `state` field).
    let bad_schema = "---\nruns:\n  run-1:\n    lead: \"hc:t1\"\n---\n\n# Important Notes\n";
    env.client
        .put("omh/batches/b1/status.md", bad_schema, Precondition::None)
        .await
        .unwrap();

    // Case 2: Existing status.md without YAML frontmatter.
    let no_frontmatter = "# Plain markdown without frontmatter\n";
    env.client
        .put(
            "omh/batches/b2/status.md",
            no_frontmatter,
            Precondition::None,
        )
        .await
        .unwrap();

    // Intent processing must return an error and NOT overwrite either status.md.
    let k1 = format!("omh/batches/b1/intent/{ULID_1}.md");
    env.client
        .put(
            &k1,
            "---\nkind: triage\nrequests: [req-1]\n---\n",
            Precondition::None,
        )
        .await
        .unwrap();
    assert!(env.processor.process_intent_key(&k1).await.is_err());

    let k2 = format!("omh/batches/b2/intent/{ULID_2}.md");
    env.client
        .put(
            &k2,
            "---\nkind: triage\nrequests: [req-2]\n---\n",
            Precondition::None,
        )
        .await
        .unwrap();
    assert!(env.processor.process_intent_key(&k2).await.is_err());

    // Health tick must skip both unparsable batches and NOT overwrite either status.md.
    let mut health =
        HealthChecker::new(env.project.clone(), env.client.clone(), env.backend.clone());
    health.tick().await.unwrap();

    let after_b1 = env
        .client
        .get("omh/batches/b1/status.md")
        .await
        .unwrap()
        .unwrap();
    assert_eq!(
        after_b1.content, bad_schema,
        "unparsable schema status.md must never be overwritten"
    );

    let after_b2 = env
        .client
        .get("omh/batches/b2/status.md")
        .await
        .unwrap()
        .unwrap();
    assert_eq!(
        after_b2.content, no_frontmatter,
        "frontmatter-less status.md must never be overwritten"
    );
}

#[tokio::test]
async fn lead_json_w1_p10_does_not_satisfy_w1_p1_and_checks_root() {
    let dir = TempDir::new().unwrap();
    let omh_dir = dir.path().join(".omh");
    let wt_expected = dir.path().join("wt-run-1");
    let wt_other = dir.path().join("wt-other");
    fs::create_dir_all(omh_dir.join("runs/run-1")).unwrap();
    fs::create_dir_all(&wt_expected).unwrap();
    fs::create_dir_all(&wt_other).unwrap();

    let lead_json = omh_dir.join("runs/run-1/lead.json");

    // Substring match `w1:p10` must NOT satisfy `w1:p1`.
    fs::write(
        &lead_json,
        json!({ "pane": "w1:p10", "root": wt_expected }).to_string(),
    )
    .unwrap();
    assert!(!lead_json_matches(&omh_dir, "run-1", "w1:p1", &wt_expected));

    // Exact pane but wrong root must NOT satisfy.
    fs::write(
        &lead_json,
        json!({ "pane": "w1:p1", "root": wt_other }).to_string(),
    )
    .unwrap();
    assert!(!lead_json_matches(&omh_dir, "run-1", "w1:p1", &wt_expected));

    // Exact pane but missing root must NOT satisfy.
    fs::write(&lead_json, json!({ "pane": "w1:p1" }).to_string()).unwrap();
    assert!(!lead_json_matches(&omh_dir, "run-1", "w1:p1", &wt_expected));

    // Exact pane AND matching canonical root MUST satisfy.
    fs::write(
        &lead_json,
        json!({ "pane": "w1:p1", "root": wt_expected }).to_string(),
    )
    .unwrap();
    assert!(lead_json_matches(&omh_dir, "run-1", "w1:p1", &wt_expected));
}

#[tokio::test]
async fn intent_written_between_startup_scan_and_watch_is_processed() {
    let env = setup_env(2).await;

    // 1. Capture cursor FIRST (as `IntentProcessor::run` does).
    let start_cursor = env.processor.capture_event_cursor().await.unwrap();

    // 2. Run startup scan (nothing pending yet).
    env.processor.reconcile_startup().await.unwrap();

    // 3. Write an intent in the gap AFTER startup scan completed and BEFORE watch starts.
    let gap_key = format!("omh/batches/b1/intent/{ULID_1}.md");
    env.client
        .put(
            &gap_key,
            "---\nkind: triage\nrequests: [req-gap]\n---\n",
            Precondition::None,
        )
        .await
        .unwrap();

    // 4. Start watch_from(start_cursor) and wait for the gap intent to be processed.
    let (tx, rx) = oneshot::channel::<()>();
    let client = env.client.clone();
    let processor = env.processor;
    let watch_task = tokio::spawn(async move {
        processor
            .watch_from(start_cursor, async {
                let _ = rx.await;
            })
            .await;
    });

    let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
    let mut processed = false;
    while tokio::time::Instant::now() < deadline {
        if let Some(doc) = client.get("omh/batches/b1/status.md").await.unwrap()
            && let Ok((st, _)) = parse_status_md(&doc.content)
            && st.processed_intents.contains(ULID_1)
        {
            assert_eq!(st.requests, vec!["req-gap"]);
            processed = true;
            break;
        }
        tokio::time::sleep(Duration::from_millis(25)).await;
    }

    let _ = tx.send(());
    watch_task.await.unwrap();
    assert!(
        processed,
        "intent written between startup scan and watch must be processed"
    );
}

#[tokio::test]
async fn failing_intent_or_lead_does_not_abort_scan_or_health_tick() {
    let env = setup_env(2).await;

    // Batch b1 has an unparsable BatchStatus schema; batch b2 is healthy.
    env.client
        .put(
            "omh/batches/b1/status.md",
            "---\nrequests: not-a-list\n---\n",
            Precondition::None,
        )
        .await
        .unwrap();

    let k_b1 = format!("omh/batches/b1/intent/{ULID_1}.md");
    let k_b2 = format!("omh/batches/b2/intent/{ULID_2}.md");
    env.client
        .put(
            &k_b1,
            "---\nkind: triage\nrequests: [req-1]\n---\n",
            Precondition::None,
        )
        .await
        .unwrap();
    env.client
        .put(
            &k_b2,
            "---\nkind: triage\nrequests: [req-2]\n---\n",
            Precondition::None,
        )
        .await
        .unwrap();

    // Scan must continue past b1's error and process b2!
    let processed = env.processor.scan_pending_intents().await.unwrap();
    assert_eq!(processed, 1);

    let b2_doc = env
        .client
        .get("omh/batches/b2/status.md")
        .await
        .unwrap()
        .unwrap();
    let (b2_st, _) = parse_status_md(&b2_doc.content).unwrap();
    assert_eq!(b2_st.triage_lead.as_deref(), Some("hc:t1"));

    // Health tick: inject a backend error on b2's triage lead, and add a healthy b3 with a gone triage lead.
    env.runner.set_error_addr("hc:t1");
    env.client
        .put(
            "omh/batches/b3/status.md",
            "---\ntriage_lead: \"hc:t99\"\n---\n\n# b3\n",
            Precondition::None,
        )
        .await
        .unwrap();

    let mut health =
        HealthChecker::new(env.project.clone(), env.client.clone(), env.backend.clone());
    health.tick().await.unwrap();

    // b3's gone triage lead must have been cleared despite b1's corrupt status.md and b2's backend error!
    let b3_doc = env
        .client
        .get("omh/batches/b3/status.md")
        .await
        .unwrap()
        .unwrap();
    let (b3_st, _) = parse_status_md(&b3_doc.content).unwrap();
    assert_eq!(b3_st.triage_lead, None);
}

#[tokio::test]
async fn failed_intents_from_startup_scan_and_watch_are_retried_without_restart() {
    let env = setup_env(2).await;
    let processor = env
        .processor
        .with_retry_backoff(Duration::from_millis(25), Duration::from_millis(100));

    // Path A: startup scan failure on ULID_1 (transient `hc get` error during wait_ready).
    let k1 = format!("omh/batches/b1/intent/{ULID_1}.md");
    env.client
        .put(
            &k1,
            "---\nkind: triage\nrequests: [req-startup-retry]\n---\n",
            Precondition::None,
        )
        .await
        .unwrap();

    let start_cursor = processor.capture_event_cursor().await.unwrap();
    env.runner.fail_next_gets(1);
    assert_eq!(processor.scan_pending_intents().await.unwrap(), 0);
    assert_eq!(processor.pending_retry_count(), 1);

    // Start watch_from; the retry timer must drain ULID_1 without any restart.
    let (tx, rx) = oneshot::channel::<()>();
    let client = env.client.clone();
    let watch_task = tokio::spawn(async move {
        processor
            .watch_from(start_cursor, async {
                let _ = rx.await;
            })
            .await;
    });

    let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
    let mut startup_recovered = false;
    while tokio::time::Instant::now() < deadline {
        if let Some(doc) = client.get("omh/batches/b1/status.md").await.unwrap()
            && let Ok((st, _)) = parse_status_md(&doc.content)
            && st.processed_intents.contains(ULID_1)
        {
            startup_recovered = true;
            break;
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    assert!(
        startup_recovered,
        "startup scan failed intent must be retried by watch loop without restart"
    );

    // Path B: watch-time failure on ULID_2 (new approve intent fails transiently on first delivery).
    let d1 = seed_draft(&env.omh_dir, &env.client, "b1", "run-retry", "src/r.rs").await;
    env.runner.fail_next_gets(1);
    let k2 = format!("omh/batches/b1/intent/{ULID_2}.md");
    env.client
        .put(
            &k2,
            format!("---\nkind: approve\nrun: run-retry\ndigest: {d1}\n---\n"),
            Precondition::None,
        )
        .await
        .unwrap();

    let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
    let mut watch_recovered = false;
    while tokio::time::Instant::now() < deadline {
        if let Some(doc) = client.get("omh/batches/b1/status.md").await.unwrap()
            && let Ok((st, _)) = parse_status_md(&doc.content)
            && st.processed_intents.contains(ULID_2)
            && st
                .runs
                .get("run-retry")
                .is_some_and(|r| r.state == "approved")
        {
            watch_recovered = true;
            break;
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
    }

    let _ = tx.send(());
    watch_task.await.unwrap();
    assert!(
        watch_recovered,
        "watch-time failed intent must be retried by timer without restart"
    );
}

#[tokio::test]
async fn legacy_intent_cursor_readme_and_lowercase_ulid_handled_on_load() {
    let env = setup_env(2).await;

    // Case 1: Legacy status.md with `intent_cursor: README` must drop the invalid cursor
    // so new intents in b1 are processed instead of skipped forever.
    env.client
        .put(
            "omh/batches/b1/status.md",
            "---\nintent_cursor: README\n---\n\n# b1\n",
            Precondition::None,
        )
        .await
        .unwrap();
    let k1 = format!("omh/batches/b1/intent/{ULID_1}.md");
    env.client
        .put(
            &k1,
            "---\nkind: triage\nrequests: [req-b1]\n---\n",
            Precondition::None,
        )
        .await
        .unwrap();

    // Case 2: Legacy status.md with lowercase ULID `intent_cursor` must normalize to uppercase
    // so ULID_1 is treated as processed (<= cursor) while ULID_2 (> cursor) IS processed.
    env.client
        .put(
            "omh/batches/b2/status.md",
            format!(
                "---\nintent_cursor: {}\n---\n\n# b2\n",
                ULID_1.to_ascii_lowercase()
            ),
            Precondition::None,
        )
        .await
        .unwrap();
    let k2_old = format!("omh/batches/b2/intent/{ULID_1}.md");
    let k2_new = format!("omh/batches/b2/intent/{ULID_2}.md");
    env.client
        .put(
            &k2_old,
            "---\nkind: triage\nrequests: [req-old]\n---\n",
            Precondition::None,
        )
        .await
        .unwrap();
    env.client
        .put(
            &k2_new,
            "---\nkind: triage\nrequests: [req-new]\n---\n",
            Precondition::None,
        )
        .await
        .unwrap();

    let processed = env.processor.scan_pending_intents().await.unwrap();
    assert_eq!(processed, 2, "expected b1/ULID_1 and b2/ULID_2 to process");

    let (b1_st, _) = parse_status_md(
        &env.client
            .get("omh/batches/b1/status.md")
            .await
            .unwrap()
            .unwrap()
            .content,
    )
    .unwrap();
    assert_eq!(b1_st.intent_cursor, None);
    assert!(b1_st.processed_intents.contains(ULID_1));
    assert_eq!(b1_st.requests, vec!["req-b1"]);

    let (b2_st, _) = parse_status_md(
        &env.client
            .get("omh/batches/b2/status.md")
            .await
            .unwrap()
            .unwrap()
            .content,
    )
    .unwrap();
    assert_eq!(b2_st.intent_cursor.as_deref(), Some(ULID_1));
    assert!(b2_st.processed_intents.contains(ULID_2));
    assert_eq!(b2_st.requests, vec!["req-new"]);
}

#[tokio::test]
async fn pruning_over_512_processed_intents_does_not_skip_older_pending_ulid() {
    let env = setup_env(2).await;

    // Build 515 valid ULIDs all strictly greater than ULID_1.
    let mut processed_list = String::new();
    for i in 10u32..525u32 {
        let ulid = format!("01JFA00000000000000000{i:04}");
        processed_list.push_str(&format!("  - {ulid}\n"));
    }
    env.client
        .put(
            "omh/batches/b1/status.md",
            format!("---\nprocessed_intents:\n{processed_list}---\n\n# b1\n"),
            Precondition::None,
        )
        .await
        .unwrap();

    // Place an older unprocessed intent (ULID_1) in spool, and a brand-new intent (ULID_530)
    // whose processing will trigger `record_processed_intent` -> `prune_processed_intents`.
    let old_key = format!("omh/batches/b1/intent/{ULID_1}.md");
    env.client
        .put(
            &old_key,
            "---\nkind: triage\nrequests: [req-older]\n---\n",
            Precondition::None,
        )
        .await
        .unwrap();

    let newest_ulid = "01JFA000000000000000000530";
    let new_key = format!("omh/batches/b1/intent/{newest_ulid}.md");
    env.client
        .put(&new_key, "---\nkind: run_shell\n---\n", Precondition::None)
        .await
        .unwrap();

    // Process the newest intent first (>512 processed entries exist).
    assert!(env.processor.process_intent_key(&new_key).await.unwrap());

    // Watermark must NOT have advanced at or past ULID_1.
    let (mid_st, _) = parse_status_md(
        &env.client
            .get("omh/batches/b1/status.md")
            .await
            .unwrap()
            .unwrap()
            .content,
    )
    .unwrap();
    assert!(
        mid_st.intent_cursor.as_deref().is_none_or(|w| w < ULID_1),
        "watermark {:?} must not advance past pending {ULID_1}",
        mid_st.intent_cursor
    );

    // Now scan pending intents -> older ULID_1 MUST still be processed!
    let count = env.processor.scan_pending_intents().await.unwrap();
    assert_eq!(count, 1);

    let (final_st, _) = parse_status_md(
        &env.client
            .get("omh/batches/b1/status.md")
            .await
            .unwrap()
            .unwrap()
            .content,
    )
    .unwrap();
    assert_eq!(final_st.requests, vec!["req-older"]);
    assert!(final_st.triage_lead.is_some());
    // Once ULID_1 is processed, pruning is free to bound processed_intents <= 512.
    assert!(final_st.processed_intents.len() <= 512);
}

#[tokio::test]
async fn approve_for_terminal_run_is_rejected_and_logged() {
    let env = setup_env(2).await;

    for (idx, state) in ["finished", "closed", "cancelled", "gone"]
        .iter()
        .enumerate()
    {
        let batch = format!("b{idx}");
        let run = format!("run-{state}");
        let d = seed_draft(&env.omh_dir, &env.client, &batch, &run, "src/x.rs").await;

        env.client
            .put(
                &format!("omh/batches/{batch}/status.md"),
                format!("---\nruns:\n  {run}:\n    state: {state}\n---\n\n# {batch}\n"),
                Precondition::None,
            )
            .await
            .unwrap();

        let key = format!("omh/batches/{batch}/intent/{ULID_1}.md");
        env.client
            .put(
                &key,
                format!("---\nkind: approve\nrun: {run}\ndigest: {d}\n---\n"),
                Precondition::None,
            )
            .await
            .unwrap();

        assert!(env.processor.process_intent_key(&key).await.unwrap());
        assert_eq!(
            env.runner.run_call_count(),
            0,
            "approve for terminal state '{state}' must not start a lead"
        );
        assert!(
            !env.omh_dir.join("approvals").join(&run).exists(),
            "approve for terminal state '{state}' must not write an approval file"
        );

        let logs = env
            .client
            .list(&format!("omh/batches/{batch}/log/"))
            .await
            .unwrap();
        let mut found = false;
        for entry in &logs {
            let doc = env.client.get(&entry.key).await.unwrap().unwrap();
            if doc.content.contains(&format!(
                "rejected approve for {run}: run is in terminal state"
            )) {
                found = true;
            }
        }
        assert!(
            found,
            "expected terminal-state rejection log for state '{state}'"
        );
    }
}
