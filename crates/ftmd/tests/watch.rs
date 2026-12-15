//! `ftm watch`: one line per workspace change, pushed by ftmd; `status_since` and `open_tasks` in the tree.

mod common;

use common::{Conn, ftm_bin, start_daemon, temp_root};
use ftm_core::model::{Kind, Status, Workspace, WorkspaceId};
use ftm_core::protocol::{FEATURE_WATCH, Request, Response, SpawnRequest, WatchChange, WatchEvent, WatchRequest};
use ftm_core::task::TaskKind;
use ftm_core::time::Timestamp;
use std::io::{BufRead, BufReader};
use std::path::Path;
use std::process::{Command, Stdio};
use std::time::Duration;

fn spawn(conn: &mut Conn, kind: Kind, cwd: &Path, name: &str, parent: Option<WorkspaceId>) -> Workspace {
    let Response::Spawned { workspace } = conn.send(&Request::Spawn(SpawnRequest {
        kind,
        name: Some(name.into()),
        parent,
        cwd: cwd.to_path_buf(),
        worktree_branch: None,
        base: None,
        copy_changes: false,
        brief: None,
        command: None,
        claude_args: Vec::new(),
        color: None,
    })) else {
        panic!("expected spawned")
    };
    *workspace
}

fn watch(socket: &Path, request: WatchRequest) -> Conn {
    let mut conn = Conn::open(socket);
    assert!(matches!(conn.send(&Request::Watch(request)), Response::Ok));
    conn
}

fn set_status(conn: &mut Conn, id: WorkspaceId, status: Status) {
    conn.send(&Request::SetStatus {
        id,
        status,
        background_agents: 0,
    });
}

fn summary(e: &WatchEvent) -> (WorkspaceId, String) {
    let what = match &e.change {
        WatchChange::Created => "created".to_string(),
        WatchChange::Status { from, to, .. } => format!("{from:?}->{to:?}"),
        WatchChange::Closed => "closed".to_string(),
        WatchChange::IdleStale { .. } => "idle-stale".to_string(),
    };
    (e.id, what)
}

#[test]
fn watch_reports_creates_status_changes_and_closes() {
    let root = temp_root("watch-events");
    let daemon = start_daemon("watch-events", |_| {});
    let socket = daemon.socket.clone();
    let mut conn = Conn::open(&socket);
    let Response::Pong { features, .. } = conn.send(&Request::Ping) else {
        panic!()
    };
    assert!(features.iter().any(|f| f == FEATURE_WATCH));

    let mut all = watch(&socket, WatchRequest::default());
    let mut top = watch(
        &socket,
        WatchRequest {
            top_level: true,
            ..WatchRequest::default()
        },
    );
    let mut cli = Command::new(ftm_bin())
        .args(["watch", "--json", "--top-level"])
        .env("FTM_SOCKET", &socket)
        .env_remove("FTM_WORKSPACE_ID")
        .stdout(Stdio::piped())
        .spawn()
        .unwrap();
    let cli_out = BufReader::new(cli.stdout.take().unwrap());
    let (tx, cli_lines) = std::sync::mpsc::channel();
    std::thread::spawn(move || {
        for line in cli_out.lines().map_while(Result::ok) {
            let _ = tx.send(line);
        }
    });
    // There is no telling when the CLI's watch is open but by a change reaching it.
    let mut warmups = Vec::new();
    loop {
        assert!(warmups.len() < 10, "ftm watch printed nothing");
        warmups.push(spawn(&mut conn, Kind::Terminal, &root, "warmup", None).id);
        if let Ok(line) = cli_lines.recv_timeout(Duration::from_secs(2)) {
            let first: serde_json::Value = serde_json::from_str(&line).unwrap();
            assert_eq!(
                (first["event"].as_str(), first["name"].as_str()),
                (Some("created"), Some("warmup"))
            );
            break;
        }
    }
    for conn in [&mut all, &mut top] {
        for id in &warmups {
            assert_eq!(summary(&conn.line()), (*id, "created".into()));
        }
    }

    let parent = spawn(&mut conn, Kind::Terminal, &root, "parent", None);
    let child = spawn(&mut conn, Kind::Terminal, &root, "child", Some(parent.id));
    set_status(&mut conn, parent.id, Status::Working);
    set_status(&mut conn, parent.id, Status::Working);
    conn.send(&Request::Rename {
        id: child.id,
        name: "renamed".into(),
    });
    set_status(&mut conn, child.id, Status::Idle);
    conn.send(&Request::Close {
        id: child.id,
        remove_worktree: false,
    });

    let expected = [
        (parent.id, "created"),
        (child.id, "created"),
        (parent.id, "Starting->Working"),
        (child.id, "Starting->Idle"),
        (child.id, "closed"),
    ];
    let got: Vec<WatchEvent> = (0..expected.len()).map(|_| all.line()).collect();
    assert_eq!(
        got.iter().map(summary).collect::<Vec<_>>(),
        expected.map(|(id, what)| (id, what.to_string()))
    );
    let idle = &got[3];
    assert_eq!(
        (idle.name.as_str(), idle.parent, idle.kind),
        ("renamed", Some(parent.id), Kind::Terminal)
    );
    assert_eq!(got[4].name, "renamed");

    assert_eq!(summary(&top.line()), (parent.id, "created".into()));
    assert_eq!(summary(&top.line()), (parent.id, "Starting->Working".into()));
    let recv = || cli_lines.recv_timeout(Duration::from_secs(10)).unwrap();
    let line = recv() + &recv();
    assert!(
        line.contains(r#""event":"created""#) && line.contains(r#""event":"status""#),
        "{line}"
    );
    assert!(line.contains(r#""from":"starting","to":"working","unseen":false"#), "{line}");

    // Nothing else is queued for the top-level watchers: the next line is the next top-level change.
    conn.send(&Request::Close {
        id: warmups[0],
        remove_worktree: false,
    });
    assert_eq!(summary(&top.line()), (warmups[0], "closed".into()));
    let _ = cli.kill();
    let _ = cli.wait();
}

#[test]
fn ls_has_status_since_and_open_tasks() {
    let root = temp_root("watch-ls");
    let mut daemon = start_daemon("watch-ls", |_| {});
    let mut conn = Conn::open(&daemon.socket);
    let before = Timestamp::now();
    let ws = spawn(&mut conn, Kind::Terminal, &root, "t", None);
    let listed = &conn.list()[0];
    assert_eq!(listed.open_tasks, Some(0));
    let spawned_at = listed.status_since.unwrap();
    assert!(spawned_at >= before && spawned_at <= Timestamp::now());

    for title in ["one", "two"] {
        conn.send(&Request::PostTask {
            workspace: ws.id,
            kind: TaskKind::Flag,
            title: title.into(),
            body: None,
            options: Vec::new(),
        });
    }
    let Response::Task { task } = conn.send(&Request::PostTask {
        workspace: ws.id,
        kind: TaskKind::Decision,
        title: "three".into(),
        body: None,
        options: Vec::new(),
    }) else {
        panic!()
    };
    conn.send(&Request::ResolveTask {
        id: task.id,
        workspace: None,
    });
    assert_eq!(conn.list()[0].open_tasks, Some(2));

    // The same status again is no transition.
    std::thread::sleep(Duration::from_millis(1100));
    set_status(&mut conn, ws.id, Status::Starting);
    assert_eq!(conn.list()[0].status_since, Some(spawned_at));
    set_status(&mut conn, ws.id, Status::Working);
    let working_since = conn.list()[0].status_since.unwrap();
    assert!(working_since > spawned_at);

    let out = Command::new(ftm_bin())
        .args(["ls", "--json"])
        .env("FTM_SOCKET", &daemon.socket)
        .env_remove("FTM_WORKSPACE_ID")
        .output()
        .unwrap();
    let json: serde_json::Value = serde_json::from_slice(&out.stdout).unwrap();
    assert_eq!(json[0]["open_tasks"], 2);
    assert_eq!(json[0]["status_since"], working_since.to_string());

    drop(conn);
    daemon.restart();
    let mut conn = Conn::open(&daemon.socket);
    let restored = &conn.list()[0];
    assert_eq!((restored.status_since, restored.open_tasks), (Some(working_since), Some(2)));
}

#[test]
fn idle_stale_waits_for_open_tasks_and_fires_once() {
    let root = temp_root("watch-stale");
    let daemon = start_daemon("watch-stale", |c| {
        c.env("FTM_AGENT_CMD", "/bin/sh -c 'trap \"\" HUP; exec sleep 600'");
    });
    let socket = daemon.socket.clone();
    let mut conn = Conn::open(&socket);
    let agent = spawn(&mut conn, Kind::Agent, &root, "agent", None);
    let Response::Task { task } = conn.send(&Request::PostTask {
        workspace: agent.id,
        kind: TaskKind::Decision,
        title: "q".into(),
        body: None,
        options: Vec::new(),
    }) else {
        panic!()
    };

    let mut stale = watch(
        &socket,
        WatchRequest {
            idle_after_secs: Some(1),
            ..WatchRequest::default()
        },
    );
    set_status(&mut conn, agent.id, Status::Idle);
    assert_eq!(summary(&stale.line()), (agent.id, "Starting->Idle".into()));
    // Idle past the threshold, but an open task means it is waiting on the user, not stale.
    stale.set_read_timeout(Duration::from_millis(2500));
    assert!(stale.try_line::<WatchEvent>().is_none());

    stale.set_read_timeout(Duration::from_secs(10));
    conn.send(&Request::ResolveTask {
        id: task.id,
        workspace: None,
    });
    let event = stale.line::<WatchEvent>();
    assert_eq!(summary(&event), (agent.id, "idle-stale".into()));
    let since = conn.list()[0].status_since.unwrap();
    assert_eq!(event.change, WatchChange::IdleStale { since });

    // A watcher started later reports an agent that is already stale right away.
    let mut late = watch(
        &socket,
        WatchRequest {
            idle_after_secs: Some(1),
            ..WatchRequest::default()
        },
    );
    assert_eq!(summary(&late.line()), (agent.id, "idle-stale".into()));

    stale.set_read_timeout(Duration::from_millis(2500));
    assert!(
        stale.try_line::<WatchEvent>().is_none(),
        "idle-stale is sent once per idle period"
    );
}
