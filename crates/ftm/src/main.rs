mod attach;
mod client;
mod gc;

use base64::{Engine, engine::general_purpose::STANDARD as B64};
use clap::{Parser, Subcommand, ValueEnum};
use eyre::{Result, WrapErr, bail};
use ftm_core::ENV_WORKSPACE_ID;
use ftm_core::config::Settings;
use ftm_core::model::{Kind, PaneId, RANDOM_COLOR, Status, WORKSPACE_COLORS, Workspace, WorkspaceId, workspace_color};
use ftm_core::pr::{Checks, Pr, PrRef, PrState, Review};
use ftm_core::protocol::{
    FEATURE_CLAUDE_ARGS, FEATURE_MOVE, FEATURE_PRS, FEATURE_SHOW, FEATURE_SPAWN_COLOR, FEATURE_TASK_MOVE, FEATURE_TASKS,
    FEATURE_WATCH, Request, Response, SpawnRequest, WatchChange, WatchEvent, WatchRequest,
};
use ftm_core::task::{Task, TaskId, TaskKind, TaskState, session_start_output};
use std::io::Write;
use std::path::PathBuf;
use std::time::Duration;

#[derive(Parser)]
#[command(version, about = "Frazzer's Terminal Manager")]
struct Cli {
    #[command(subcommand)]
    command: Command,
}

#[derive(Subcommand)]
enum Command {
    /// Check that ftmd is running; prints its version and, when it reports any, its features
    Ping,
    /// List workspaces as a parent/child tree
    Ls {
        #[arg(long)]
        json: bool,
    },
    /// Stream workspace events as they happen, one per line, until interrupted: created, status (from, to,
    /// unseen), closed, and with --idle-after idle-stale. Exits non-zero when ftmd ends the stream
    Watch {
        /// One JSON object per line
        #[arg(long)]
        json: bool,
        /// Only top-level workspaces
        #[arg(long)]
        top_level: bool,
        /// Report an agent once it has been idle this long with no open task (once per idle period): 900, 900s, 15m,
        /// 2h or 1d
        #[arg(long, value_name = "DURATION", value_parser = ftm_core::time::parse_duration)]
        idle_after: Option<Duration>,
        /// Leave out this workspace's descendants
        #[arg(long, value_name = "ID")]
        exclude_children_of: Option<WorkspaceId>,
    },
    /// Open a terminal or agent workspace
    Spawn {
        #[arg(value_enum)]
        kind: KindArg,
        /// Folder or repo to open (defaults to the current directory)
        #[arg(long)]
        path: Option<PathBuf>,
        #[arg(long)]
        name: Option<String>,
        /// Create a git worktree on this branch instead of using the folder directly
        #[arg(long)]
        worktree: Option<String>,
        #[arg(long, requires = "worktree")]
        base: Option<String>,
        /// Carry staged and unstaged changes from the source checkout into the worktree
        #[arg(long, requires = "worktree")]
        copy_changes: bool,
        /// File whose contents become the agent's first prompt
        #[arg(long)]
        brief: Option<PathBuf>,
        /// Parent workspace; defaults to the workspace this command runs in
        #[arg(long, env = ENV_WORKSPACE_ID)]
        parent: Option<WorkspaceId>,
        /// Open at the top level even when run inside a workspace (overrides --parent)
        #[arg(long)]
        detached: bool,
        /// Sidebar color to start with, as `ftm color` takes it: red, orange, yellow, green, cyan, blue, purple, pink,
        /// gray, random or #rrggbb. Without it, a workspace under a colored parent gets a color near the parent's
        #[arg(long)]
        color: Option<String>,
        /// Extra arguments for Claude, after `--` (e.g. `-- --model <id> --permission-mode auto`, or `-- --resume
        /// <session id>`). Each is passed as its own argument after `-n <name>` and before the brief; agents only. Refused when ftmd is too old to pass them on.
        #[arg(last = true, value_name = "CLAUDE_ARGS")]
        claude_args: Vec<String>,
    },
    /// Report agent status (called from Claude Code hooks)
    Status {
        #[arg(value_enum)]
        status: StatusArg,
        #[arg(long, env = ENV_WORKSPACE_ID)]
        id: WorkspaceId,
        /// Read the Claude Code hook's JSON input from stdin
        #[arg(long)]
        hook: bool,
    },
    /// Close a workspace
    Close {
        #[arg(long, env = ENV_WORKSPACE_ID)]
        id: WorkspaceId,
        #[arg(long)]
        remove_worktree: bool,
    },
    /// Set the workspace's displayed name (its FTM_NAME and agent session name stay as spawned); "" or --clear
    /// goes back to the spawn name
    Rename {
        #[arg(required_unless_present = "clear")]
        name: Option<String>,
        #[arg(long, conflicts_with = "name")]
        clear: bool,
        #[arg(long, env = ENV_WORKSPACE_ID)]
        id: Option<WorkspaceId>,
    },
    /// Pin a top-level workspace to the sidebar's Pinned section
    Pin {
        #[arg(env = ENV_WORKSPACE_ID)]
        id: WorkspaceId,
    },
    /// Remove a workspace from the sidebar's Pinned section
    Unpin {
        #[arg(env = ENV_WORKSPACE_ID)]
        id: WorkspaceId,
    },
    /// Color the workspace's sidebar row: red, orange, yellow, green, cyan, blue, purple, pink, gray, #rrggbb, or
    /// random for a random #rrggbb; --clear removes it
    Color {
        #[arg(required_unless_present = "clear")]
        color: Option<String>,
        #[arg(long, conflicts_with = "color")]
        clear: bool,
        #[arg(long, env = ENV_WORKSPACE_ID)]
        id: Option<WorkspaceId>,
    },
    /// Move a workspace in the sidebar tree: under another workspace, or to the top level. Nesting a pinned
    /// workspace unpins it; its color is kept. Refused when ftmd is too old to move workspaces
    Move {
        id: WorkspaceId,
        /// Nest it under this workspace (not itself or one of its descendants)
        #[arg(long, required_unless_present = "top_level", conflicts_with = "top_level")]
        parent: Option<WorkspaceId>,
        /// Make it a top-level workspace
        #[arg(long)]
        top_level: bool,
    },
    /// Print a pane's screen and scrollback as text, or with --raw its buffered output bytes (last 1 MiB)
    Capture {
        /// Pane id, or a workspace id for the first pane of its first tab
        target: PaneId,
        #[arg(long)]
        raw: bool,
    },
    /// Attach this terminal to a pane; detach with Ctrl+] then d
    Attach {
        /// Pane id, or a workspace id for the first pane of its first tab
        target: PaneId,
    },
    /// List FTM worktrees whose branch is merged into the repo's base; --yes removes them and their branches
    Gc {
        /// Remove them; without it, only list
        #[arg(long)]
        yes: bool,
        /// Use the last fetch of the base instead of fetching it
        #[arg(long)]
        no_fetch: bool,
        /// Also remove worktrees whose upstream branch was deleted after everything was pushed, which may be a PR
        /// closed unmerged. Seeing the deletion needs a fetch, so not with --no-fetch
        #[arg(long, conflicts_with = "no_fetch")]
        include_upstream_deleted: bool,
    },
    /// Type text into a pane
    Send {
        /// Pane id, or a workspace id for the first pane of its first tab
        target: PaneId,
        text: String,
        /// Press Enter (CR) after the text
        #[arg(long)]
        enter: bool,
    },
    /// Show a file in the workspace's viewer panel in the app (markdown, HTML, images, video), without switching to
    /// that workspace
    Show {
        file: PathBuf,
        /// Workspace whose panel shows it
        #[arg(long, env = ENV_WORKSPACE_ID)]
        id: Option<WorkspaceId>,
    },
    /// Ask the user for a decision in the app's Tasks section; prints the task id. The answer is typed into this
    /// agent's pane as `[FTM task #<id> answered] Q: <title> — A: <answer>`
    Ask {
        /// The question, on one line
        title: String,
        #[command(flatten)]
        body: BodyArgs,
        /// A suggested answer, shown as a button; repeat for more
        #[arg(long = "option", value_name = "ANSWER")]
        options: Vec<String>,
        /// Workspace of the agent asking
        #[arg(long, env = ENV_WORKSPACE_ID)]
        id: Option<WorkspaceId>,
    },
    /// Flag something for the user (FYI) in the app's Tasks section; prints the task id. No answer is expected, but a
    /// reply is typed into this agent's pane as `[FTM task #<id> reply] FYI: <title> — A: <reply>`
    Flag {
        /// What to flag, on one line
        title: String,
        #[command(flatten)]
        body: BodyArgs,
        /// Workspace of the agent flagging
        #[arg(long, env = ENV_WORKSPACE_ID)]
        id: Option<WorkspaceId>,
    },
    /// List tasks: open ones, or with --all also the answered, dismissed and resolved ones ftmd keeps
    Tasks {
        #[arg(long)]
        json: bool,
        #[arg(long)]
        all: bool,
    },
    /// Act on one task
    Task {
        #[command(subcommand)]
        action: TaskAction,
    },
    /// Track pull requests: ftmd polls them with the installed gh and tells the owning agent when one merges
    Pr {
        #[command(subcommand)]
        action: PrAction,
    },
    /// Run a Claude Code hook (called from the hook settings ftmd gives agents)
    #[command(hide = true)]
    Hook {
        #[arg(value_enum)]
        event: HookEvent,
    },
}

#[derive(Clone, Copy, ValueEnum)]
enum HookEvent {
    SessionStart,
    PostBash,
}

#[derive(Subcommand)]
enum PrAction {
    /// Track a PR for this workspace's agent: its URL, owner/repo#N, or N for the current directory's repo. PRs an
    /// agent opens with `gh pr create` are tracked without this
    Track {
        pr: String,
        /// The workspace told about changes; defaults to the one this runs in
        #[arg(long, env = ENV_WORKSPACE_ID)]
        id: Option<WorkspaceId>,
        /// Hand an already tracked PR to this workspace
        #[arg(long)]
        take: bool,
    },
    /// List tracked PRs: open ones, or with --all also the merged and closed ones ftmd keeps
    Ls {
        #[arg(long)]
        json: bool,
        #[arg(long)]
        all: bool,
    },
    /// Stop tracking a PR
    Untrack {
        pr: String,
        /// An agent workspace may only untrack its own PRs; defaults to the one this runs in
        #[arg(long, env = ENV_WORKSPACE_ID)]
        id: Option<WorkspaceId>,
    },
    /// Stop tracking every merged or closed PR
    Clear {
        /// An agent workspace only clears its own PRs; defaults to the one this runs in
        #[arg(long, env = ENV_WORKSPACE_ID)]
        id: Option<WorkspaceId>,
    },
    /// Poll every open PR now
    Refresh,
}

#[derive(clap::Args)]
struct BodyArgs {
    /// Markdown context: what you found, what you recommend
    #[arg(long, conflicts_with = "body_file")]
    body: Option<String>,
    /// Read the body from a file, or stdin for -
    #[arg(long, value_name = "FILE")]
    body_file: Option<PathBuf>,
}

impl BodyArgs {
    fn read(self) -> Result<Option<String>> {
        match (self.body, self.body_file) {
            (Some(body), _) => Ok(Some(body)),
            (None, Some(path)) if path.as_os_str() == "-" => Ok(Some(std::io::read_to_string(std::io::stdin())?)),
            (None, Some(path)) => Ok(Some(
                std::fs::read_to_string(&path).wrap_err_with(|| format!("reading {}", path.display()))?,
            )),
            (None, None) => Ok(None),
        }
    }
}

#[derive(Subcommand)]
enum TaskAction {
    /// Mark your own open task resolved (you worked it out, or it no longer matters)
    Done {
        task: TaskId,
        /// Only act on a task of this workspace; defaults to the one this runs in
        #[arg(long, env = ENV_WORKSPACE_ID)]
        id: Option<WorkspaceId>,
    },
    /// Delete your own task, whatever its state
    Rm {
        task: TaskId,
        /// Only act on a task of this workspace; defaults to the one this runs in
        #[arg(long, env = ENV_WORKSPACE_ID)]
        id: Option<WorkspaceId>,
    },
    /// Answer an open task as the user would from the sidebar: the answer is typed into the agent's pane
    Answer { task: TaskId, answer: String },
    /// Put an open task away without answering
    Dismiss { task: TaskId },
    /// Hand open tasks to another agent workspace, so answers reach it; prints the moved task ids. An agent may only
    /// move its own tasks
    Move {
        /// Tasks to move
        #[arg(required_unless_present = "all", conflicts_with = "all")]
        tasks: Vec<TaskId>,
        /// Every open task of the source workspace
        #[arg(long)]
        all: bool,
        /// The workspace to take them: its id, or `parent` for the source workspace's parent
        #[arg(long, value_name = "WORKSPACE_ID|parent")]
        to: String,
        /// The source workspace; defaults to the one this runs in
        #[arg(long)]
        id: Option<WorkspaceId>,
    },
}

#[derive(Clone, Copy, ValueEnum)]
enum KindArg {
    Terminal,
    Agent,
}

#[derive(Clone, Copy, ValueEnum)]
enum StatusArg {
    Working,
    NeedsInput,
    Idle,
    Done,
}

fn main() -> Result<()> {
    let request = match Cli::parse().command {
        Command::Ping => Request::Ping,
        Command::Ls { json } => return list(json),
        Command::Watch {
            json,
            top_level,
            idle_after,
            exclude_children_of,
        } => {
            return watch(
                json,
                WatchRequest {
                    top_level,
                    idle_after_secs: idle_after.map(|d| d.as_secs()),
                    exclude_children_of,
                },
            );
        },
        Command::Spawn {
            kind,
            path,
            name,
            worktree,
            base,
            copy_changes,
            brief,
            parent,
            detached,
            color,
            claude_args,
        } => {
            let cwd = match path {
                Some(p) => std::fs::canonicalize(&p).wrap_err_with(|| format!("{}", p.display()))?,
                None => std::env::current_dir()?,
            };
            if brief.is_some() && matches!(kind, KindArg::Terminal) {
                bail!("--brief only applies to agents");
            }
            if !claude_args.is_empty() {
                if matches!(kind, KindArg::Terminal) {
                    bail!("claude arguments only apply to agents");
                }
                // An older ftmd would drop them and start a plain agent, which for `--resume` means a new session.
                require_feature(FEATURE_CLAUDE_ARGS, "claude arguments")?;
            }
            let color = color
                .map(|c| {
                    if c.trim().eq_ignore_ascii_case(RANDOM_COLOR) {
                        return Ok(RANDOM_COLOR.to_string());
                    }
                    workspace_color(&c).ok_or_else(|| {
                        eyre::eyre!(
                            "unknown color {c:?}: use {}, {RANDOM_COLOR} or #rrggbb",
                            WORKSPACE_COLORS.join(", ")
                        )
                    })
                })
                .transpose()?;
            if color.is_some() {
                require_feature(FEATURE_SPAWN_COLOR, "--color")?;
            }
            Request::Spawn(SpawnRequest {
                kind: match kind {
                    KindArg::Terminal => Kind::Terminal,
                    KindArg::Agent => Kind::Agent,
                },
                name,
                parent: if detached { None } else { parent },
                cwd,
                worktree_branch: worktree,
                base,
                copy_changes,
                brief: brief
                    .map(|p| std::fs::read_to_string(&p).wrap_err_with(|| format!("reading {}", p.display())))
                    .transpose()?,
                command: None,
                claude_args,
                color,
            })
        },
        Command::Status { status, id, hook } => Request::SetStatus {
            id,
            background_agents: if hook {
                running_subagents(&std::io::read_to_string(std::io::stdin()).unwrap_or_default())
            } else {
                0
            },
            status: match status {
                StatusArg::Working => Status::Working,
                StatusArg::NeedsInput => Status::NeedsInput,
                StatusArg::Idle => Status::Idle,
                StatusArg::Done => Status::Done,
            },
        },
        Command::Close { id, remove_worktree } => Request::Close { id, remove_worktree },
        Command::Rename { name, id, .. } => Request::Rename {
            id: id
                .ok_or_else(|| eyre::eyre!("no workspace: pass --id or run inside an FTM workspace (${ENV_WORKSPACE_ID})"))?,
            name: name.unwrap_or_default(),
        },
        Command::Pin { id } => Request::Pin { id, pinned: true },
        Command::Unpin { id } => Request::Pin { id, pinned: false },
        Command::Color { color, id, .. } => Request::SetColor {
            id: id
                .ok_or_else(|| eyre::eyre!("no workspace: pass --id or run inside an FTM workspace (${ENV_WORKSPACE_ID})"))?,
            color,
        },
        Command::Move { id, parent, .. } => {
            require_feature(FEATURE_MOVE, "moving workspaces")?;
            Request::Move { id, parent }
        },
        Command::Capture { target, raw } => {
            let pane = resolve_pane(target)?;
            let Response::Output { data } = client::send(&Request::Capture { pane, raw })? else {
                bail!("unexpected response from ftmd");
            };
            std::io::stdout().lock().write_all(&B64.decode(data)?)?;
            return Ok(());
        },
        Command::Attach { target } => return attach::run(resolve_pane(target)?),
        Command::Gc {
            yes,
            no_fetch,
            include_upstream_deleted,
        } => return gc::run(yes, !no_fetch, include_upstream_deleted),
        Command::Send { target, text, enter } => return send(resolve_pane(target)?, &text, enter),
        Command::Show { file, id } => {
            let id =
                id.ok_or_else(|| eyre::eyre!("no workspace: pass --id or run inside an FTM workspace (${ENV_WORKSPACE_ID})"))?;
            let path = std::fs::canonicalize(&file).wrap_err_with(|| format!("{}", file.display()))?;
            if !path.is_file() {
                bail!("{} is not a file", file.display());
            }
            require_feature(FEATURE_SHOW, "showing files")?;
            Request::Show { id, path }
        },
        Command::Hook {
            event: HookEvent::SessionStart,
        } => {
            session_start();
            return Ok(());
        },
        Command::Hook {
            event: HookEvent::PostBash,
        } => {
            post_bash();
            return Ok(());
        },
        Command::Pr { action } => {
            require_feature(FEATURE_PRS, "PR tracking")?;
            match action {
                PrAction::Track { pr, id, take } => {
                    let workspace = id.ok_or_else(|| {
                        eyre::eyre!("no workspace: pass --id or run inside an FTM workspace (${ENV_WORKSPACE_ID})")
                    })?;
                    let (repo, number, url) = resolve_pr(&pr)?;
                    if !prs_enabled() {
                        eprintln!("note: the PR manager is off in FTM settings ([prs] enabled), so it is not polled");
                    }
                    Request::TrackPr {
                        workspace,
                        repo,
                        number,
                        url,
                        take,
                    }
                },
                PrAction::Ls { json, all } => return list_prs(json, all),
                PrAction::Untrack { pr, id } => {
                    let (repo, number, _) = resolve_pr(&pr)?;
                    Request::UntrackPr {
                        repo,
                        number,
                        workspace: id,
                    }
                },
                PrAction::Clear { id } => return clear_prs(id),
                PrAction::Refresh => Request::RefreshPrs,
            }
        },
        Command::Ask {
            title,
            body,
            options,
            id,
        } => post_task(TaskKind::Decision, title, body, options, id)?,
        Command::Flag { title, body, id } => post_task(TaskKind::Flag, title, body, Vec::new(), id)?,
        Command::Tasks { json, all } => return list_tasks(json, all),
        Command::Task { action } => {
            require_feature(FEATURE_TASKS, "tasks")?;
            if matches!(action, TaskAction::Answer { .. } | TaskAction::Dismiss { .. }) {
                refuse_from_an_agent()?;
            }
            match action {
                TaskAction::Move { tasks, all, to, id } => return move_tasks(tasks, all, &to, id),
                TaskAction::Done { task, id } => Request::ResolveTask { id: task, workspace: id },
                TaskAction::Rm { task, id } => Request::RemoveTask { id: task, workspace: id },
                TaskAction::Answer { task, answer } => Request::AnswerTask { id: task, answer },
                TaskAction::Dismiss { task } => Request::DismissTask { id: task },
            }
        },
    };

    match client::send(&request)? {
        Response::Pong { version, features } if features.is_empty() => println!("ftmd {version}"),
        Response::Pong { version, features } => println!("ftmd {version} (features: {})", features.join(", ")),
        Response::Spawned { workspace } => println!("{}", workspace.id),
        Response::Task { task } => println!("{}", task.id),
        Response::Pr { pr } => println!("tracking {} for {}", pr.key(), pr.owner_name),
        _ => {},
    }
    Ok(())
}

/// Prints the task guide for a fresh agent session while tasks are on; never fails, since a hook's error would show
/// in the agent's session. The setting is read now, so flipping it reaches the next agent without restarting ftmd.
fn session_start() {
    let input: serde_json::Value =
        serde_json::from_str(&std::io::read_to_string(std::io::stdin()).unwrap_or_default()).unwrap_or_default();
    let source = input["source"].as_str().unwrap_or("startup");
    if let Some(out) = session_start_output(source, tasks_enabled(), prs_enabled()) {
        println!("{out}");
    }
}

/// `[tasks] enabled` in the app's config.toml; an unreadable file counts as the default, on.
fn tasks_enabled() -> bool {
    Settings::load(&ftm_core::paths::settings_path()).map_or(true, |s| s.tasks.enabled)
}

/// `[prs] enabled` in the app's config.toml; an unreadable file counts as the default, on.
fn prs_enabled() -> bool {
    Settings::load(&ftm_core::paths::settings_path()).map_or(true, |s| s.prs.enabled())
}

/// Tracks the PRs a Bash tool call just created with `gh pr create`, for the agent it ran in. Never fails: a hook's
/// error would show in the agent's session.
fn post_bash() {
    let Some(workspace) = std::env::var(ENV_WORKSPACE_ID)
        .ok()
        .and_then(|v| v.parse::<WorkspaceId>().ok())
    else {
        return;
    };
    let input = std::io::read_to_string(std::io::stdin()).unwrap_or_default();
    let created = ftm_core::pr::created_by_hook(&input);
    if created.is_empty() || !prs_enabled() {
        return;
    }
    for pr in created {
        if let PrRef::Full { repo, number, url } = pr {
            let _ = client::send(&Request::TrackPr {
                workspace,
                repo,
                number,
                url,
                take: false,
            });
        }
    }
}

/// (repo, number, url) for a PR reference; a bare number is looked up in the current directory's repo with gh.
fn resolve_pr(s: &str) -> Result<(String, u64, String)> {
    match ftm_core::pr::parse_ref(s).map_err(|e| eyre::eyre!(e))? {
        PrRef::Full { repo, number, url } => Ok((repo, number, url)),
        PrRef::Number(number) => {
            let out = std::process::Command::new("gh")
                .args(["repo", "view", "--json", "nameWithOwner,url"])
                .stdin(std::process::Stdio::null())
                .output()
                .wrap_err("running gh to find this directory's repo; pass the PR's URL or owner/repo#N instead")?;
            if !out.status.success() {
                bail!(
                    "gh repo view: {}; pass the PR's URL or owner/repo#N instead",
                    String::from_utf8_lossy(&out.stderr).trim()
                );
            }
            let v: serde_json::Value = serde_json::from_slice(&out.stdout)?;
            let (Some(repo), Some(url)) = (v["nameWithOwner"].as_str(), v["url"].as_str()) else {
                bail!("gh repo view printed something unexpected");
            };
            Ok((
                repo.to_string(),
                number,
                format!("{}/pull/{number}", url.trim_end_matches('/')),
            ))
        },
    }
}

fn clear_prs(workspace: Option<WorkspaceId>) -> Result<()> {
    let Response::Prs { prs } = client::send(&Request::ClearFinishedPrs { workspace })? else {
        bail!("unexpected response from ftmd");
    };
    match prs.len() {
        0 => println!("no merged or closed PRs to clear"),
        1 => println!("cleared 1 merged or closed PR"),
        n => println!("cleared {n} merged or closed PRs"),
    }
    Ok(())
}

fn list_prs(json: bool, all: bool) -> Result<()> {
    let Response::Prs { prs } = client::send(&Request::Prs)? else {
        bail!("unexpected response from ftmd");
    };
    let prs: Vec<Pr> = prs.into_iter().filter(|p| all || !p.state.finished()).collect();
    let Response::Workspaces { workspaces } = client::send(&Request::List)? else {
        bail!("unexpected response from ftmd");
    };
    let owner = |p: &Pr| {
        workspaces
            .iter()
            .find(|w| w.id == p.workspace && !p.unclaimed)
            .map(|w| w.display_name().to_string())
    };
    if json {
        let items: Vec<serde_json::Value> = prs
            .iter()
            .map(|p| {
                serde_json::json!({
                    "repo": p.repo,
                    "number": p.number,
                    "url": p.url,
                    "title": p.title,
                    "workspace": (!p.unclaimed).then_some(p.workspace),
                    "agent_name": owner(p),
                    "owner_name": p.owner_name,
                    "state": p.state,
                    "checks": p.checks,
                    "review": p.review,
                    "merged_at": p.merged_at,
                    "tracked_at": p.tracked_at,
                    "polled_at": p.polled_at,
                    "error": p.error,
                    "pending": p.pending,
                })
            })
            .collect();
        println!("{}", serde_json::to_string_pretty(&items)?);
        return Ok(());
    }
    for p in &prs {
        let state = match p.state {
            PrState::Unknown => "polling",
            PrState::Open => "open",
            PrState::Draft => "draft",
            PrState::Merged => "merged",
            PrState::Closed => "closed",
            PrState::Other => "?",
        };
        let checks = match p.checks {
            Checks::None => "-",
            Checks::Pending => "pending",
            Checks::Pass => "pass",
            Checks::Fail => "FAIL",
            Checks::Other => "?",
        };
        let review = match p.review {
            Review::None => "-",
            Review::ReviewRequired => "required",
            Review::Approved => "approved",
            Review::ChangesRequested => "CHANGES REQUESTED",
            Review::Other => "?",
        };
        let who = owner(p).unwrap_or_else(|| format!("{}, unclaimed", p.owner_name));
        println!(
            "{} {state} checks:{checks} review:{review} [{who}] {}",
            p.key(),
            if p.title.is_empty() { &p.url } else { &p.title }
        );
        if let Some(e) = &p.error {
            println!("    ! {e}");
        }
    }
    Ok(())
}

/// Answering or dismissing is the user's: an agent doing it would approve its own question. Not a security boundary
/// (`ftm send` types anything), only a guard against doing it by mistake.
fn refuse_from_an_agent() -> Result<()> {
    let Some(id) = std::env::var(ENV_WORKSPACE_ID)
        .ok()
        .and_then(|v| v.parse::<WorkspaceId>().ok())
    else {
        return Ok(());
    };
    let Response::Workspaces { workspaces } = client::send(&Request::List)? else {
        bail!("unexpected response from ftmd");
    };
    if workspaces.iter().any(|w| w.id == id && w.kind == Kind::Agent) {
        bail!("tasks are answered and dismissed by the user, not from an agent workspace");
    }
    Ok(())
}

fn post_task(kind: TaskKind, title: String, body: BodyArgs, options: Vec<String>, id: Option<WorkspaceId>) -> Result<Request> {
    let workspace =
        id.ok_or_else(|| eyre::eyre!("no workspace: pass --id or run inside an FTM workspace (${ENV_WORKSPACE_ID})"))?;
    if title.trim().is_empty() {
        bail!("the title is blank");
    }
    if !tasks_enabled() {
        bail!("tasks are off in FTM settings ([tasks] enabled in config.toml)");
    }
    let body = body.read()?;
    require_feature(FEATURE_TASKS, "tasks")?;
    Ok(Request::PostTask {
        workspace,
        kind,
        title,
        body,
        options,
    })
}

fn list_tasks(json: bool, all: bool) -> Result<()> {
    require_feature(FEATURE_TASKS, "tasks")?;
    let Response::Tasks { tasks } = client::send(&Request::Tasks)? else {
        bail!("unexpected response from ftmd");
    };
    let tasks: Vec<Task> = tasks.into_iter().filter(|t| all || t.state == TaskState::Open).collect();
    let Response::Workspaces { workspaces } = client::send(&Request::List)? else {
        bail!("unexpected response from ftmd");
    };
    if json {
        let items: Vec<serde_json::Value> = tasks.iter().map(|t| task_json(t, &workspaces)).collect();
        println!("{}", serde_json::to_string_pretty(&items)?);
        return Ok(());
    }
    for t in &tasks {
        let name = workspaces
            .iter()
            .find(|w| w.id == t.workspace)
            .map_or_else(|| t.owner_label(), |w| w.display_name().to_string());
        let from = if t.exited_at.is_some() {
            format!("{name}, exited")
        } else {
            name
        };
        let kind = match t.kind {
            TaskKind::Decision => "decision",
            TaskKind::Flag => "flag",
            TaskKind::Unknown => "?",
        };
        let state = match t.state {
            TaskState::Open => String::new(),
            other => format!(" ({})", format!("{other:?}").to_lowercase()),
        };
        println!("#{} {kind}{state} [{from}] {}", t.id, t.title);
        if let Some(answer) = &t.answer {
            println!("    -> {}", answer.replace('\n', "\n       "));
        }
    }
    Ok(())
}

fn move_tasks(tasks: Vec<TaskId>, all: bool, to: &str, id: Option<WorkspaceId>) -> Result<()> {
    let caller = std::env::var(ENV_WORKSPACE_ID)
        .ok()
        .and_then(|v| v.trim().parse::<WorkspaceId>().ok());
    let to = match to {
        "parent" => None,
        id => Some(
            id.parse::<WorkspaceId>()
                .map_err(|_| eyre::eyre!("--to takes a workspace id or `parent`, not {id:?}"))?,
        ),
    };
    let from = if all {
        Some(id.or(caller).ok_or_else(|| {
            eyre::eyre!("no source workspace: pass --id or run inside an FTM workspace (${ENV_WORKSPACE_ID})")
        })?)
    } else {
        id
    };
    require_feature(FEATURE_TASK_MOVE, "moving tasks")?;
    let Response::Tasks { tasks: moved } = client::send(&Request::MoveTasks {
        ids: if all { Vec::new() } else { tasks },
        from,
        to,
        caller,
    })?
    else {
        bail!("unexpected response from ftmd");
    };
    for t in moved {
        println!("{}", t.id);
    }
    Ok(())
}

/// One task for `ftm tasks --json`, with every field present (null when unset), so watchers can rely on the shape.
fn task_json(t: &Task, workspaces: &[Workspace]) -> serde_json::Value {
    let ws = workspaces.iter().find(|w| w.id == t.workspace);
    serde_json::json!({
        "id": t.id,
        "workspace": t.workspace,
        "agent_name": ws.map(Workspace::display_name).or(t.owner_name.as_deref()),
        "agent_spawn_name": ws.map(|w| w.name.as_str()).or(t.owner_spawn_name.as_deref()),
        "kind": t.kind,
        "title": t.title,
        "body": t.body,
        "options": t.options,
        "created_at": t.created_at,
        "state": t.state,
        "closed_at": t.closed_at,
        "answer": t.answer,
        "exited": t.exited_at.is_some(),
        "exited_at": t.exited_at,
        "moved_from": t.moved_from,
    })
}

/// Claude Code takes a longer burst of input as a paste, CR included, so Enter goes in its own write once the TUI has
/// had time to take in the text.
const ENTER_DELAY: Duration = Duration::from_millis(100);

fn send(pane: PaneId, text: &str, enter: bool) -> Result<()> {
    let input = |data: &str| {
        client::send(&Request::Input {
            pane,
            data: B64.encode(data),
        })
    };
    if !text.is_empty() {
        input(text)?;
        if enter {
            std::thread::sleep(ENTER_DELAY);
        }
    }
    if enter {
        input("\r")?;
    }
    Ok(())
}

/// Background subagents still running, from a Claude Code hook's input. Background shells never count: they can run
/// for good (a dev server, a log watcher).
fn running_subagents(hook_input: &str) -> u32 {
    let input: serde_json::Value = serde_json::from_str(hook_input).unwrap_or_default();
    let running = input["background_tasks"].as_array().map_or(0, |tasks| {
        tasks
            .iter()
            .filter(|t| t["type"] == "subagent" && t["status"] == "running")
            .count()
    });
    u32::try_from(running).unwrap_or(u32::MAX)
}

/// Refuses when ftmd lacks `feature`, which an older one would otherwise silently drop.
fn require_feature(feature: &str, what: &str) -> Result<()> {
    let Response::Pong { version, features } = client::send(&Request::Ping)? else {
        bail!("unexpected response from ftmd");
    };
    if !features.iter().any(|f| f == feature) {
        bail!("ftmd {version} does not support {what}; restart it on this build of ftm");
    }
    Ok(())
}

fn resolve_pane(target: PaneId) -> Result<PaneId> {
    let Response::Workspaces { workspaces } = client::send(&Request::List)? else {
        bail!("unexpected response from ftmd");
    };
    match workspaces.iter().find(|w| w.id == target) {
        Some(ws) => match ws.tabs.first() {
            Some(tab) => Ok(tab.layout.panes()[0]),
            None => bail!("workspace {target} has no panes"),
        },
        None => Ok(target),
    }
}

fn list(json: bool) -> Result<()> {
    let Response::Workspaces { workspaces } = client::send(&Request::List)? else {
        bail!("unexpected response from ftmd");
    };
    if json {
        println!("{}", serde_json::to_string_pretty(&workspaces)?);
        return Ok(());
    }
    for root in workspaces.iter().filter(|w| w.parent.is_none()) {
        print_tree(root, &workspaces, 0);
    }
    Ok(())
}

fn watch(json: bool, request: WatchRequest) -> Result<()> {
    require_feature(FEATURE_WATCH, "ftm watch")?;
    let reader = client::stream(&Request::Watch(request))?;
    let mut out = std::io::stdout().lock();
    for line in std::io::BufRead::lines(reader) {
        let line = line.wrap_err("reading ftmd's stream")?;
        if json {
            writeln!(out, "{line}")?;
        } else if let Ok(event) = serde_json::from_str::<WatchEvent>(&line) {
            writeln!(out, "{}", watch_line(&event))?;
        }
        out.flush()?;
    }
    bail!("ftmd ended the watch stream");
}

fn watch_line(e: &WatchEvent) -> String {
    let what = match &e.change {
        WatchChange::Created => "created".to_string(),
        WatchChange::Status { from, to, unseen } => {
            format!("status {from:?} -> {to:?}{}", if *unseen { " (unseen)" } else { "" })
        },
        WatchChange::Closed => "closed".to_string(),
        WatchChange::IdleStale { since } => format!("idle-stale (idle since {since})"),
    };
    format!("{} {what} {} {:?} {}", e.at, e.name, e.kind, e.id)
}

fn print_tree(ws: &Workspace, all: &[Workspace], depth: usize) {
    let location = match &ws.worktree {
        Some(wt) => format!("{} @ {}", ws.cwd.display(), wt.branch),
        None => ws.cwd.display().to_string(),
    };
    println!(
        "{:indent$}{} {:?} {:?}{}{}{} {}  {}",
        "",
        match ws.display_name() {
            shown if shown != ws.name => format!("{shown} ({})", ws.name),
            _ => ws.name.clone(),
        },
        ws.kind,
        ws.status,
        if ws.unseen { " (unseen)" } else { "" },
        if ws.pinned { " (pinned)" } else { "" },
        ws.color.as_ref().map(|c| format!(" (color {c})")).unwrap_or_default(),
        location,
        ws.id,
        indent = depth * 2
    );
    for child in all.iter().filter(|c| c.parent == Some(ws.id)) {
        print_tree(child, all, depth + 1);
    }
}

#[cfg(test)]
mod tests {
    use super::running_subagents;

    #[test]
    fn counts_running_background_subagents_only() {
        let input = r#"{"background_tasks":[{"type":"subagent","status":"running"},{"type":"subagent","status":"running"},
            {"type":"subagent","status":"completed"},{"type":"shell","status":"running"}]}"#;
        assert_eq!(running_subagents(input), 2);
        assert_eq!(running_subagents(r#"{"background_tasks":[]}"#), 0);
        assert_eq!(running_subagents(r#"{"hook_event_name":"Stop"}"#), 0);
        assert_eq!(running_subagents(""), 0);
    }
}
