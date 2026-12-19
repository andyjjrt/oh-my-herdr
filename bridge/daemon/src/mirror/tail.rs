//! Append-only JSONL tailer for `.omh/events.jsonl` with offset + inode tracking.

use std::fs::{self, File};
use std::io::{Read, Seek, SeekFrom, Write};
#[cfg(unix)]
use std::os::unix::fs::MetadataExt;
use std::path::{Path, PathBuf};
use std::process::Command;

use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::mirror::MirrorError;

/// A single event line from `.omh/events.jsonl`.
#[derive(Debug, Clone, Deserialize)]
pub struct OmhEvent {
    #[serde(default)]
    pub at: String,
    #[serde(default)]
    pub run: Option<String>,
    pub event: String,
    #[serde(default)]
    pub session: Option<String>,
    #[serde(default)]
    pub digest: Option<String>,
    #[serde(default)]
    pub wave: Option<u64>,
    #[serde(default)]
    pub tasks: Option<Vec<String>>,
    #[serde(default)]
    pub worker: Option<String>,
    #[serde(default)]
    pub task: Option<String>,
    #[serde(default)]
    pub phase: Option<String>,
    #[serde(default)]
    pub verdict: Option<String>,
    #[serde(default)]
    pub forced: Option<bool>,
    #[serde(default)]
    pub lines: Option<usize>,
    #[serde(flatten)]
    pub extra: serde_json::Map<String, Value>,
}

/// Resolve the main checkout's `.omh` directory for `repo`.
///
/// Mirrors `claudecode/hooks/register.tsx:176-187`:
/// 1. If `OMH_DIR` env var is set and non-empty, use it.
/// 2. Otherwise run `git rev-parse --git-common-dir` in `repo` and resolve
///    `<common-dir>/../.omh` (handles linked worktrees sharing the main `.omh`).
/// 3. Fall back to `<repo>/.omh`.
pub fn resolve_omh_dir(repo: &Path) -> PathBuf {
    if let Ok(env_dir) = std::env::var("OMH_DIR")
        && !env_dir.trim().is_empty()
    {
        return PathBuf::from(env_dir);
    }

    if let Ok(output) = Command::new("git")
        .arg("-C")
        .arg(repo)
        .args(["rev-parse", "--git-common-dir"])
        .output()
        && output.status.success()
    {
        let raw = String::from_utf8_lossy(&output.stdout).trim().to_owned();
        if !raw.is_empty() {
            let common = PathBuf::from(&raw);
            let abs = if common.is_absolute() {
                common
            } else {
                repo.join(common)
            };
            if let Some(parent) = abs.parent() {
                return parent.join(".omh");
            }
        }
    }

    repo.join(".omh")
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
struct TailState {
    offset: u64,
    inode: Option<u64>,
}

/// A single complete line read from `events.jsonl`, carrying its byte range
/// so the caller can commit progress one event at a time after applying it.
#[derive(Debug, Clone)]
pub struct TailedEntry {
    /// Byte offset of the start of this line in `events.jsonl`.
    pub offset: u64,
    /// Byte offset immediately after this line's trailing `\n`.
    pub next_offset: u64,
    /// Inode of `events.jsonl` when this line was read (if available).
    pub inode: Option<u64>,
    /// Parsed event, or `None` for blank or malformed JSONL lines (already logged).
    pub event: Option<OmhEvent>,
}

/// Stateful tailer for `<omh_dir>/events.jsonl`.
///
/// Persists `(offset, inode)` atomically in `state_file`, ignores incomplete
/// trailing lines until terminated by `\n`, and resets to offset 0 when the
/// file is truncated or replaced (inode change).
///
/// Callers read pending lines with [`EventsTailer::read_pending`] and advance
/// the persisted cursor one entry at a time via [`EventsTailer::commit`] only
/// after each event has been fully applied.
pub struct EventsTailer {
    events_path: PathBuf,
    state_file: PathBuf,
    state: TailState,
}

impl EventsTailer {
    /// Open or initialize a tailer for `events_path`, loading saved cursor from `state_file`.
    ///
    /// If `state_file` exists but is corrupt (invalid JSON), logs a warning and
    /// resets to offset 0 so events are replayed (safe because mirror application
    /// is idempotent and deduplicates log entries).
    pub fn open(events_path: PathBuf, state_file: PathBuf) -> Result<Self, MirrorError> {
        let state = if state_file.exists() {
            let raw = fs::read_to_string(&state_file)?;
            match serde_json::from_str::<TailState>(&raw) {
                Ok(parsed) => parsed,
                Err(err) => {
                    tracing::warn!(
                        path = %state_file.display(),
                        error = %err,
                        "corrupt tail state file; resetting offset to 0 (idempotent replay)"
                    );
                    TailState::default()
                }
            }
        } else {
            TailState::default()
        };
        Ok(Self {
            events_path,
            state_file,
            state,
        })
    }

    /// Return the current committed byte offset into `events.jsonl`.
    #[must_use]
    pub fn offset(&self) -> u64 {
        self.state.offset
    }

    /// Read all newly completed JSONL lines since the last committed offset
    /// **without** advancing or persisting the offset.
    ///
    /// Call [`EventsTailer::commit`] after each entry is handled (or skipped).
    pub fn read_pending(&mut self) -> Result<Vec<TailedEntry>, MirrorError> {
        if !self.events_path.exists() {
            return Ok(Vec::new());
        }

        let meta = fs::metadata(&self.events_path)?;
        let file_len = meta.len();
        let current_inode = file_inode(&meta);

        let rotated = match (self.state.inode, current_inode) {
            (Some(prev), Some(curr)) => prev != curr,
            _ => false,
        };
        if rotated || file_len < self.state.offset {
            self.state.offset = 0;
            self.state.inode = current_inode;
            self.save_state()?;
        }

        let start_offset = self.state.offset;
        if file_len == start_offset {
            return Ok(Vec::new());
        }

        let mut file = File::open(&self.events_path)?;
        file.seek(SeekFrom::Start(start_offset))?;
        let mut buf = Vec::new();
        file.read_to_end(&mut buf)?;

        let Some(last_nl) = buf.iter().rposition(|&b| b == b'\n') else {
            // Partial line without trailing newline: wait until complete.
            return Ok(Vec::new());
        };

        let complete = &buf[..=last_nl];
        let mut entries = Vec::new();
        let mut pos = 0usize;
        for raw_line in complete.split_inclusive(|&b| b == b'\n') {
            let line_offset = start_offset + pos as u64;
            pos += raw_line.len();
            let next_offset = start_offset + pos as u64;

            let trimmed = raw_line.strip_suffix(b"\n").unwrap_or(raw_line);
            let line = trimmed.strip_suffix(b"\r").unwrap_or(trimmed);
            if line.is_empty() {
                entries.push(TailedEntry {
                    offset: line_offset,
                    next_offset,
                    inode: current_inode,
                    event: None,
                });
                continue;
            }
            match serde_json::from_slice::<OmhEvent>(line) {
                Ok(ev) => entries.push(TailedEntry {
                    offset: line_offset,
                    next_offset,
                    inode: current_inode,
                    event: Some(ev),
                }),
                Err(err) => {
                    tracing::warn!(
                        error = %err,
                        offset = line_offset,
                        path = %self.events_path.display(),
                        "skipping malformed JSONL line in events.jsonl"
                    );
                    entries.push(TailedEntry {
                        offset: line_offset,
                        next_offset,
                        inode: current_inode,
                        event: None,
                    });
                }
            }
        }

        Ok(entries)
    }

    /// Advance the in-memory cursor to `(next_offset, inode)` and atomically
    /// persist it to disk (tmp + fsync + rename + dir fsync).
    pub fn commit(&mut self, next_offset: u64, inode: Option<u64>) -> Result<(), MirrorError> {
        self.state.offset = next_offset;
        self.state.inode = inode;
        self.save_state()
    }

    fn save_state(&self) -> Result<(), MirrorError> {
        if let Some(parent) = self.state_file.parent() {
            fs::create_dir_all(parent)?;
        }
        let tmp = self.state_file.with_extension("json.tmp");
        let data = serde_json::to_vec(&self.state)?;
        let write_res = (|| -> Result<(), std::io::Error> {
            let mut f = File::create(&tmp)?;
            f.write_all(&data)?;
            f.sync_all()?;
            Ok(())
        })();
        if let Err(err) = write_res {
            let _ = fs::remove_file(&tmp);
            return Err(err.into());
        }
        if let Err(err) = fs::rename(&tmp, &self.state_file) {
            let _ = fs::remove_file(&tmp);
            return Err(err.into());
        }
        if let Some(parent) = self.state_file.parent() {
            sync_dir(parent)?;
        }
        Ok(())
    }
}

fn sync_dir(dir: &Path) -> Result<(), std::io::Error> {
    let d = File::open(dir)?;
    d.sync_all()
}

#[cfg(unix)]
fn file_inode(meta: &fs::Metadata) -> Option<u64> {
    Some(meta.ino())
}

#[cfg(not(unix))]
fn file_inode(_meta: &fs::Metadata) -> Option<u64> {
    None
}

#[cfg(test)]
mod tests {
    use std::fs::OpenOptions;
    use std::io::Write;

    use tempfile::TempDir;

    use super::*;

    #[test]
    fn handles_partial_line_and_truncation() {
        let dir = TempDir::new().unwrap();
        let events_path = dir.path().join("events.jsonl");
        let state_path = dir.path().join("state.json");

        let mut tailer = EventsTailer::open(events_path.clone(), state_path.clone()).unwrap();
        assert!(tailer.read_pending().unwrap().is_empty());

        // Write one complete line + one partial line without newline.
        fs::write(
            &events_path,
            "{\"at\":\"2026-01-01T00:00:00Z\",\"event\":\"draft\",\"run\":\"r1\",\"session\":\"w1:p1\"}\n{\"at\":\"2026-01-01T00:00:01Z\",\"event\":\"fin",
        )
        .unwrap();

        let batch1 = tailer.read_pending().unwrap();
        assert_eq!(batch1.len(), 1);
        let ev1 = batch1[0].event.as_ref().unwrap();
        assert_eq!(ev1.event, "draft");
        assert_eq!(ev1.run.as_deref(), Some("r1"));
        assert_eq!(tailer.offset(), 0, "offset must not advance before commit");

        tailer
            .commit(batch1[0].next_offset, batch1[0].inode)
            .unwrap();
        assert_eq!(tailer.offset(), batch1[0].next_offset);

        // Polling again before newline arrives yields nothing.
        assert!(tailer.read_pending().unwrap().is_empty());

        // Finish the partial line.
        {
            let mut f = OpenOptions::new().append(true).open(&events_path).unwrap();
            f.write_all(b"ished\",\"run\":\"r1\",\"session\":\"w1:p1\"}\n")
                .unwrap();
        }
        let batch2 = tailer.read_pending().unwrap();
        assert_eq!(batch2.len(), 1);
        assert_eq!(batch2[0].event.as_ref().unwrap().event, "finished");
        tailer
            .commit(batch2[0].next_offset, batch2[0].inode)
            .unwrap();

        // Reopen tailer: offset persisted, so nothing re-emitted.
        let mut tailer2 = EventsTailer::open(events_path.clone(), state_path).unwrap();
        assert!(tailer2.read_pending().unwrap().is_empty());

        // Truncate and write a shorter file: tailer resets to 0.
        fs::write(
            &events_path,
            "{\"at\":\"2026-01-02T00:00:00Z\",\"event\":\"closed\",\"run\":\"r2\"}\n",
        )
        .unwrap();
        let batch3 = tailer2.read_pending().unwrap();
        assert_eq!(batch3.len(), 1);
        let ev3 = batch3[0].event.as_ref().unwrap();
        assert_eq!(ev3.event, "closed");
        assert_eq!(ev3.run.as_deref(), Some("r2"));
        tailer2
            .commit(batch3[0].next_offset, batch3[0].inode)
            .unwrap();
    }

    #[test]
    fn corrupt_state_file_resets_to_zero() {
        let dir = TempDir::new().unwrap();
        let events_path = dir.path().join("events.jsonl");
        let state_path = dir.path().join("state.json");

        fs::write(&state_path, b"{not valid json!!!").unwrap();
        fs::write(
            &events_path,
            "{\"at\":\"2026-01-01T00:00:00Z\",\"event\":\"finished\",\"run\":\"r1\"}\n",
        )
        .unwrap();

        let mut tailer = EventsTailer::open(events_path, state_path.clone()).unwrap();
        assert_eq!(tailer.offset(), 0);
        let entries = tailer.read_pending().unwrap();
        assert_eq!(entries.len(), 1);
        assert_eq!(entries[0].event.as_ref().unwrap().event, "finished");

        tailer
            .commit(entries[0].next_offset, entries[0].inode)
            .unwrap();
        assert!(tailer.offset() > 0);
        // State file is now valid JSON and persists across reopen.
        let raw = fs::read_to_string(&state_path).unwrap();
        let parsed: TailState = serde_json::from_str(&raw).unwrap();
        assert_eq!(parsed.offset, tailer.offset());
    }
}
