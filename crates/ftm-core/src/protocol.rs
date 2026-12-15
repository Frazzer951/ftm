//! Newline-delimited JSON over the daemon's Unix socket: one `Request` per line in, one `Response` per line out.
//! After a `Subscribe` request is answered, that connection only carries `Event` lines; after `Watch`, only
//! `WatchEvent` lines.

use crate::model::{Folder, Kind, PaneId, SplitDir, Status, Workspace, WorkspaceId};
use crate::pr::Pr;
use crate::task::{Task, TaskId, TaskKind};
use crate::time::Timestamp;
use serde::{Deserialize, Serialize};
use std::path::PathBuf;
use std::time::Duration;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "op", rename_all = "snake_case")]
pub enum Request {
    Ping,
    List,
    Spawn(SpawnRequest),
    SetStatus {
        id: WorkspaceId,
        status: Status,
        /// Background subagents the agent still has running (from Claude Code's `Stop` hook input).
        #[serde(default)]
        background_agents: u32,
    },
    Close {
        id: WorkspaceId,
        remove_worktree: bool,
    },
    /// Changes the workspace's displayed title; its `name` (and `FTM_NAME`) stay as spawned. An empty `name` clears the
    /// title; one that is only whitespace is rejected.
    Rename {
        id: WorkspaceId,
        name: String,
    },
    Pin {
        id: WorkspaceId,
        pinned: bool,
    },
    /// Sets the workspace's sidebar color, a name from `WORKSPACE_COLORS` or `#rrggbb`; `None` clears it.
    SetColor {
        id: WorkspaceId,
        #[serde(default)]
        color: Option<String>,
    },
    /// Nests the workspace under `parent`, or makes it top level when `None`. Refused when `parent` is the workspace
    /// itself or one of its descendants. Nesting a pinned workspace unpins it; its color is kept.
    Move {
        id: WorkspaceId,
        parent: Option<WorkspaceId>,
    },
    /// Clears the workspace's `unseen` flag: someone has looked at it.
    MarkSeen {
        id: WorkspaceId,
    },
    /// Remembered folders, most recently used first, as `Response::Folders`.
    Folders,
    /// Forgets a folder; its workspaces are untouched.
    RemoveFolder {
        path: PathBuf,
    },
    /// Sets the color the app gives workspaces spawned from a remembered folder: a name from `WORKSPACE_COLORS`,
    /// `#rrggbb`, `random` or `none`. `None` goes back to the app's setting.
    SetFolderColor {
        path: PathBuf,
        #[serde(default)]
        color: Option<String>,
    },
    /// Sets the sidebar order of the remembered folders. Paths it leaves out keep their place after the listed ones.
    ReorderFolders {
        paths: Vec<PathBuf>,
    },
    /// Sets the sidebar order of the workspaces, which `List` and `Event::Workspaces` then follow. Ids it leaves out
    /// keep their order after the listed ones.
    ReorderWorkspaces {
        ids: Vec<WorkspaceId>,
    },
    NewTab {
        workspace: WorkspaceId,
    },
    Split {
        pane: PaneId,
        dir: SplitDir,
    },
    ClosePane {
        pane: PaneId,
    },
    /// `data` is base64.
    Input {
        pane: PaneId,
        data: String,
    },
    Resize {
        pane: PaneId,
        cols: u16,
        rows: u16,
    },
    /// The pane's screen and scrollback as plain text, or with `raw` its buffered output bytes, as `Response::Output`.
    Capture {
        pane: PaneId,
        #[serde(default)]
        raw: bool,
    },
    Subscribe,
    /// Asks the app to show a file in the workspace's viewer panel, without switching to the workspace. `path` must be
    /// absolute; ftmd passes it on as `Event::Show` and reads nothing.
    Show {
        id: WorkspaceId,
        path: PathBuf,
    },
    /// Posts a task for the user from the agent in `workspace`, answered with `Response::Task`.
    PostTask {
        workspace: WorkspaceId,
        kind: TaskKind,
        title: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        body: Option<String>,
        #[serde(default, skip_serializing_if = "Vec::is_empty")]
        options: Vec<String>,
    },
    /// Every task ftmd keeps, open or not, as `Response::Tasks`.
    Tasks,
    /// Types the answer, with the task's title for context, into the posting agent's first pane, then marks the task
    /// answered. Refused, leaving the task as it was, when it is no longer open or the agent cannot take input.
    AnswerTask {
        id: TaskId,
        answer: String,
    },
    /// The user puts an open task away without answering.
    DismissTask {
        id: TaskId,
    },
    /// The agent resolved or withdrew an open task itself. With `workspace`, refused for another workspace's task.
    ResolveTask {
        id: TaskId,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        workspace: Option<WorkspaceId>,
    },
    /// Forgets a task, whatever its state. With `workspace`, refused for another workspace's task.
    RemoveTask {
        id: TaskId,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        workspace: Option<WorkspaceId>,
    },
    /// Hands open tasks to the agent in `to`, or with `to` unset to the source's parent, answered with
    /// `Response::Tasks` holding the moved ones. `ids` names them; empty means every open task of `from`. With
    /// `from`, every named task must belong to it. A `caller` that is an agent workspace may only move its own tasks.
    MoveTasks {
        #[serde(default, skip_serializing_if = "Vec::is_empty")]
        ids: Vec<TaskId>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        from: Option<WorkspaceId>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        to: Option<WorkspaceId>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        caller: Option<WorkspaceId>,
    },
    /// Starts watching a PR for the agent in `workspace`, answered with `Response::Pr`. Tracking a PR ftmd already
    /// watches leaves it as it is, unless `take` hands it to `workspace`. ftmd polls it soon after; `gh` is not run
    /// while answering.
    TrackPr {
        workspace: WorkspaceId,
        repo: String,
        number: u64,
        url: String,
        #[serde(default, skip_serializing_if = "std::ops::Not::not")]
        take: bool,
    },
    /// Every PR ftmd keeps, as `Response::Prs`.
    Prs,
    /// Stops watching a PR. With `workspace`, an agent workspace is refused another workspace's PR.
    UntrackPr {
        repo: String,
        number: u64,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        workspace: Option<WorkspaceId>,
    },
    /// Stops watching every merged or closed PR, answered with `Response::Prs` holding the ones dropped. With
    /// `workspace`, an agent workspace only drops its own.
    ClearFinishedPrs {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        workspace: Option<WorkspaceId>,
    },
    /// Polls every open PR now rather than at its next turn.
    RefreshPrs,
    /// For `ftm attach`: after `Ok`, the connection carries only `Event::Output` for this pane, starting with a redraw
    /// of its current screen (`reset` set), and ends when the pane does.
    Attach {
        pane: PaneId,
    },
    /// For `ftm watch`: after `Ok`, the connection carries only `WatchEvent`s, from changes made after the request
    /// (plus `idle-stale` for agents already idle long enough), until the client hangs up or ftmd exits.
    Watch(WatchRequest),
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct WatchRequest {
    /// Only workspaces with no parent.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub top_level: bool,
    /// Sends `idle-stale` for an agent idle this many seconds with no open task; unset sends none.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub idle_after_secs: Option<u64>,
    /// Leaves out this workspace's descendants (not the workspace itself).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub exclude_children_of: Option<WorkspaceId>,
}

/// One line of a `Watch` stream: what happened to which workspace. `name` is what a UI shows
/// (`Workspace::display_name`); `parent` and `name` of a closed workspace are its last.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct WatchEvent {
    #[serde(flatten)]
    pub change: WatchChange,
    pub id: WorkspaceId,
    pub name: String,
    pub parent: Option<WorkspaceId>,
    pub kind: Kind,
    /// When ftmd saw it happen.
    pub at: Timestamp,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "event", rename_all = "kebab-case")]
pub enum WatchChange {
    Created,
    Status {
        from: Status,
        to: Status,
        unseen: bool,
    },
    /// Closed by anyone, whatever its kind or whether it had a worktree.
    Closed,
    /// An agent idle for the request's `idle_after_secs` with no open task; once per idle period, and again only
    /// after its status changes and it goes idle anew.
    IdleStale {
        since: Timestamp,
    },
}

impl Request {
    /// How long a client waits for ftmd to answer, so a hung ftmd never blocks it forever. Making a worktree copies
    /// files and removing one waits for its panes to exit, so those get longer.
    pub fn reply_timeout(&self) -> Duration {
        match self {
            Request::Spawn(spawn) if spawn.worktree_branch.is_some() => Duration::from_secs(600),
            Request::Close {
                remove_worktree: true, ..
            } => Duration::from_secs(120),
            _ => Duration::from_secs(30),
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SpawnRequest {
    pub kind: Kind,
    pub name: Option<String>,
    pub parent: Option<WorkspaceId>,
    pub cwd: PathBuf,
    pub worktree_branch: Option<String>,
    pub base: Option<String>,
    pub copy_changes: bool,
    pub brief: Option<String>,
    /// For a terminal: a POSIX sh script its first pane runs before handing over to a login shell. An ftmd from
    /// before the field ignores it and opens a plain shell.
    #[serde(default)]
    pub command: Option<String>,
    /// For an agent: extra arguments for Claude, each passed as its own argv entry after `-n <name>` and before the
    /// brief. An ftmd from before the field ignores them and starts the agent without.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub claude_args: Vec<String>,
    /// The sidebar color to start with, as `Request::SetColor` takes it. An ftmd from before the field ignores it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub color: Option<String>,
}

/// `SpawnRequest.claude_args` is honoured.
pub const FEATURE_CLAUDE_ARGS: &str = "claude_args";
/// `SpawnRequest.color` is honoured.
pub const FEATURE_SPAWN_COLOR: &str = "spawn_color";
/// `Request::SetColor` and `Workspace.color`.
pub const FEATURE_WORKSPACE_COLORS: &str = "workspace_colors";
/// `Request::SetFolderColor` and `Folder.color`.
pub const FEATURE_FOLDER_COLORS: &str = "folder_colors";
/// `Request::ReorderWorkspaces`, and `List`/`Event::Workspaces` in that order.
pub const FEATURE_WORKSPACE_ORDER: &str = "workspace_order";
/// `Request::Move`.
pub const FEATURE_MOVE: &str = "move";
/// `Request::Show` and `Event::Show`.
pub const FEATURE_SHOW: &str = "show";
/// `Request::PostTask` and the other task requests, `Event::Tasks`.
pub const FEATURE_TASKS: &str = "tasks";
/// `Request::MoveTasks`, and tasks of a closed workspace kept with `Task.exited_at`.
pub const FEATURE_TASK_MOVE: &str = "task_move";
/// `Request::TrackPr` and the other PR requests, `Event::Prs`.
pub const FEATURE_PRS: &str = "prs";
/// `Workspace.status_since` and `Workspace.open_tasks`.
pub const FEATURE_STATUS_SINCE: &str = "status_since";
/// `Request::Watch` and `WatchEvent`.
pub const FEATURE_WATCH: &str = "watch";

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "result", rename_all = "snake_case")]
pub enum Response {
    Pong {
        version: String,
        /// What this ftmd supports beyond the base protocol (see `FEATURE_*`), so a client can refuse a request an
        /// older ftmd would quietly ignore part of. Empty from daemons that predate it.
        #[serde(default)]
        features: Vec<String>,
    },
    Workspaces {
        workspaces: Vec<Workspace>,
    },
    Folders {
        folders: Vec<Folder>,
        /// Every folder's path in sidebar order; empty from daemons that predate it.
        #[serde(default)]
        order: Vec<PathBuf>,
    },
    Spawned {
        workspace: Box<Workspace>,
    },
    Pane {
        pane: PaneId,
    },
    /// `data` is base64.
    Output {
        data: String,
    },
    Task {
        task: Box<Task>,
    },
    Tasks {
        tasks: Vec<Task>,
    },
    Pr {
        pr: Box<Pr>,
    },
    Prs {
        prs: Vec<Pr>,
    },
    Ok,
    Error {
        message: String,
    },
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "event", rename_all = "snake_case")]
pub enum Event {
    /// Full tree, sent on subscribe and after every change.
    Workspaces { workspaces: Vec<Workspace> },
    /// Remembered folders, most recently used first; sent on subscribe and after every change.
    /// `order` is every folder's path in sidebar order; empty from daemons that predate it.
    Folders {
        folders: Vec<Folder>,
        #[serde(default)]
        order: Vec<PathBuf>,
    },
    /// `data` is base64. On subscribe (and after the subscriber falls behind) each live pane's buffered output
    /// arrives with `reset` set: clear the terminal before writing it.
    Output {
        pane: PaneId,
        data: String,
        #[serde(default)]
        reset: bool,
    },
    /// ftmd's binary was replaced, but ftmd cannot move onto it without losing the running panes (the new build
    /// speaks another holder protocol, or does not start). Sent on subscribe until ftmd restarts. `version` is the
    /// new build's, when it could say.
    UpdateBlocked { version: Option<String>, reason: String },
    /// `ftm show`: a file for the workspace's viewer panel. Sent only to clients subscribed at the time.
    Show { workspace: WorkspaceId, path: PathBuf },
    /// Every task ftmd keeps, oldest first; sent on subscribe and after every change.
    Tasks { tasks: Vec<Task> },
    /// Every PR ftmd keeps, oldest first; sent on subscribe and after every change.
    Prs { prs: Vec<Pr> },
    /// An event from a newer ftmd. Never sent.
    #[serde(other)]
    Unknown,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_slow_requests_wait_long() {
        let spawn = |worktree_branch: Option<&str>| {
            Request::Spawn(SpawnRequest {
                kind: Kind::Agent,
                name: None,
                parent: None,
                cwd: "/".into(),
                worktree_branch: worktree_branch.map(Into::into),
                base: None,
                copy_changes: false,
                brief: None,
                command: None,
                claude_args: Vec::new(),
                color: None,
            })
        };
        let close = |remove_worktree| Request::Close {
            id: WorkspaceId::nil(),
            remove_worktree,
        };
        let secs = |request: Request| request.reply_timeout().as_secs();
        assert_eq!(secs(Request::Ping), 30);
        assert_eq!(
            secs(Request::Input {
                pane: PaneId::nil(),
                data: String::new()
            }),
            30
        );
        assert_eq!(secs(spawn(None)), 30);
        assert_eq!(secs(close(false)), 30);
        assert_eq!(secs(spawn(Some("b"))), 600);
        assert_eq!(secs(close(true)), 120);
    }

    /// Old and new clients and daemons talk to each other across an upgrade, so fields a side does not know are
    /// ignored and fields it lacks default.
    #[test]
    fn spawn_tolerates_fields_across_versions() {
        let old = r#"{"op":"spawn","kind":"terminal","name":null,"parent":null,"cwd":"/","worktree_branch":null,"base":null,"copy_changes":false,"brief":null}"#;
        let Request::Spawn(req) = serde_json::from_str(old).unwrap() else {
            panic!()
        };
        assert_eq!(req.command, None);
        assert!(req.claude_args.is_empty());
        assert_eq!(req.color, None);
        // Without extra arguments or a color the request is what an older ftmd expects.
        let json = serde_json::to_string(&Request::Spawn(req)).unwrap();
        assert!(!json.contains("claude_args") && !json.contains("color"), "{json}");
        let newer = old.replace(
            r#""brief":null"#,
            r##""brief":null,"command":"true","claude_args":["--model","m"],"color":"#a0b1c2","future":1"##,
        );
        let Request::Spawn(req) = serde_json::from_str(&newer).unwrap() else {
            panic!()
        };
        assert_eq!(req.command.as_deref(), Some("true"));
        assert_eq!(req.claude_args, ["--model", "m"]);
        assert_eq!(req.color.as_deref(), Some("#a0b1c2"));
    }

    /// An app keeps running across a hot upgrade of ftmd, so it must survive events, kinds and statuses added since.
    #[test]
    fn events_from_a_newer_ftmd_still_parse() {
        let event: Event = serde_json::from_str(r#"{"event":"weather","sunny":true}"#).unwrap();
        assert!(matches!(event, Event::Unknown));
        let ws = r#"{"id":"00000000-0000-0000-0000-000000000001","parent":null,"name":"n","kind":"browser","cwd":"/","worktree":null,"status":"pondering","tabs":[]}"#;
        let Event::Workspaces { workspaces } =
            serde_json::from_str(&format!(r#"{{"event":"workspaces","workspaces":[{ws}]}}"#)).unwrap()
        else {
            panic!()
        };
        assert_eq!((workspaces[0].kind, workspaces[0].status), (Kind::Unknown, Status::Unknown));
    }

    #[test]
    fn folders_without_an_order_still_parse() {
        let old = r#"{"event":"folders","folders":[{"path":"/a","last_used":1}]}"#;
        let Event::Folders { folders, order } = serde_json::from_str(old).unwrap() else {
            panic!()
        };
        assert_eq!(folders.len(), 1);
        assert!(order.is_empty());
        let req: Request = serde_json::from_str(r#"{"op":"reorder_folders","paths":["/b","/a"]}"#).unwrap();
        assert!(matches!(req, Request::ReorderFolders { paths } if paths.len() == 2));
        assert_eq!(folders[0].color, None);
        assert!(!serde_json::to_string(&folders[0]).unwrap().contains("color"));
        let req: Request = serde_json::from_str(r#"{"op":"set_folder_color","path":"/a"}"#).unwrap();
        assert!(matches!(req, Request::SetFolderColor { color: None, .. }));
    }

    #[test]
    fn watch_on_the_wire() {
        let req: Request = serde_json::from_str(r#"{"op":"watch"}"#).unwrap();
        assert!(matches!(
            req,
            Request::Watch(WatchRequest {
                top_level: false,
                idle_after_secs: None,
                exclude_children_of: None
            })
        ));
        let json = serde_json::to_string(&Request::Watch(WatchRequest {
            top_level: true,
            idle_after_secs: Some(900),
            exclude_children_of: None,
        }))
        .unwrap();
        assert_eq!(json, r#"{"op":"watch","top_level":true,"idle_after_secs":900}"#);
        let event = WatchEvent {
            change: WatchChange::Status {
                from: Status::Working,
                to: Status::NeedsInput,
                unseen: false,
            },
            id: WorkspaceId::nil(),
            name: "n".into(),
            parent: None,
            kind: Kind::Agent,
            at: Timestamp(0),
        };
        let json = serde_json::to_string(&event).unwrap();
        assert_eq!(
            json,
            r#"{"event":"status","from":"working","to":"needs_input","unseen":false,"id":"00000000-0000-0000-0000-000000000000","name":"n","parent":null,"kind":"agent","at":"1970-01-01T00:00:00Z"}"#
        );
        assert_eq!(serde_json::from_str::<WatchEvent>(&json).unwrap(), event);
        let stale = WatchEvent {
            change: WatchChange::IdleStale { since: Timestamp(0) },
            ..event
        };
        let json = serde_json::to_string(&stale).unwrap();
        assert!(
            json.starts_with(r#"{"event":"idle-stale","since":"1970-01-01T00:00:00Z","#),
            "{json}"
        );
        assert_eq!(serde_json::from_str::<WatchEvent>(&json).unwrap(), stale);
    }

    #[test]
    fn task_requests_and_events_on_the_wire() {
        let req: Request = serde_json::from_str(
            r#"{"op":"post_task","workspace":"00000000-0000-0000-0000-000000000000","kind":"decision","title":"t"}"#,
        )
        .unwrap();
        assert!(matches!(req, Request::PostTask { body: None, ref options, .. } if options.is_empty()));
        let json = serde_json::to_string(&Request::ResolveTask { id: 3, workspace: None }).unwrap();
        assert_eq!(json, r#"{"op":"resolve_task","id":3}"#);
        let json = serde_json::to_string(&Request::AnswerTask {
            id: 3,
            answer: "a".into(),
        })
        .unwrap();
        assert_eq!(json, r#"{"op":"answer_task","id":3,"answer":"a"}"#);
        let Event::Tasks { tasks } = serde_json::from_str(
            r#"{"event":"tasks","tasks":[{"id":1,"workspace":"00000000-0000-0000-0000-000000000000","kind":"flag","title":"t","created_at":5,"state":"answered","answer":"ok"}]}"#,
        )
        .unwrap() else {
            panic!()
        };
        assert_eq!(tasks[0].answer.as_deref(), Some("ok"));
    }
}
