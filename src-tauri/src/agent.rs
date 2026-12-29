//! Requests from Claude Code to the app: `tm.mjs`, run by Claude inside an app tab, drops one JSON file per request;
//! the UI takes them one at a time, applies them and answers with a reply file.

use std::fs;
use std::io::ErrorKind;
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};
use tauri::AppHandle;

use crate::{applog, claude, persist, platform, pty};

/// Source of the tool Claude runs, written to the app data dir so tabs can reach it.
const TOOL_SCRIPT: &str = include_str!("tm.mjs");
const TOOL_FILE: &str = "tm.mjs";
const REQUESTS_DIR: &str = "agent-requests";
const REQUEST_VERSION: u64 = 1;
/// A request older than this is dropped. The tool gives up after 10 s (`tm.mjs`), so a request it reported as failed
/// never runs afterwards.
const MAX_REQUEST_AGE_MS: u64 = 8_000;
const MAX_LABEL_CHARS: usize = 64;

const NOT_READABLE: &str = "the request is not valid";
const OTHER_VERSION: &str = "this version of Terminal Manager does not understand the request";
const NO_FOLDER: &str = "the folder does not exist, or is not an absolute path";
const BAD_SESSION_NAME: &str =
    "the session name takes English or Spanish letters, digits, spaces and . _ -, starts with a letter or digit, and has up to 64 characters";
const BAD_SECTION_NAME: &str = "the section name is empty, too long (over 64 characters) or has control characters";
const BAD_TAB_NAME: &str = "the tab name is empty, too long (over 64 characters) or has control characters";
const BAD_TAB_ID: &str = "tab ids are numbers; run list to see them";

/// What a request asks for, as `tm.mjs` writes it and the UI reads it.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(tag = "op", rename_all = "kebab-case")]
pub enum Operation {
    List,
    Open { cwd: String, claude: Option<String>, section: Option<String> },
    Close { ids: Vec<String> },
    Move { ids: Vec<String>, section: Option<String> },
    Rename { target: String, name: String },
    SectionAdd { name: String },
    SectionDelete { section: String },
}

/// One validated request: its id, the tab it comes from and its operation.
#[derive(Clone, Debug, PartialEq, Serialize)]
pub struct AgentRequest {
    id: String,
    tab: String,
    #[serde(flatten)]
    operation: Operation,
}

fn requests_dir(app: &AppHandle) -> Result<PathBuf, String> {
    Ok(persist::root(app)?.join(REQUESTS_DIR))
}

/// Writes this build's tool into `root` and drops the requests and replies a previous run left there.
pub(crate) fn install_tool(root: &Path) {
    if let Err(e) = fs::remove_dir_all(root.join(REQUESTS_DIR)) {
        if e.kind() != ErrorKind::NotFound {
            applog::report("WARN", "agent", &format!("emptying the requests folder failed: {e}"));
        }
    }
    let path = root.join(TOOL_FILE);
    if fs::read_to_string(&path).is_ok_and(|installed| installed == TOOL_SCRIPT) {
        return;
    }
    if let Err(e) = persist::atomic_write(&path, TOOL_SCRIPT) {
        applog::report("ERROR", "agent", &format!("installing the tab tool failed: {e}"));
    }
}

/// The creation time in a request id, `<Unix ms>-<uuid>`; `None` for any other text, so a valid id is a safe file name.
fn request_time(id: &str) -> Option<u64> {
    let (time, uuid) = id.split_once('-')?;
    if !persist::is_uuid(uuid) || !time.chars().all(|c| c.is_ascii_digit()) {
        return None;
    }
    time.parse().ok()
}

/// `name` without outer spaces when the sidebar can show it as the label of a tab or a section.
fn label(name: &str) -> Option<String> {
    let trimmed = name.trim();
    let valid = !trimmed.is_empty()
        && trimmed.chars().count() <= MAX_LABEL_CHARS
        && !trimmed.chars().any(char::is_control);
    valid.then(|| trimmed.to_string())
}

fn section_name(name: &str) -> Result<String, &'static str> {
    label(name).ok_or(BAD_SECTION_NAME)
}

fn tab_id(id: String) -> Result<String, &'static str> {
    persist::is_tab_id(&id).then_some(id).ok_or(BAD_TAB_ID)
}

fn tab_ids(ids: Vec<String>) -> Result<Vec<String>, &'static str> {
    if ids.is_empty() {
        return Err(BAD_TAB_ID);
    }
    ids.into_iter().map(tab_id).collect()
}

fn existing_folder(cwd: &str) -> Result<String, &'static str> {
    platform::local_dir(cwd).filter(|dir| Path::new(dir).is_dir()).ok_or(NO_FOLDER)
}

fn session_name(name: String) -> Result<String, &'static str> {
    pty::is_session_name(&name).then_some(name).ok_or(BAD_SESSION_NAME)
}

/// `operation` with its folder and names normalized, or the reason it is refused.
fn checked(operation: Operation) -> Result<Operation, &'static str> {
    Ok(match operation {
        Operation::List => Operation::List,
        Operation::Open { cwd, claude, section } => Operation::Open {
            cwd: existing_folder(&cwd)?,
            claude: claude.map(session_name).transpose()?,
            section: section.as_deref().map(section_name).transpose()?,
        },
        Operation::Close { ids } => Operation::Close { ids: tab_ids(ids)? },
        Operation::Move { ids, section } => Operation::Move {
            ids: tab_ids(ids)?,
            section: section.as_deref().map(section_name).transpose()?,
        },
        Operation::Rename { target, name } => Operation::Rename {
            target: tab_id(target)?,
            name: label(&name).ok_or(BAD_TAB_NAME)?,
        },
        Operation::SectionAdd { name } => Operation::SectionAdd { name: section_name(&name)? },
        Operation::SectionDelete { section } => Operation::SectionDelete { section: section_name(&section)? },
    })
}

fn parse_request(id: &str, text: &str) -> Result<AgentRequest, &'static str> {
    let body: serde_json::Value = serde_json::from_str(text).map_err(|_| NOT_READABLE)?;
    if body.get("v").and_then(serde_json::Value::as_u64) != Some(REQUEST_VERSION) {
        return Err(OTHER_VERSION);
    }
    let tab = match body.get("tab").and_then(serde_json::Value::as_str) {
        Some(tab) if persist::is_tab_id(tab) => tab.to_string(),
        _ => return Err(NOT_READABLE),
    };
    let operation = checked(serde_json::from_value(body).map_err(|_| NOT_READABLE)?)?;
    Ok(AgentRequest { id: id.to_string(), tab, operation })
}

fn write_reply(dir: &Path, id: &str, json: &str) -> Result<(), String> {
    persist::atomic_write(&dir.join(format!("{id}.reply")), json)
}

/// Ids of the pending requests in `dir`, oldest first, each with its creation time.
fn pending_requests(dir: &Path) -> Vec<(u64, String)> {
    let Ok(entries) = fs::read_dir(dir) else {
        return Vec::new();
    };
    let mut pending: Vec<(u64, String)> = entries
        .flatten()
        .map(|entry| entry.path())
        .filter(|path| path.extension().is_some_and(|ext| ext == "json"))
        .filter_map(|path| {
            let id = path.file_stem()?.to_str()?.to_string();
            Some((request_time(&id)?, id))
        })
        .collect();
    pending.sort();
    pending
}

/// Takes the oldest valid request of `dir`. Expired requests are dropped and invalid ones answered with their reason.
fn take_request(dir: &Path, now_ms: u64) -> Option<AgentRequest> {
    for (time, id) in pending_requests(dir) {
        let path = dir.join(format!("{id}.json"));
        let Ok(text) = fs::read_to_string(&path) else {
            continue;
        };
        // Deleted before it runs: a request whose file stayed could run twice, and one the tool withdrew must not run.
        if fs::remove_file(&path).is_err() {
            continue;
        }
        if now_ms.saturating_sub(time) > MAX_REQUEST_AGE_MS {
            applog::write("WARN", "agent", "expired request dropped");
            continue;
        }
        match parse_request(&id, &text) {
            Ok(request) => return Some(request),
            Err(reason) => {
                applog::write("INFO", "agent", &format!("request refused: {reason}"));
                let reply = serde_json::json!({ "ok": false, "error": reason }).to_string();
                if let Err(e) = write_reply(dir, &id, &reply) {
                    applog::report("ERROR", "agent", &format!("answering a request failed: {e}"));
                }
            }
        }
    }
    None
}

/// Returns the oldest pending request of Claude, already validated, or `None`.
#[tauri::command(async)]
pub fn agent_request(app: AppHandle) -> Result<Option<AgentRequest>, String> {
    Ok(take_request(&requests_dir(&app)?, claude::now_ms()))
}

/// Answers request `id` with the JSON document `json`, which `tm.mjs` prints.
#[tauri::command(async)]
pub fn agent_reply(app: AppHandle, id: String, json: String) -> Result<(), String> {
    if request_time(&id).is_none() {
        return Err("invalid request id".to_string());
    }
    write_reply(&requests_dir(&app)?, &id, &json)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::{json, Value};

    const UUID: &str = "a64a1fa3-6349-4250-a4a1-eef5a3ef1dfa";
    const NOW_MS: u64 = 1_700_000_000_000;

    fn test_dir(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("tm-agent-{name}-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).expect("create test dir");
        dir
    }

    fn write_request(dir: &Path, time: u64, body: &Value) -> String {
        let id = format!("{time}-{UUID}");
        fs::write(dir.join(format!("{id}.json")), body.to_string()).expect("write request");
        id
    }

    fn reply_of(dir: &Path, id: &str) -> Option<Value> {
        let text = fs::read_to_string(dir.join(format!("{id}.reply"))).ok()?;
        serde_json::from_str(&text).ok()
    }

    fn parse(body: &Value) -> Result<Value, &'static str> {
        parse_request("id", &body.to_string()).map(|request| serde_json::to_value(request).expect("serialize"))
    }

    #[test]
    fn request_time_reads_only_a_time_and_a_uuid() {
        assert_eq!(request_time(&format!("1700-{UUID}")), Some(1700));
        for id in ["", "1700", UUID, &format!("-{UUID}"), &format!("+17-{UUID}"), &format!("../17-{UUID}"), &format!("17-{UUID}/..")] {
            assert_eq!(request_time(id), None, "{id}");
        }
    }

    #[test]
    fn take_request_hands_over_each_request_once_oldest_first() {
        let dir = test_dir("order");
        let newer = write_request(&dir, NOW_MS - 10, &json!({ "v": 1, "tab": "3", "op": "list" }));
        let older = write_request(&dir, NOW_MS - 20, &json!({ "v": 1, "tab": "3", "op": "list" }));
        fs::write(dir.join("notes.json"), "{}").expect("write foreign file");
        fs::write(dir.join(format!("{NOW_MS}-{UUID}.tmp")), "{}").expect("write unfinished request");

        let taken: Vec<String> = std::iter::from_fn(|| take_request(&dir, NOW_MS)).map(|request| request.id).collect();

        assert_eq!(taken, [older, newer]);
        assert!(dir.join("notes.json").exists());
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn take_request_drops_an_expired_request_without_an_answer() {
        let dir = test_dir("expired");
        let expired = write_request(&dir, NOW_MS - MAX_REQUEST_AGE_MS - 1, &json!({ "v": 1, "tab": "3", "op": "list" }));
        let last_valid = write_request(&dir, NOW_MS - MAX_REQUEST_AGE_MS, &json!({ "v": 1, "tab": "3", "op": "list" }));

        let taken = take_request(&dir, NOW_MS).map(|request| request.id);

        assert_eq!(taken, Some(last_valid));
        assert!(!dir.join(format!("{expired}.json")).exists());
        assert_eq!(reply_of(&dir, &expired), None);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn take_request_answers_an_invalid_request_and_goes_on_to_the_next() {
        let dir = test_dir("invalid");
        let invalid = write_request(&dir, NOW_MS - 20, &json!({ "v": 1, "tab": "3", "op": "close", "ids": ["../1"] }));
        let valid = write_request(&dir, NOW_MS - 10, &json!({ "v": 1, "tab": "3", "op": "list" }));

        let taken = take_request(&dir, NOW_MS).map(|request| request.id);

        assert_eq!(taken, Some(valid));
        assert_eq!(reply_of(&dir, &invalid), Some(json!({ "ok": false, "error": BAD_TAB_ID })));
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn take_request_on_a_missing_folder_is_none() {
        let dir = test_dir("missing");
        fs::remove_dir_all(&dir).expect("remove test dir");

        assert_eq!(take_request(&dir, NOW_MS), None);
    }

    #[test]
    fn parse_request_normalizes_the_folder_and_the_section_of_an_open() {
        let dir = test_dir("open");
        let folder = dir.to_string_lossy().into_owned();
        // Git Bash writes the same folder in its own way; on Linux there is only one.
        let sent = match folder.split_once(":\\") {
            Some((drive, tail)) => format!("/{}/{}", drive.to_lowercase(), tail.replace('\\', "/")),
            None => folder.clone(),
        };

        let actual = parse(&json!({ "v": 1, "tab": "3", "op": "open", "cwd": sent, "claude": "API demo", "section": " Demo " }));

        let expected = json!({
            "id": "id", "tab": "3", "op": "open", "cwd": folder, "claude": "API demo", "section": "Demo"
        });
        assert_eq!(actual, Ok(expected));
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn parse_request_reads_the_operation_names_the_tool_sends() {
        let bodies = [
            json!({ "op": "close", "ids": ["4"] }),
            json!({ "op": "move", "ids": ["4", "5"], "section": null }),
            json!({ "op": "section-add", "name": "Demo" }),
            json!({ "op": "section-delete", "section": "7" }),
        ];
        for body in bodies {
            let mut sent = body.clone();
            sent["v"] = json!(1);
            sent["tab"] = json!("3");
            let mut expected = body;
            expected["id"] = json!("id");
            expected["tab"] = json!("3");

            assert_eq!(parse(&sent), Ok(expected));
        }
    }

    #[test]
    fn parse_request_trims_the_new_name_of_a_tab_and_keeps_the_id_of_the_request() {
        let name = "ñ".repeat(64);

        let actual = parse(&json!({ "v": 1, "tab": "3", "op": "rename", "target": "4", "name": format!("  {name} ") }));

        assert_eq!(actual, Ok(json!({ "id": "id", "tab": "3", "op": "rename", "target": "4", "name": name })));
    }

    #[test]
    fn parse_request_refuses_what_it_cannot_apply_with_its_reason() {
        let folder = std::env::temp_dir().to_string_lossy().into_owned();
        let cases = [
            (json!({ "v": 2, "tab": "3", "op": "list" }), OTHER_VERSION),
            (json!({ "tab": "3", "op": "list" }), OTHER_VERSION),
            (json!({ "v": 1, "tab": "x", "op": "list" }), NOT_READABLE),
            (json!({ "v": 1, "op": "list" }), NOT_READABLE),
            (json!({ "v": 1, "tab": "3", "op": "run" }), NOT_READABLE),
            (json!({ "v": 1, "tab": "3", "op": "open", "cwd": "C:\\tm-no-such-folder-9f3a" }), NO_FOLDER),
            (json!({ "v": 1, "tab": "3", "op": "open", "cwd": "relative" }), NO_FOLDER),
            (json!({ "v": 1, "tab": "3", "op": "open", "cwd": "\\\\server\\share" }), NO_FOLDER),
            (json!({ "v": 1, "tab": "3", "op": "open", "cwd": folder, "claude": "a\"; id" }), BAD_SESSION_NAME),
            (json!({ "v": 1, "tab": "3", "op": "close", "ids": [] }), BAD_TAB_ID),
            (json!({ "v": 1, "tab": "3", "op": "rename", "target": "../4", "name": "Demo" }), BAD_TAB_ID),
            (json!({ "v": 1, "tab": "3", "op": "rename", "target": "", "name": "Demo" }), BAD_TAB_ID),
            (json!({ "v": 1, "tab": "3", "op": "rename", "target": "4", "name": " " }), BAD_TAB_NAME),
            (json!({ "v": 1, "tab": "3", "op": "rename", "target": "4", "name": "a\nb" }), BAD_TAB_NAME),
            (json!({ "v": 1, "tab": "3", "op": "rename", "target": "4", "name": "a".repeat(65) }), BAD_TAB_NAME),
            (json!({ "v": 1, "tab": "3", "op": "rename", "name": "Demo" }), NOT_READABLE),
            (json!({ "v": 1, "tab": "3", "op": "section-add", "name": "  " }), BAD_SECTION_NAME),
            (json!({ "v": 1, "tab": "3", "op": "section-add", "name": "a\u{1b}b" }), BAD_SECTION_NAME),
            (json!({ "v": 1, "tab": "3", "op": "section-add", "name": "a".repeat(65) }), BAD_SECTION_NAME),
        ];
        for (body, reason) in cases {
            assert_eq!(parse(&body), Err(reason), "{body}");
        }
        assert_eq!(parse_request("id", "{not json"), Err(NOT_READABLE));
    }

    #[test]
    fn install_tool_replaces_another_version_and_empties_the_requests_of_the_last_run() {
        let root = test_dir("install");
        let requests = root.join(REQUESTS_DIR);
        fs::create_dir_all(&requests).expect("create requests dir");
        write_request(&requests, NOW_MS, &json!({ "v": 1, "tab": "3", "op": "list" }));
        fs::write(root.join(TOOL_FILE), "// another version").expect("write old tool");

        install_tool(&root);

        assert_eq!(fs::read_to_string(root.join(TOOL_FILE)).expect("read tool"), TOOL_SCRIPT);
        assert!(!requests.exists());
        let _ = fs::remove_dir_all(&root);
    }
}
