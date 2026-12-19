//! Fixed prompt templates sent to leads.
//!
//! Security invariant: ONLY validated identifiers (`batch`, `run`, `request` IDs)
//! and validated spool keys are interpolated here. Request or feedback body text
//! is NEVER pasted into any prompt.

/// Fixed prompt sent to a batch's triage lead.
#[must_use]
pub fn triage_prompt(project_prefix: &str, batch: &str, requests: &[String]) -> String {
    let batch_path = if project_prefix.is_empty() {
        format!("batches/{batch}/")
    } else {
        format!("{project_prefix}/batches/{batch}/")
    };
    let req_keys: Vec<String> = requests
        .iter()
        .map(|id| {
            if project_prefix.is_empty() {
                format!("requests/{id}.md")
            } else {
                format!("{project_prefix}/requests/{id}.md")
            }
        })
        .collect();
    let req_list = req_keys.join(", ");

    format!(
        "/ulw 讀 spool 上 {batch_path} 的 triage intent 列出的 request（{req_list}，用 spool MCP 讀），依檔案範圍與相依關係分組，每組用 omh_status draft（各自不同 name）寫一份 draft；每份 draft 在標題下一行寫 \"covers: <request id>, …\"。寫完所有 draft 後停下等待，不要 approve。"
    )
}

/// Fixed prompt sent to a batch's triage lead to revise a specific run's draft.
#[must_use]
pub fn revise_prompt(feedback_key: &str, run: &str) -> String {
    format!(
        "/ulw 讀 spool 上的 {feedback_key}，依意見修改 run {run} 的 draft（omh_status draft 不帶 name 前先確認目前 run 是 {run}；若不是，說明並停止）。"
    )
}

/// Command sent to a live execution lead when cancelling a run.
#[must_use]
pub fn cancel_run_command(run: &str) -> String {
    format!("/omh close {run} force")
}
