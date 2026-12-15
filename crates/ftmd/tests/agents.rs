//! Agent workspaces end to end, with `FTM_AGENT_CMD` pointing at a fake `claude` that drives the real `ftm` CLI.

mod common;

use base64::{Engine, engine::general_purpose::STANDARD as B64};
use common::{Conn, alive, ftm_bin, git, start_daemon, temp_root, wait_for, wait_until, write_executable};
use ftm_core::model::{Kind, Status, Workspace, WorkspaceId};
use ftm_core::protocol::{Request, Response};
use std::collections::HashMap;
use std::io::Write;
use std::os::unix::fs::PermissionsExt;
use std::path::Path;
use std::process::Command;
use std::time::Duration;

/// Records what it was started with, then (as the leader) spawns a nested agent and a detached terminal and reports a
/// status, all through `ftm`. Like Claude Code, it ignores SIGHUP.
const FAKE_AGENT: &str = r#"#!/bin/sh
PATH="$FTM_BIN_DIR:$PATH"
out="$FAKE_OUT/$FTM_NAME"
if [ "$1" = --settings ]; then printf '%s' "$2" > "$out.settings"; shift 2; fi
: > "$out.argv"
for arg in "$@"; do printf '%s\0' "$arg" >> "$out.argv"; done
{
  echo "FTM_NAME=$FTM_NAME"
  echo "FTM_WORKSPACE_ID=$FTM_WORKSPACE_ID"
  echo "FTM_PANE_ID=$FTM_PANE_ID"
  echo "FTM_SOCKET=$FTM_SOCKET"
  echo "PWD=$(pwd -P)"
  if [ -e "$FAKE_OUT/setup-ran" ]; then echo "SETUP=yes"; else echo "SETUP=no"; fi
  echo "PID=$$"
  echo "FTM_BIN=$FTM_BIN"
} > "$out.vars"
# Like Claude Code: a placeholder title, "<glyph> <task>", then a title that is just the name (as with -n).
printf '\033]0;\342\234\263 Claude Code\007\033]2;\342\240\202 Task of %s\007\033]2;\342\234\263 %s\007' "$FTM_NAME" "$FTM_NAME"
if [ "$FTM_NAME" = leader ]; then
  ftm spawn agent --name child > "$out.child" 2>&1 || exit 1
  ftm spawn terminal --detached --name loose > "$out.detached" 2>&1 || exit 1
  ftm status working > "$out.status" 2>&1 || exit 1
  ftm rename "  fix the bug  " > "$out.rename" 2>&1 || exit 1
fi
trap '' HUP
touch "$out.ready"
exec sleep 600
"#;

const BRIEF: &str = "Fix \"the bug\" in $(whoami)'s code;\nthen `stop`.";

fn ftm(bin: &Path, socket: &Path, args: &[&str]) -> String {
    let out = Command::new(bin)
        .args(args)
        .env("FTM_SOCKET", socket)
        .env_remove("FTM_WORKSPACE_ID")
        .output()
        .unwrap();
    assert!(out.status.success(), "ftm {args:?}: {}", String::from_utf8_lossy(&out.stderr));
    String::from_utf8_lossy(&out.stdout).trim().to_string()
}

fn ls(bin: &Path, socket: &Path) -> Vec<Workspace> {
    serde_json::from_str(&ftm(bin, socket, &["ls", "--json"])).unwrap()
}

fn vars(out: &Path, name: &str) -> HashMap<String, String> {
    std::fs::read_to_string(out.join(format!("{name}.vars")))
        .unwrap()
        .lines()
        .filter_map(|l| l.split_once('=').map(|(k, v)| (k.to_string(), v.to_string())))
        .collect()
}

fn argv(out: &Path, name: &str) -> Vec<String> {
    let raw = std::fs::read(out.join(format!("{name}.argv"))).unwrap();
    raw.split(|&b| b == 0)
        .filter(|a| !a.is_empty())
        .map(|a| String::from_utf8_lossy(a).into_owned())
        .collect()
}

fn read_id(out: &Path, file: &str) -> WorkspaceId {
    let text = std::fs::read_to_string(out.join(file)).unwrap();
    text.trim().parse().unwrap_or_else(|e| panic!("{file}: {e}: {text}"))
}

#[test]
fn agents_nest_report_status_and_clean_up() {
    let bin = ftm_bin();
    let root = temp_root("agents");
    let (out, repo, config) = (root.join("out"), root.join("agentrepo"), root.join("config"));
    std::fs::create_dir_all(&out).unwrap();
    std::fs::create_dir_all(config.join("ftm/repos")).unwrap();
    std::fs::create_dir_all(root.join("home")).unwrap();

    let fake = root.join("fake-claude");
    write_executable(&fake, FAKE_AGENT.as_bytes());
    std::fs::write(
        config.join("ftm/repos/agentrepo.toml"),
        format!(
            "setup = \"touch '{}'\"\ncopy_ignored = [\".env\"]\n",
            out.join("setup-ran").display()
        ),
    )
    .unwrap();

    std::fs::create_dir_all(&repo).unwrap();
    git(&repo, &["init", "-q", "-b", "main"]);
    std::fs::write(repo.join(".gitignore"), ".env\n").unwrap();
    std::fs::write(repo.join("f"), "committed\n").unwrap();
    git(&repo, &["add", "."]);
    git(&repo, &["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "init"]);
    std::fs::write(repo.join("f"), "edited\n").unwrap();
    std::fs::write(repo.join("untracked"), "new\n").unwrap();
    std::fs::write(repo.join(".env"), "SECRET=1\n").unwrap();
    std::fs::write(root.join("brief.md"), BRIEF).unwrap();

    let daemon = start_daemon("agents", |c| {
        c.env("HOME", root.join("home"))
            .env("XDG_CONFIG_HOME", &config)
            .env("XDG_DATA_HOME", root.join("data"))
            .env("FTM_AGENT_CMD", &fake)
            .env("FTM_BIN_DIR", bin.parent().unwrap())
            .env("FAKE_OUT", &out);
    });
    let socket = daemon.socket.clone();

    let leader: WorkspaceId = ftm(
        &bin,
        &socket,
        &[
            "spawn",
            "agent",
            "--name",
            "leader",
            "--path",
            repo.to_str().unwrap(),
            "--worktree",
            "feat/leader",
            "--copy-changes",
            "--brief",
            root.join("brief.md").to_str().unwrap(),
        ],
    )
    .parse()
    .unwrap();
    let report = || {
        ["child", "detached", "status", "rename"]
            .map(|f| std::fs::read_to_string(out.join(format!("leader.{f}"))).unwrap_or_default())
            .join(" | ")
    };
    wait_for(&format!("leader to finish ({})", report()), Duration::from_secs(20), || {
        out.join("leader.ready").exists()
    });
    wait_for("child to start", Duration::from_secs(20), || out.join("child.ready").exists());

    let workspaces = ls(&bin, &socket);
    let by_id = |id: WorkspaceId| workspaces.iter().find(|w| w.id == id).unwrap().clone();
    let leader_ws = by_id(leader);
    let wt = leader_ws.cwd.clone();
    assert_eq!(wt, root.join("data/ftm/worktrees/agentrepo/feat/leader"));
    assert_eq!(leader_ws.worktree.as_ref().unwrap().branch, "feat/leader");

    // Name, brief and FTM_* env reach the agent; the repo setup ran before it.
    assert_eq!(argv(&out, "leader"), ["-n", "leader", BRIEF]);
    let lv = vars(&out, "leader");
    assert_eq!(lv["FTM_NAME"], "leader");
    assert_eq!(lv["FTM_WORKSPACE_ID"], leader.to_string());
    assert_eq!(lv["FTM_PANE_ID"], leader_ws.tabs[0].layout.panes()[0].to_string());
    assert_eq!(lv["FTM_SOCKET"], socket.to_str().unwrap());
    assert_eq!(Path::new(&lv["PWD"]), wt);
    assert_eq!(lv["SETUP"], "yes");
    assert_eq!(
        Path::new(&lv["FTM_BIN"]),
        Path::new(env!("CARGO_BIN_EXE_ftmd")).with_file_name("ftm")
    );

    // The worktree carries tracked edits, untracked files and the configured ignored files.
    assert_eq!(std::fs::read_to_string(wt.join("f")).unwrap(), "edited\n");
    assert_eq!(std::fs::read_to_string(wt.join("untracked")).unwrap(), "new\n");
    assert_eq!(std::fs::read_to_string(wt.join(".env")).unwrap(), "SECRET=1\n");

    // `ftm spawn` inside the agent nests under it unless --detached; `ftm status` reports for it.
    let child = read_id(&out, "leader.child");
    let loose = read_id(&out, "leader.detached");
    let child_ws = by_id(child);
    assert_eq!(child_ws.parent, Some(leader));
    assert_eq!(child_ws.kind, Kind::Agent);
    assert_eq!(child_ws.cwd, wt);
    assert_eq!(by_id(loose).parent, None);
    assert_eq!(by_id(loose).kind, Kind::Terminal);
    assert_eq!(leader_ws.status, Status::Working);
    assert_eq!(child_ws.status, Status::Starting);
    assert_eq!(argv(&out, "child"), ["-n", "child"]);

    // A named agent keeps its name (its SendMessage address) and is not retitled by its terminal. An unnamed one
    // runs without -n and is named by the task title its terminal gets, minus the status glyph, ignoring the
    // placeholder and a title that is just its name.
    assert_eq!(child_ws.auto_title, None);
    assert_eq!(leader_ws.auto_title, None);
    let loose_dir = root.join("unnamed-dir");
    std::fs::create_dir_all(&loose_dir).unwrap();
    let unnamed: WorkspaceId = ftm(&bin, &socket, &["spawn", "agent", "--path", loose_dir.to_str().unwrap()])
        .parse()
        .unwrap();
    wait_for("unnamed agent to start", Duration::from_secs(20), || {
        out.join("unnamed-dir.ready").exists()
    });
    assert_eq!(argv(&out, "unnamed-dir"), Vec::<String>::new());
    let titled = |id: WorkspaceId| ls(&bin, &socket).into_iter().find(|w| w.id == id).unwrap();
    wait_for("auto title", Duration::from_secs(10), || titled(unnamed).auto_title.is_some());
    let unnamed_ws = titled(unnamed);
    assert_eq!(unnamed_ws.auto_title.as_deref(), Some("Task of unnamed-dir"));
    assert_eq!(unnamed_ws.display_name(), "Task of unnamed-dir");
    assert!(ftm(&bin, &socket, &["ls"]).contains("Task of unnamed-dir (unnamed-dir)"));
    assert_eq!(
        ftm(&bin, &socket, &["ping"]),
        format!(
            "ftmd {} (features: claude_args, workspace_colors, workspace_order, spawn_color, folder_colors, move, show, tasks, prs, task_move, status_since, watch)",
            env!("CARGO_PKG_VERSION")
        )
    );
    ftm(
        &bin,
        &socket,
        &["move", &unnamed.to_string(), "--parent", &leader.to_string()],
    );
    assert_eq!(titled(unnamed).parent, Some(leader));
    let cycle = Command::new(&bin)
        .args(["move", &leader.to_string(), "--parent", &unnamed.to_string()])
        .env("FTM_SOCKET", &socket)
        .output()
        .unwrap();
    assert!(!cycle.status.success());
    assert!(String::from_utf8_lossy(&cycle.stderr).contains("descendants"));
    ftm(&bin, &socket, &["move", &unnamed.to_string(), "--top-level"]);
    assert_eq!(titled(unnamed).parent, None);
    ftm(&bin, &socket, &["close", "--id", &unnamed.to_string()]);

    // Arguments after `--` reach Claude one argv entry each, after `-n` and before the brief, which `--` shields from
    // an option taking several values. They are never shell code. Terminals refuse them.
    let extra = ["--model", "m 1", "--add-dir", "$(whoami); 'x'"];
    for (name, brief, want) in [
        (
            "extra",
            true,
            ["-n", "extra"]
                .iter()
                .chain(&extra)
                .chain(&["--", BRIEF])
                .copied()
                .collect::<Vec<_>>(),
        ),
        (
            "extra-nobrief",
            false,
            ["-n", "extra-nobrief"].iter().chain(&extra).copied().collect(),
        ),
    ] {
        let brief_path = root.join("brief.md");
        let mut args = vec!["spawn", "agent", "--name", name, "--path", loose_dir.to_str().unwrap()];
        if brief {
            args.extend(["--brief", brief_path.to_str().unwrap()]);
        }
        args.push("--");
        args.extend(extra);
        let id = ftm(&bin, &socket, &args);
        wait_for(&format!("{name} to start"), Duration::from_secs(20), || {
            out.join(format!("{name}.ready")).exists()
        });
        assert_eq!(argv(&out, name), want);
        ftm(&bin, &socket, &["close", "--id", &id]);
    }
    let refused = Command::new(&bin)
        .args([
            "spawn",
            "terminal",
            "--path",
            loose_dir.to_str().unwrap(),
            "--",
            "--model",
            "m",
        ])
        .env("FTM_SOCKET", &socket)
        .env_remove("FTM_WORKSPACE_ID")
        .output()
        .unwrap();
    assert!(!refused.status.success());
    assert!(String::from_utf8_lossy(&refused.stderr).contains("only apply to agents"));

    // `ftm rename` inside the agent retitles its own workspace; the spawn name stays for FTM_NAME and `claude -n`.
    assert_eq!(leader_ws.title.as_deref(), Some("fix the bug"));
    assert_eq!(leader_ws.name, "leader");
    assert!(ftm(&bin, &socket, &["ls"]).contains("fix the bug (leader)"));
    let cv = vars(&out, "child");
    assert_eq!(cv["FTM_WORKSPACE_ID"], child.to_string());

    // Each agent gets ftmd's hook settings; running each hook as Claude would drives the leader's status.
    let settings_path = std::fs::read_to_string(out.join("leader.settings")).unwrap();
    assert_eq!(std::fs::read_to_string(out.join("child.settings")).unwrap(), settings_path);
    let settings: serde_json::Value = serde_json::from_str(&std::fs::read_to_string(&settings_path).unwrap()).unwrap();
    for (event, matcher, status) in [
        ("PermissionRequest", None, Status::NeedsInput),
        ("PostToolUse", None, Status::Working),
        ("PreToolUse", Some("AskUserQuestion"), Status::NeedsInput),
        ("UserPromptSubmit", None, Status::Working),
        ("Notification", Some("permission_prompt"), Status::NeedsInput),
        ("Stop", None, Status::Idle),
        ("SessionEnd", None, Status::Done),
    ] {
        let group = settings["hooks"][event]
            .as_array()
            .unwrap_or_else(|| panic!("no {event} hook"))
            .iter()
            .find(|g| matcher.is_none_or(|m| g["matcher"].as_str().is_some_and(|re| re.split('|').any(|p| p == m))))
            .unwrap_or_else(|| panic!("no {event} hook for {matcher:?}"));
        let command = group["hooks"][0]["command"].as_str().unwrap();
        let ran = Command::new("/bin/sh")
            .args(["-c", command])
            .env("FTM_SOCKET", &socket)
            .env("FTM_WORKSPACE_ID", leader.to_string())
            .output()
            .unwrap();
        assert!(ran.status.success() && ran.stdout.is_empty(), "{event} hook: {ran:?}");
        let now = ls(&bin, &socket).into_iter().find(|w| w.id == leader).unwrap();
        assert_eq!(now.status, status, "after {event}");
        assert_eq!(now.unseen, matches!(event, "Stop" | "SessionEnd"), "unseen after {event}");
    }
    // The Stop hook reads Claude's input: running background subagents are kept, finished ones and shells are not.
    let stop = settings["hooks"]["Stop"][0]["hooks"][0]["command"].as_str().unwrap();
    let stop_with = |input: &str| {
        let mut child = Command::new("/bin/sh")
            .args(["-c", stop])
            .env("FTM_SOCKET", &socket)
            .env("FTM_WORKSPACE_ID", leader.to_string())
            .stdin(std::process::Stdio::piped())
            .spawn()
            .unwrap();
        child.stdin.take().unwrap().write_all(input.as_bytes()).unwrap();
        assert!(child.wait().unwrap().success());
        ls(&bin, &socket).into_iter().find(|w| w.id == leader).unwrap()
    };
    let tasks = r#"{"hook_event_name":"Stop","background_tasks":[
        {"id":"a","type":"subagent","status":"running"},{"id":"b","type":"subagent","status":"running"},
        {"id":"c","type":"subagent","status":"completed"},{"id":"d","type":"shell","status":"running"}]}"#;
    let now = stop_with(tasks);
    assert_eq!((now.status, now.background_agents), (Status::Idle, 2));
    assert_eq!(stop_with(r#"{"background_tasks":[]}"#).background_agents, 0);
    assert_eq!(stop_with(tasks).background_agents, 2);
    assert_eq!(
        stop_with("not json").background_agents,
        0,
        "unreadable input still reports idle"
    );
    let idle_prompt = settings["hooks"]["Notification"]
        .as_array()
        .unwrap()
        .iter()
        .any(|g| g["matcher"].as_str().is_none_or(|m| m.split('|').any(|p| p == "idle_prompt")));
    assert!(!idle_prompt, "the 60s idle reminder must not mark an agent as needing input");
    // A hook outside ftm (no workspace) is a silent no-op.
    let stray = Command::new("/bin/sh")
        .args(["-c", settings["hooks"]["Stop"][0]["hooks"][0]["command"].as_str().unwrap()])
        .env("FTM_SOCKET", "/tmp/ftm-nothing-here.sock")
        .env_remove("FTM_WORKSPACE_ID")
        .output()
        .unwrap();
    assert!(stray.status.success() && stray.stdout.is_empty() && stray.stderr.is_empty());

    // Closing the leader stops its HUP-ignoring agent, reparents the child, and removes a clean worktree and its
    // merged branch.
    let leader_pid: i32 = lv["PID"].parse().unwrap();
    let child_pid: i32 = cv["PID"].parse().unwrap();
    assert!(alive(leader_pid));
    git(&wt, &["checkout", "--", "."]);
    git(&wt, &["clean", "-fdqx"]);
    ftm(&bin, &socket, &["close", "--id", &leader.to_string(), "--remove-worktree"]);
    wait_for("leader agent to die", Duration::from_secs(10), || !alive(leader_pid));
    assert!(!wt.exists());
    assert!(git(&repo, &["branch", "--list", "feat/leader"]).is_empty());
    let after = ls(&bin, &socket);
    assert!(after.iter().all(|w| w.id != leader));
    assert_eq!(after.iter().find(|w| w.id == child).unwrap().parent, None);
    assert!(alive(child_pid));

    // Stopping ftmd right after a close still finishes killing the HUP-ignoring agent.
    let mut conn = Conn::open(&socket);
    for id in [child, loose] {
        conn.send(&Request::Close {
            id,
            remove_worktree: false,
        });
    }
    assert!(ls(&bin, &socket).is_empty());
    drop(daemon);
    wait_for("child agent to die with ftmd", Duration::from_secs(1), || !alive(child_pid));
}

/// The repo's setup is POSIX sh even when the login shell is fish, and an agent that exits before it ever reports a
/// status leaves its pane on screen and its workspace `failed` rather than an empty sidebar row.
#[test]
fn setup_runs_in_sh_and_an_agent_that_never_starts_fails_visibly() {
    let bin = ftm_bin();
    let root = temp_root("failed");
    let (out, repo, config) = (root.join("out"), root.join("failrepo"), root.join("config"));
    std::fs::create_dir_all(&out).unwrap();
    std::fs::create_dir_all(config.join("ftm/repos")).unwrap();
    std::fs::create_dir_all(root.join("home")).unwrap();
    std::fs::write(
        config.join("ftm/repos/failrepo.toml"),
        format!(
            "setup = '''if [ -n \"$FTM_NAME\" ]; then touch \"{}\"; fi'''\n",
            out.join("setup-ran").display()
        ),
    )
    .unwrap();
    std::fs::create_dir_all(&repo).unwrap();
    git(&repo, &["init", "-q", "-b", "main"]);
    git(
        &repo,
        &[
            "-c",
            "user.name=t",
            "-c",
            "user.email=t@t",
            "commit",
            "-q",
            "--allow-empty",
            "-m",
            "init",
        ],
    );

    let shell = ["/usr/bin/fish", "/bin/fish", "/opt/homebrew/bin/fish"]
        .into_iter()
        .find(|s| Path::new(s).exists())
        .unwrap_or("/bin/sh");
    let daemon = start_daemon("failed", |c| {
        c.env("HOME", root.join("home"))
            .env("SHELL", shell)
            .env("XDG_CONFIG_HOME", &config)
            .env("XDG_DATA_HOME", root.join("data"))
            .env("FTM_AGENT_CMD", "/bin/sh -c 'echo no-claude-here; kill -9 $PPID'");
    });
    let socket = daemon.socket.clone();

    let id: WorkspaceId = ftm(
        &bin,
        &socket,
        &[
            "spawn",
            "agent",
            "--name",
            "doomed",
            "--path",
            repo.to_str().unwrap(),
            "--worktree",
            "feat/doomed",
        ],
    )
    .parse()
    .unwrap();
    let mut conn = Conn::open(&socket);
    wait_until(&mut conn, "agent to fail", |all| {
        all.iter().any(|w| w.id == id && w.status == Status::Failed)
    });
    assert!(out.join("setup-ran").exists(), "setup did not run under {shell}");

    let ws = conn.list().into_iter().find(|w| w.id == id).unwrap();
    assert_eq!(ws.tabs.len(), 1);
    let pane = ws.tabs[0].layout.panes()[0];
    let Response::Output { data } = conn.send(&Request::Capture { pane, raw: false }) else {
        panic!("capture failed")
    };
    let screen = String::from_utf8(B64.decode(data).unwrap()).unwrap();
    assert!(screen.contains("no-claude-here"), "{screen}");
    assert!(screen.contains("exited before it started"), "{screen}");

    // The dead pane takes typing and resizes without errors, and closes like any other.
    conn.type_in(pane, "hello\r");
    assert!(matches!(
        conn.send(&Request::Resize {
            pane,
            cols: 100,
            rows: 30
        }),
        Response::Ok
    ));
    conn.send(&Request::ClosePane { pane });
    wait_until(&mut conn, "pane to close", |all| {
        all.iter().any(|w| w.id == id && w.tabs.is_empty())
    });
    conn.send(&Request::Close {
        id,
        remove_worktree: false,
    });
    drop(daemon);
}

#[test]
fn pin_only_top_level_workspaces() {
    let dir = temp_root("pin");
    let daemon = start_daemon("pin", |_| {});
    let bin = ftm_bin();
    let socket = &daemon.socket;
    let path = dir.to_str().unwrap();
    let parent = ftm(&bin, socket, &["spawn", "terminal", "--path", path, "--name", "parent"]);
    let child = ftm(
        &bin,
        socket,
        &["spawn", "terminal", "--path", path, "--name", "child", "--parent", &parent],
    );
    let pinned = |id: &str| ls(&bin, socket).into_iter().find(|w| w.id.to_string() == id).unwrap().pinned;

    ftm(&bin, socket, &["pin", &parent]);
    assert!(pinned(&parent));
    assert!(
        ftm(&bin, socket, &["ls"])
            .lines()
            .any(|l| l.starts_with("parent ") && l.contains("(pinned)"))
    );

    let refused = Command::new(&bin)
        .args(["pin"])
        .env("FTM_SOCKET", socket)
        .env("FTM_WORKSPACE_ID", &child)
        .output()
        .unwrap();
    assert!(!refused.status.success());
    assert!(String::from_utf8_lossy(&refused.stderr).contains("top-level"));
    assert!(!pinned(&child));

    ftm(&bin, socket, &["unpin", &parent]);
    assert!(!pinned(&parent));

    // Once its parent is gone the child is top-level and can be pinned.
    ftm(&bin, socket, &["close", "--id", &parent]);
    ftm(&bin, socket, &["pin", &child]);
    assert!(pinned(&child));
}

#[test]
fn color_workspaces() {
    let dir = temp_root("color");
    let daemon = start_daemon("color", |_| {});
    let bin = ftm_bin();
    let socket = &daemon.socket;
    let path = dir.to_str().unwrap();
    let parent = ftm(&bin, socket, &["spawn", "terminal", "--path", path, "--name", "parent"]);
    let child = ftm(
        &bin,
        socket,
        &["spawn", "terminal", "--path", path, "--name", "child", "--parent", &parent],
    );
    let color = |id: &str| ls(&bin, socket).into_iter().find(|w| w.id.to_string() == id).unwrap().color;

    ftm(&bin, socket, &["color", "Blue", "--id", &parent]);
    assert_eq!(color(&parent).as_deref(), Some("blue"));
    assert!(
        ftm(&bin, socket, &["ls"])
            .lines()
            .any(|l| l.starts_with("parent ") && l.contains("(color blue)"))
    );
    // Unlike pinning, a nested workspace can have its own color.
    ftm(&bin, socket, &["color", "#FF8800", "--id", &child]);
    assert_eq!(color(&child).as_deref(), Some("#ff8800"));

    let refused = Command::new(&bin)
        .args(["color", "teal", "--id", &parent])
        .env("FTM_SOCKET", socket)
        .output()
        .unwrap();
    assert!(!refused.status.success());
    assert!(String::from_utf8_lossy(&refused.stderr).contains("unknown color"));
    assert_eq!(color(&parent).as_deref(), Some("blue"));

    ftm(&bin, socket, &["color", "--clear", "--id", &parent]);
    assert_eq!(color(&parent), None);

    let spawned = ftm(
        &bin,
        socket,
        &[
            "spawn", "terminal", "--path", path, "--name", "colored", "--color", " Purple ",
        ],
    );
    assert_eq!(color(&spawned).as_deref(), Some("purple"));
    let hex = ftm(&bin, socket, &["spawn", "terminal", "--path", path, "--color", "#00AA11"]);
    assert_eq!(color(&hex).as_deref(), Some("#00aa11"));

    let is_hex = |c: Option<String>| c.is_some_and(|c| c.len() == 7 && c.starts_with('#'));
    ftm(&bin, socket, &["color", "Random", "--id", &parent]);
    assert!(is_hex(color(&parent)));
    let random = ftm(&bin, socket, &["spawn", "terminal", "--path", path, "--color", "random"]);
    assert!(is_hex(color(&random)));

    // Children of a colored parent start near its color, each different; an explicit color wins, and recoloring the
    // parent later leaves them be.
    ftm(&bin, socket, &["color", "blue", "--id", &parent]);
    let kid = |extra: &[&str]| {
        let args = [&["spawn", "terminal", "--path", path, "--parent", &parent][..], extra].concat();
        ftm(&bin, socket, &args)
    };
    let (a, b) = (kid(&[]), kid(&[]));
    let (ca, cb) = (color(&a), color(&b));
    assert!(is_hex(ca.clone()) && is_hex(cb.clone()));
    assert!(ca != cb && ca.as_deref() != Some("#0091ff"), "{ca:?} {cb:?}");
    assert_eq!(color(&kid(&["--color", "red"])).as_deref(), Some("red"));
    ftm(&bin, socket, &["color", "green", "--id", &parent]);
    assert_eq!(color(&a), ca);
    assert_eq!(color(&child).as_deref(), Some("#ff8800"));
    ftm(&bin, socket, &["color", "--clear", "--id", &parent]);
    assert_eq!(color(&kid(&[])), None);
}

/// New worktrees get the source checkout's gitignored files, minus big rebuildable directories at any depth and the
/// repo's own excludes; an explicit `copy_ignored` list copies only what it names, and `false` copies nothing.
#[test]
fn worktrees_copy_ignored_files() {
    let bin = ftm_bin();
    let root = temp_root("ignored");
    let (repo, config) = (root.join("ignrepo"), root.join("config"));
    std::fs::create_dir_all(config.join("ftm/repos")).unwrap();
    std::fs::create_dir_all(root.join("home")).unwrap();
    std::fs::create_dir_all(root.join("outside")).unwrap();
    std::fs::write(root.join("outside/secret"), "outside\n").unwrap();

    std::fs::create_dir_all(&repo).unwrap();
    git(&repo, &["init", "-q", "-b", "main"]);
    std::fs::write(
        repo.join(".gitignore"),
        ".env\n.claude/\n.venv/\nnode_modules/\ntarget/\n__pycache__/\ndbt_profiles/\nbig/\nlink\n",
    )
    .unwrap();
    std::fs::create_dir_all(repo.join("pkg")).unwrap();
    std::fs::write(repo.join("pkg/index.js"), "tracked\n").unwrap();
    git(&repo, &["add", "."]);
    git(&repo, &["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "init"]);
    let write = |rel: &str, body: &str, mode: u32| {
        let p = repo.join(rel);
        std::fs::create_dir_all(p.parent().unwrap()).unwrap();
        std::fs::write(&p, body).unwrap();
        std::fs::set_permissions(&p, std::fs::Permissions::from_mode(mode)).unwrap();
    };
    write(".env", "SECRET=1\n", 0o644);
    write(".claude/settings.local.json", "{}\n", 0o644);
    write(".claude/node_modules/dep.js", "x\n", 0o644);
    write(".claude/worktrees/other/.git", "gitdir: elsewhere\n", 0o644);
    write(".venv/bin/python", "x\n", 0o755);
    write("pkg/node_modules/dep.js", "x\n", 0o644);
    write("pkg/__pycache__/m.pyc", "x\n", 0o644);
    write("target/debug/bin", "x\n", 0o755);
    write("dbt_profiles/profiles.yml", "dev: {}\n", 0o600);
    write("dbt_profiles/run.sh", "#!/bin/sh\n", 0o755);
    write("big/data.bin", "lots\n", 0o644);
    std::os::unix::fs::symlink("../outside/secret", repo.join("link")).unwrap();
    write(".claude/locked", "x\n", 0o000);
    write(".claude/sealed/inner", "x\n", 0o644);
    std::fs::set_permissions(repo.join(".claude/sealed"), std::fs::Permissions::from_mode(0o000)).unwrap();

    let daemon = start_daemon("ignored", |c| {
        c.env("HOME", root.join("home"))
            .env("XDG_CONFIG_HOME", &config)
            .env("XDG_DATA_HOME", root.join("data"));
    });
    let socket = daemon.socket.clone();
    let spawn = |branch: &str, repo_config: &str| {
        std::fs::write(config.join("ftm/repos/ignrepo.toml"), repo_config).unwrap();
        let id = ftm(
            &bin,
            &socket,
            &["spawn", "terminal", "--path", repo.to_str().unwrap(), "--worktree", branch],
        );
        ftm(&bin, &socket, &["close", "--id", &id]);
        root.join("data/ftm/worktrees/ignrepo").join(branch)
    };
    let mode = |p: &Path| std::fs::metadata(p).unwrap().permissions().mode() & 0o777;

    let wt = spawn("default", "");
    assert_eq!(std::fs::read_to_string(wt.join(".env")).unwrap(), "SECRET=1\n");
    assert!(wt.join(".claude/settings.local.json").is_file());
    assert_eq!(mode(&wt.join("dbt_profiles/profiles.yml")), 0o600);
    assert_eq!(mode(&wt.join("dbt_profiles/run.sh")), 0o755);
    assert!(wt.join("big/data.bin").is_file());
    assert!(wt.join("link").symlink_metadata().unwrap().file_type().is_symlink());
    assert_eq!(std::fs::read_link(wt.join("link")).unwrap(), Path::new("../outside/secret"));
    for skipped in [
        ".venv",
        "target",
        "pkg/node_modules",
        "pkg/__pycache__",
        ".claude/node_modules",
        ".claude/worktrees/other",
    ] {
        assert!(!wt.join(skipped).exists(), "{skipped} was copied");
    }
    assert!(wt.join("pkg/index.js").is_file());
    // Unreadable paths are logged and left out; the rest still comes over.
    assert!(!wt.join(".claude/locked").exists() && !wt.join(".claude/sealed/inner").exists());

    let wt = spawn("exclude", "copy_ignored_exclude = [\"big\", \"*.sh\"]\n");
    assert!(wt.join(".env").is_file() && wt.join("dbt_profiles/profiles.yml").is_file());
    assert!(!wt.join("big").exists() && !wt.join("dbt_profiles/run.sh").exists());
    assert!(!wt.join(".venv").exists());

    let wt = spawn("explicit", "copy_ignored = [\".env\", \"target\"]\n");
    assert!(wt.join(".env").is_file() && wt.join("target/debug/bin").is_file());
    assert!(!wt.join(".claude").exists() && !wt.join("dbt_profiles").exists());

    let wt = spawn("disabled", "copy_ignored = false\n");
    assert!(wt.join("pkg/index.js").is_file());
    assert!(!wt.join(".env").exists() && !wt.join(".claude").exists());

    drop(daemon);
    std::fs::set_permissions(repo.join(".claude/sealed"), std::fs::Permissions::from_mode(0o755)).unwrap();
}

/// An ftmd from before `claude_args` would start a plain agent without them (for `--resume`, a new session), so the
/// CLI refuses rather than sending them to one.
#[test]
fn claude_args_are_refused_by_an_older_ftmd() {
    let root = temp_root("oldftmd");
    let socket = root.join("old.sock");
    let listener = std::os::unix::net::UnixListener::bind(&socket).unwrap();
    let server = std::thread::spawn(move || {
        let mut requests = String::new();
        for _ in 0..6 {
            let (stream, _) = listener.accept().unwrap();
            std::io::BufRead::read_line(&mut std::io::BufReader::new(&stream), &mut requests).unwrap();
            (&stream).write_all(b"{\"result\":\"pong\",\"version\":\"0.1.8\"}\n").unwrap();
        }
        requests
    });
    // Without features, `ftm ping` prints what it always did.
    let ping = Command::new(ftm_bin())
        .arg("ping")
        .env("FTM_SOCKET", &socket)
        .output()
        .unwrap();
    assert_eq!(String::from_utf8_lossy(&ping.stdout), "ftmd 0.1.8\n");
    let out = Command::new(ftm_bin())
        .args(["spawn", "agent", "--path", root.to_str().unwrap(), "--", "--resume", "x"])
        .env("FTM_SOCKET", &socket)
        .env_remove("FTM_WORKSPACE_ID")
        .output()
        .unwrap();
    assert!(!out.status.success());
    assert!(String::from_utf8_lossy(&out.stderr).contains("ftmd 0.1.8 does not support claude arguments"));
    // Nor does it get a color it would drop.
    let out = Command::new(ftm_bin())
        .args(["spawn", "terminal", "--path", root.to_str().unwrap(), "--color", "blue"])
        .env("FTM_SOCKET", &socket)
        .env_remove("FTM_WORKSPACE_ID")
        .output()
        .unwrap();
    assert!(!out.status.success());
    assert!(String::from_utf8_lossy(&out.stderr).contains("ftmd 0.1.8 does not support --color"));
    // Nor tasks, which it would answer with a parse error rather than a reason.
    let id = WorkspaceId::nil().to_string();
    for args in [&["ask", "q", "--id", &id][..], &["flag", "f", "--id", &id], &["tasks"]] {
        let out = Command::new(ftm_bin())
            .args(args)
            .env("FTM_SOCKET", &socket)
            .output()
            .unwrap();
        assert!(!out.status.success(), "{args:?}");
        let stderr = String::from_utf8_lossy(&out.stderr);
        assert!(stderr.contains("ftmd 0.1.8 does not support tasks"), "{args:?}: {stderr}");
    }
    assert!(
        server.join().unwrap().lines().all(|r| r.contains(r#""op":"ping""#)),
        "only pings reach the old ftmd"
    );
}

/// Posts a decision and a flag through `ftm`, then records every byte typed into its pane. `paste` agents turn on
/// bracketed paste first, as Claude Code does. `live` agents record under `$FAKE_LIVE`, a shell named `claude`.
const TASK_AGENT: &str = r###"#!/bin/sh
PATH="$FTM_BIN_DIR:$PATH"
out="$FAKE_OUT/$FTM_NAME"
ftm ask "Pick a
  database" --body "## Found
Both work." --option Postgres --option SQLite > "$out.ask" 2>&1 || exit 1
printf 'Tests are flaky\n' | ftm flag "CI is red" --body-file - > "$out.flag" 2>&1 || exit 1
case "$FTM_NAME" in paste*) printf '\033[?2004h' ;; esac
trap '' HUP
stty raw -echo
case "$FTM_NAME" in live*) exec "$FAKE_LIVE" -c 'touch "$1.ready"; cat; :' claude "$out" > "$out.typed" ;; esac
touch "$out.ready"
exec cat > "$out.typed"
"###;

fn ftm_err(bin: &Path, socket: &Path, args: &[&str]) -> String {
    let out = Command::new(bin)
        .args(args)
        .env("FTM_SOCKET", socket)
        .env_remove("FTM_WORKSPACE_ID")
        .output()
        .unwrap();
    assert!(!out.status.success(), "ftm {args:?} should fail");
    String::from_utf8_lossy(&out.stderr).into_owned()
}

fn tasks(bin: &Path, socket: &Path, all: bool) -> Vec<ftm_core::task::Task> {
    let args: &[&str] = if all {
        &["tasks", "--json", "--all"]
    } else {
        &["tasks", "--json"]
    };
    serde_json::from_str(&ftm(bin, socket, args)).unwrap()
}

#[test]
fn tasks_reach_the_agent_that_posted_them() {
    use ftm_core::task::{TaskKind, TaskState};
    let bin = ftm_bin();
    let root = temp_root("tasks");
    let out = root.join("out");
    std::fs::create_dir_all(&out).unwrap();
    let fake = root.join("fake-claude");
    write_executable(&fake, TASK_AGENT.as_bytes());
    let mut daemon = start_daemon("tasks", |c| {
        c.env("FTM_AGENT_CMD", &fake)
            .env("FTM_BIN_DIR", bin.parent().unwrap())
            .env("FAKE_OUT", &out);
    });
    let socket = daemon.socket.clone();
    let spawn = |name: &str| -> WorkspaceId {
        let id = ftm(
            &bin,
            &socket,
            &["spawn", "agent", "--name", name, "--path", root.to_str().unwrap()],
        );
        wait_for(&format!("{name} to post"), Duration::from_secs(20), || {
            out.join(format!("{name}.ready")).exists()
        });
        id.parse().unwrap()
    };
    let (paste, plain) = (spawn("paste"), spawn("plain"));
    let typed = |name: &str| std::fs::read(out.join(format!("{name}.typed"))).unwrap_or_default();
    let id_of = |name: &str, kind: &str| -> u64 {
        let text = std::fs::read_to_string(out.join(format!("{name}.{kind}"))).unwrap();
        text.trim().parse().unwrap_or_else(|e| panic!("{name}.{kind}: {e}: {text}"))
    };
    let (ask, flag) = (id_of("paste", "ask"), id_of("paste", "flag"));

    let open = tasks(&bin, &socket, false);
    assert_eq!(open.len(), 4);
    let decision = open.iter().find(|t| t.id == ask).unwrap();
    assert_eq!(
        (decision.kind, decision.state, decision.workspace),
        (TaskKind::Decision, TaskState::Open, paste)
    );
    assert_eq!(decision.title, "Pick a database");
    assert_eq!(decision.body.as_deref(), Some("## Found\nBoth work."));
    assert_eq!(decision.options, ["Postgres", "SQLite"]);
    let fyi = open.iter().find(|t| t.id == flag).unwrap();
    assert_eq!((fyi.kind, fyi.body.as_deref()), (TaskKind::Flag, Some("Tests are flaky\n")));

    // A multi-line answer goes in as one bracketed paste, then Enter on its own.
    ftm(
        &bin,
        &socket,
        &["task", "answer", &ask.to_string(), "Postgres.\nUse the pool."],
    );
    let want = format!("\x1b[200~[FTM task #{ask} answered] Q: Pick a database — A:\nPostgres.\nUse the pool.\x1b[201~\r");
    wait_for("the answer to be typed", Duration::from_secs(10), || {
        typed("paste") == want.as_bytes()
    });
    let answered = tasks(&bin, &socket, true).into_iter().find(|t| t.id == ask).unwrap();
    assert_eq!(
        (answered.state, answered.answer.as_deref()),
        (TaskState::Answered, Some("Postgres.\nUse the pool."))
    );
    assert!(ftm_err(&bin, &socket, &["task", "answer", &ask.to_string(), "again"]).contains("already answered"));

    // An agent cannot answer or dismiss a task, its own or another's, by mistake.
    for args in [&["task", "answer", "1", "yes"][..], &["task", "dismiss", "1"]] {
        let out = Command::new(&bin)
            .args(args)
            .env("FTM_SOCKET", &socket)
            .env("FTM_WORKSPACE_ID", plain.to_string())
            .output()
            .unwrap();
        let stderr = String::from_utf8_lossy(&out.stderr);
        assert!(
            !out.status.success() && stderr.contains("not from an agent workspace"),
            "{stderr}"
        );
    }

    // `--json` keeps every field on every item, with the agent's names.
    let json: Vec<serde_json::Value> = serde_json::from_str(&ftm(&bin, &socket, &["tasks", "--json", "--all"])).unwrap();
    let keys = [
        "id",
        "workspace",
        "agent_name",
        "agent_spawn_name",
        "kind",
        "title",
        "body",
        "options",
        "created_at",
        "state",
        "closed_at",
        "answer",
        "exited",
        "exited_at",
        "moved_from",
    ];
    for item in &json {
        let mut have: Vec<&str> = item.as_object().unwrap().keys().map(String::as_str).collect();
        have.sort_unstable();
        let mut want = keys.to_vec();
        want.sort_unstable();
        assert_eq!(have, want);
    }
    let answered_json = json.iter().find(|t| t["id"] == ask).unwrap();
    assert_eq!(answered_json["agent_spawn_name"], "paste");
    assert_eq!(answered_json["state"], "answered");
    assert!(answered_json["closed_at"].is_u64());
    let open_json = json.iter().find(|t| t["id"] == flag).unwrap();
    assert!(open_json["closed_at"].is_null() && open_json["answer"].is_null());

    // Without bracketed paste the reply goes on one line, so no newline submits half of it.
    let plain_flag = id_of("plain", "flag");
    ftm(&bin, &socket, &["task", "answer", &plain_flag.to_string(), "ok,\nwill look"]);
    let want = format!("[FTM task #{plain_flag} reply] FYI: CI is red — A: ok, will look\r");
    wait_for("the plain reply to be typed", Duration::from_secs(10), || {
        typed("plain") == want.as_bytes()
    });

    // An agent withdraws only its own tasks, and a withdrawn task cannot be answered.
    let flag_s = flag.to_string();
    let foreign = ftm_err(&bin, &socket, &["task", "done", &flag_s, "--id", &plain.to_string()]);
    assert!(foreign.contains("another workspace"), "{foreign}");
    ftm(&bin, &socket, &["task", "done", &flag_s, "--id", &paste.to_string()]);
    let late = ftm_err(&bin, &socket, &["task", "answer", &flag_s, "too late"]);
    assert!(late.contains("resolved by the agent"), "{late}");
    ftm(&bin, &socket, &["task", "rm", &flag_s]);
    assert!(ftm_err(&bin, &socket, &["task", "answer", &flag_s, "x"]).contains("may have withdrawn it"));

    // An agent showing a prompt would take typed text as keys for it, so the answer waits and the task stays open.
    let plain_ask = id_of("plain", "ask");
    ftm(&bin, &socket, &["status", "needs-input", "--id", &plain.to_string()]);
    let busy = ftm_err(&bin, &socket, &["task", "answer", &plain_ask.to_string(), "x"]);
    assert!(busy.contains("waiting on a prompt"), "{busy}");
    assert_eq!(
        tasks(&bin, &socket, false).iter().map(|t| t.id).collect::<Vec<_>>(),
        [plain_ask]
    );

    // Tasks survive a restart, numbering carries on, and closing the workspace keeps its tasks, marked exited.
    daemon.restart();
    let kept = tasks(&bin, &socket, true);
    assert_eq!(
        kept.iter().map(|t| t.id).collect::<Vec<_>>(),
        [ask, id_of("plain", "ask"), plain_flag]
    );
    let next = ftm(&bin, &socket, &["flag", "after restart", "--id", &plain.to_string()]);
    assert!(next.parse::<u64>().unwrap() > ask.max(plain_ask).max(plain_flag).max(flag));
    ftm(&bin, &socket, &["task", "dismiss", &next]);
    ftm(&bin, &socket, &["close", "--id", &plain.to_string()]);
    let after = tasks(&bin, &socket, true);
    assert_eq!(
        after.iter().map(|t| t.id).collect::<Vec<_>>(),
        [ask, plain_ask, plain_flag, next.parse().unwrap()]
    );
    assert!(after.iter().all(|t| t.exited_at.is_some() == (t.workspace == plain)));
    assert!(ftm_err(&bin, &socket, &["ask", " ", "--id", &paste.to_string()]).contains("blank"));
}

#[test]
fn a_claude_running_without_hooks_still_gets_answers() {
    let bin = ftm_bin();
    let root = temp_root("tasks-live");
    let out = root.join("out");
    std::fs::create_dir_all(&out).unwrap();
    let fake = root.join("fake-claude");
    write_executable(&fake, TASK_AGENT.as_bytes());
    let live_claude = root.join("claude");
    // bash, not cat: multi-call coreutils (uutils) refuse to run as `claude`. A link, since newer macOS kills a copy of a
    // system binary.
    std::os::unix::fs::symlink("/bin/bash", &live_claude).unwrap();
    let daemon = start_daemon("tasks-live", |c| {
        c.env("FTM_AGENT_CMD", &fake)
            .env("FTM_BIN_DIR", bin.parent().unwrap())
            .env("FAKE_OUT", &out)
            .env("FAKE_LIVE", &live_claude);
    });
    let socket = daemon.socket.clone();
    let spawn = |name: &str| -> String {
        let id = ftm(
            &bin,
            &socket,
            &["spawn", "agent", "--name", name, "--path", root.to_str().unwrap()],
        );
        wait_for(&format!("{name} to post"), Duration::from_secs(20), || {
            out.join(format!("{name}.ready")).exists()
        });
        id
    };
    let (live, gone) = (spawn("live"), spawn("gone"));
    let ask = |name: &str| {
        std::fs::read_to_string(out.join(format!("{name}.ask")))
            .unwrap()
            .trim()
            .to_string()
    };

    // Both look ended, as after a crash and a hand-typed `claude --resume`, which runs no hooks.
    for id in [&live, &gone] {
        ftm(&bin, &socket, &["status", "done", "--id", id]);
    }
    let ended = ftm_err(&bin, &socket, &["task", "answer", &ask("gone"), "x"]);
    assert!(ended.contains("Claude session has ended"), "{ended}");
    ftm(&bin, &socket, &["task", "answer", &ask("live"), "yes"]);
    let want = format!("[FTM task #{} answered] Q: Pick a database — A: yes\r", ask("live"));
    wait_for("the answer to reach the running claude", Duration::from_secs(10), || {
        std::fs::read(out.join("live.typed")).unwrap_or_default() == want.as_bytes()
    });
}

/// Runs `ftm` as if from inside workspace `ws` (`FTM_WORKSPACE_ID`), returning success, stdout and stderr.
fn ftm_in(bin: &Path, socket: &Path, ws: Option<WorkspaceId>, args: &[&str]) -> (bool, String, String) {
    let mut cmd = Command::new(bin);
    cmd.args(args).env("FTM_SOCKET", socket).env_remove("FTM_WORKSPACE_ID");
    if let Some(ws) = ws {
        cmd.env("FTM_WORKSPACE_ID", ws.to_string());
    }
    let out = cmd.output().unwrap();
    (
        out.status.success(),
        String::from_utf8_lossy(&out.stdout).trim().to_string(),
        String::from_utf8_lossy(&out.stderr).into_owned(),
    )
}

#[test]
fn exited_agents_keep_their_tasks_and_tasks_move() {
    use ftm_core::task::TaskState;
    let bin = ftm_bin();
    let root = temp_root("task-move");
    let out = root.join("out");
    std::fs::create_dir_all(&out).unwrap();
    let fake = root.join("fake-claude");
    write_executable(&fake, TASK_AGENT.as_bytes());
    let mut daemon = start_daemon("task-move", |c| {
        c.env("FTM_AGENT_CMD", &fake)
            .env("FTM_BIN_DIR", bin.parent().unwrap())
            .env("FAKE_OUT", &out);
    });
    let socket = daemon.socket.clone();
    let path = root.to_str().unwrap();
    let spawn = |name: &str, parent: Option<WorkspaceId>| -> WorkspaceId {
        let parent = parent.map(|p| p.to_string());
        let mut args = vec!["spawn", "agent", "--name", name, "--path", path];
        if let Some(p) = &parent {
            args.extend(["--parent", p]);
        }
        let id = ftm(&bin, &socket, &args);
        wait_for(&format!("{name} to post"), Duration::from_secs(20), || {
            out.join(format!("{name}.ready")).exists()
        });
        id.parse().unwrap()
    };
    let boss = spawn("paste-boss", None);
    let a = spawn("paste-a", Some(boss));
    let b = spawn("paste-b", None);
    let term: WorkspaceId = ftm(&bin, &socket, &["spawn", "terminal", "--name", "term", "--path", path])
        .parse()
        .unwrap();
    let id_of = |name: &str, kind: &str| -> String {
        std::fs::read_to_string(out.join(format!("{name}.{kind}")))
            .unwrap()
            .trim()
            .to_string()
    };
    let typed = |name: &str| {
        String::from_utf8_lossy(&std::fs::read(out.join(format!("{name}.typed"))).unwrap_or_default()).into_owned()
    };
    let task = |id: &str| {
        tasks(&bin, &socket, true)
            .into_iter()
            .find(|t| t.id.to_string() == id)
            .unwrap()
    };
    let (a_ask, a_flag, b_ask, b_flag) = (
        id_of("paste-a", "ask"),
        id_of("paste-a", "flag"),
        id_of("paste-b", "ask"),
        id_of("paste-b", "flag"),
    );
    let fails = |ws: Option<WorkspaceId>, args: &[&str], why: &str| {
        let (ok, _, err) = ftm_in(&bin, &socket, ws, args);
        assert!(!ok && err.contains(why), "ftm {args:?}: {err}");
    };

    // An agent moves only its own tasks; `parent` is its parent workspace.
    fails(
        Some(a),
        &["task", "move", &b_ask, "--to", "parent"],
        "only move its own tasks",
    );
    fails(
        Some(a),
        &["task", "move", "--all", "--id", &b.to_string(), "--to", "parent"],
        "only move its own tasks",
    );
    let (ok, moved, err) = ftm_in(&bin, &socket, Some(a), &["task", "move", &a_ask, "--to", "parent"]);
    assert!(ok, "{err}");
    assert_eq!(moved, a_ask);
    let t = task(&a_ask);
    assert_eq!((t.workspace, t.moved_from.as_deref()), (boss, Some("paste-a")));
    // The answer now reaches the new owner's pane.
    ftm(&bin, &socket, &["task", "answer", &a_ask, "Postgres"]);
    let want = format!("\x1b[200~[FTM task #{a_ask} answered] Q: Pick a database — A: Postgres\x1b[201~\r");
    wait_for("the answer to reach the new owner", Duration::from_secs(10), || {
        typed("paste-boss").contains(&want)
    });
    assert!(!typed("paste-a").contains("Postgres"));

    // `--all` moves what is still open, and prints nothing once nothing is left.
    let (ok, moved, err) = ftm_in(&bin, &socket, Some(a), &["task", "move", "--all", "--to", "parent"]);
    assert!(ok, "{err}");
    assert_eq!(moved, a_flag);
    let (ok, moved, err) = ftm_in(&bin, &socket, Some(a), &["task", "move", "--all", "--to", "parent"]);
    assert!(ok && moved.is_empty(), "{moved} {err}");
    fails(None, &["task", "move", &a_ask, "--to", &a.to_string()], "already answered");

    // Targets: an agent other than the source that exists; a parent when asked for one.
    fails(Some(b), &["task", "move", &b_ask, "--to", "parent"], "no parent workspace");
    fails(
        Some(b),
        &["task", "move", &b_ask, "--to", &term.to_string()],
        "not an agent workspace",
    );
    fails(Some(b), &["task", "move", &b_ask, "--to", &b.to_string()], "already belongs");
    fails(
        Some(b),
        &["task", "move", &b_ask, "--to", &WorkspaceId::new_v4().to_string()],
        "no workspace",
    );
    fails(Some(b), &["task", "move", &b_ask, "--to", "nope"], "workspace id or `parent`");
    fails(None, &["task", "move", "--all", "--to", "parent"], "no source workspace");
    fails(
        None,
        &["task", "move", &b_ask, "--all", "--to", "parent"],
        "cannot be used with",
    );
    fails(None, &["task", "move", "--to", "parent"], "required");
    assert_eq!(task(&b_ask).workspace, b, "a refused move changes nothing");

    // A closed agent's tasks stay, marked exited, under its last name.
    ftm(&bin, &socket, &["close", "--id", &b.to_string()]);
    let t = task(&b_ask);
    assert_eq!((t.state, t.workspace), (TaskState::Open, b));
    assert!(t.exited_at.is_some());
    let json: Vec<serde_json::Value> = serde_json::from_str(&ftm(&bin, &socket, &["tasks", "--json"])).unwrap();
    let item = json.iter().find(|t| t["id"].as_u64() == b_ask.parse().ok()).unwrap();
    assert_eq!(
        (
            &item["exited"],
            &item["agent_name"],
            &item["agent_spawn_name"],
            &item["moved_from"]
        ),
        (
            &serde_json::json!(true),
            &serde_json::json!("paste-b"),
            &serde_json::json!("paste-b"),
            &serde_json::Value::Null
        )
    );
    assert!(item["exited_at"].is_u64());
    let moved_item = json.iter().find(|t| t["id"].as_u64() == a_flag.parse().ok()).unwrap();
    assert_eq!(
        (&moved_item["exited"], &moved_item["moved_from"]),
        (&serde_json::json!(false), &serde_json::json!("paste-a"))
    );
    assert!(ftm(&bin, &socket, &["tasks"]).contains(&format!("#{b_ask} decision [paste-b, exited] Pick a database")));

    // It can't be answered, can be dismissed, and survives a restart still exited.
    fails(
        None,
        &["task", "answer", &b_ask, "x"],
        "paste-b has exited; an answer can't be delivered",
    );
    ftm(&bin, &socket, &["task", "dismiss", &b_flag]);
    assert_eq!(task(&b_flag).state, TaskState::Dismissed);
    daemon.restart();
    let t = task(&b_ask);
    assert!(t.exited_at.is_some() && t.state == TaskState::Open);

    // A task whose workspace is missing from the saved tree is kept and marked too.
    daemon.stop();
    let state_dir = daemon.state_home().join("ftm");
    let file = std::fs::read_dir(&state_dir)
        .unwrap()
        .map(|e| e.unwrap().path())
        .find(|p| p.extension().is_some_and(|e| e == "json"))
        .unwrap();
    let mut saved: serde_json::Value = serde_json::from_slice(&std::fs::read(&file).unwrap()).unwrap();
    let mut orphan = saved["tasks"][0].clone();
    orphan["id"] = 999.into();
    orphan["state"] = "open".into();
    orphan["workspace"] = WorkspaceId::new_v4().to_string().into();
    for k in ["exited_at", "owner_name", "owner_spawn_name", "closed_at", "answer"] {
        orphan.as_object_mut().unwrap().remove(k);
    }
    saved["tasks"].as_array_mut().unwrap().push(orphan);
    std::fs::write(&file, serde_json::to_vec(&saved).unwrap()).unwrap();
    daemon.restart();
    assert!(task("999").exited_at.is_some());
    fails(
        None,
        &["task", "move", "999", "--to", "parent"],
        "is gone, so it has no parent",
    );

    // From outside an agent, any open task moves, exited ones included, and it can be answered again.
    let (ok, moved, err) = ftm_in(&bin, &socket, Some(term), &["task", "move", &b_ask, "--to", &a.to_string()]);
    assert!(ok, "{err}");
    assert_eq!(moved, b_ask);
    let t = task(&b_ask);
    assert_eq!(
        (t.workspace, t.exited_at, t.moved_from.as_deref()),
        (a, None, Some("paste-b"))
    );
    ftm(&bin, &socket, &["task", "answer", &b_ask, "SQLite"]);
    let want = format!("[FTM task #{b_ask} answered] Q: Pick a database — A: SQLite");
    wait_for("the answer to reach the new owner", Duration::from_secs(10), || {
        typed("paste-a").contains(&want)
    });
}
