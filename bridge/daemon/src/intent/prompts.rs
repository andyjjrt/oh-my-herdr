//! Fixed prompt templates sent to disposable triage and revise leads (v2).
//!
//! Security invariant: ONLY validated identifiers (`run`, `request` IDs) and
//! validated spool keys are interpolated here. Request or feedback body text
//! is NEVER pasted into any prompt.

/// Fixed prompt sent to a disposable triage lead.
#[must_use]
pub fn triage_prompt(project_prefix: &str, requests: &[String]) -> String {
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
        "/ulw 讀 spool 上的 request（{req_list}，用 spool MCP 讀），依檔案範圍與相依關係分組，每組用 omh_status draft（各自不同 name）寫一份 draft；每份 draft 在標題下一行寫 \"covers: <request id>, …\"。寫完所有 draft 後停下，不要 approve。"
    )
}

/// Fixed prompt sent to a disposable revise lead bound with `OMH_RUN=<run>`.
#[must_use]
pub fn revise_prompt(feedback_key: &str, run: &str) -> String {
    format!(
        "/ulw 讀 spool 上的 {feedback_key}（用 spool MCP 讀），依意見用 omh_status draft（不帶 name，本 session 已透過 OMH_RUN 綁定 run {run}）更新 draft。更新完成後停下，不要 approve。"
    )
}
