//! The PR manager end to end: ftmd polls a fake `gh` (`FTM_GH`) and types changes into fake agents' panes.

mod common;

use common::{ftm_bin, start_daemon, temp_root, wait_for, write_executable};
use ftm_core::model::WorkspaceId;
use ftm_core::pr::{Checks, Pr, PrState, Review};
use std::path::Path;
use std::process::{Command, Stdio};
use std::time::Duration;

/// Turns on bracketed paste like Claude Code, then records everything typed into its pane.
const AGENT: &str = r#"#!/bin/sh
out="$FAKE_OUT/$FTM_NAME"
printf '\033[?2004h'
trap '' HUP
stty raw -echo
touch "$out.ready"
exec cat > "$out.typed"
"#;

/// `gh pr view <url> --json ...`: prints `$FAKE_GH/<number>.json`, or fails like gh does for an unknown PR.
const GH: &str = r#"#!/bin/sh
[ "$1 $2" = "pr view" ] || { echo "unexpected: $*" >&2; exit 2; }
n="${3##*/}"
echo "$3" >> "$FAKE_GH/calls"
if [ -f "$FAKE_GH/$n.json" ]; then cat "$FAKE_GH/$n.json"; exit 0; fi
echo "GraphQL: Could not resolve to a PullRequest with the number of $n. (repository.pullRequest)" >&2
exit 1
"#;

struct Env<'a> {
    bin: &'a Path,
    socket: &'a Path,
    config: &'a Path,
}

impl Env<'_> {
    fn cmd(&self, args: &[&str], workspace: Option<WorkspaceId>) -> Command {
        let mut cmd = Command::new(self.bin);
        cmd.args(args)
            .env("FTM_SOCKET", self.socket)
            .env("XDG_CONFIG_HOME", self.config)
            .env_remove("FTM_WORKSPACE_ID");
        if let Some(w) = workspace {
            cmd.env("FTM_WORKSPACE_ID", w.to_string());
        }
        cmd
    }

    fn ok(&self, args: &[&str], workspace: Option<WorkspaceId>) -> String {
        let out = self.cmd(args, workspace).output().unwrap();
        assert!(out.status.success(), "ftm {args:?}: {}", String::from_utf8_lossy(&out.stderr));
        String::from_utf8_lossy(&out.stdout).trim().to_string()
    }

    fn err(&self, args: &[&str], workspace: Option<WorkspaceId>) -> String {
        let out = self.cmd(args, workspace).output().unwrap();
        assert!(!out.status.success(), "ftm {args:?} should fail");
        String::from_utf8_lossy(&out.stderr).into_owned()
    }

    fn prs(&self) -> Vec<Pr> {
        serde_json::from_str(&self.ok(&["pr", "ls", "--json", "--all"], None))
            .map(|items: Vec<serde_json::Value>| {
                items
                    .into_iter()
                    .map(|v| Pr {
                        repo: v["repo"].as_str().unwrap().into(),
                        number: v["number"].as_u64().unwrap(),
                        url: v["url"].as_str().unwrap().into(),
                        title: v["title"].as_str().unwrap().into(),
                        workspace: v["workspace"].as_str().map_or(WorkspaceId::nil(), |w| w.parse().unwrap()),
                        owner_name: v["owner_name"].as_str().unwrap().into(),
                        unclaimed: v["workspace"].is_null(),
                        state: serde_json::from_value(v["state"].clone()).unwrap(),
                        checks: serde_json::from_value(v["checks"].clone()).unwrap(),
                        review: serde_json::from_value(v["review"].clone()).unwrap(),
                        tracked_at: v["tracked_at"].as_u64().unwrap(),
                        polled_at: v["polled_at"].as_u64(),
                        merged_at: v["merged_at"].as_str().map(Into::into),
                        error: v["error"].as_str().map(Into::into),
                        pending: serde_json::from_value(v["pending"].clone()).unwrap(),
                    })
                    .collect()
            })
            .unwrap()
    }

    fn pr(&self, number: u64) -> Pr {
        self.prs().into_iter().find(|p| p.number == number).unwrap()
    }

    fn wait_pr(&self, what: &str, number: u64, ok: impl Fn(&Pr) -> bool) {
        self.ok(&["pr", "refresh"], None);
        wait_for(what, Duration::from_secs(15), || ok(&self.pr(number)));
    }
}

fn gh_state(dir: &Path, number: u64, state: &str, checks: &str, review: &str) {
    let rollup = match checks {
        "pending" => r#"[{"__typename":"CheckRun","status":"IN_PROGRESS","conclusion":""}]"#,
        "pass" => r#"[{"__typename":"CheckRun","status":"COMPLETED","conclusion":"SUCCESS"}]"#,
        "fail" => r#"[{"__typename":"CheckRun","status":"COMPLETED","conclusion":"FAILURE"}]"#,
        _ => "[]",
    };
    let merged_at = if state == "MERGED" {
        r#""2026-12-02T12:00:00Z""#
    } else {
        "null"
    };
    let json = format!(
        r#"{{"title":"PR number {number}","state":"{state}","isDraft":false,"mergedAt":{merged_at},"reviewDecision":"{review}","statusCheckRollup":{rollup}}}"#
    );
    std::fs::write(dir.join(format!("{number}.json")), json).unwrap();
}

fn hook_input(command: &str, stdout: &str) -> String {
    serde_json::json!({
        "hook_event_name": "PostToolUse",
        "tool_name": "Bash",
        "tool_input": { "command": command },
        "tool_response": { "stdout": stdout, "stderr": "", "interrupted": false },
    })
    .to_string()
}

#[test]
fn prs_are_polled_and_their_owner_is_told() {
    let bin = ftm_bin();
    let root = temp_root("prs");
    let (out, gh_dir, config) = (root.join("out"), root.join("gh"), root.join("config"));
    for d in [&out, &gh_dir, &config] {
        std::fs::create_dir_all(d).unwrap();
    }
    let agent = root.join("fake-claude");
    write_executable(&agent, AGENT.as_bytes());
    let gh = root.join("gh-fake");
    write_executable(&gh, GH.as_bytes());
    let mut daemon = start_daemon("prs", |c| {
        c.env("FTM_AGENT_CMD", &agent)
            .env("FAKE_OUT", &out)
            .env("FTM_GH", &gh)
            .env("FAKE_GH", &gh_dir);
    });
    let socket = daemon.socket.clone();
    let env = Env {
        bin: &bin,
        socket: &socket,
        config: &config,
    };
    let spawn = |name: &str, parent: Option<WorkspaceId>| -> WorkspaceId {
        let mut args = vec!["spawn", "agent", "--name", name, "--path", root.to_str().unwrap()];
        let parent = parent.map(|p| p.to_string());
        if let Some(p) = &parent {
            args.extend(["--parent", p]);
        }
        let id = env.ok(&args, None);
        wait_for(&format!("{name} to start"), Duration::from_secs(20), || {
            out.join(format!("{name}.ready")).exists()
        });
        id.parse().unwrap()
    };
    let lead = spawn("lead", None);
    let worker = spawn("worker", Some(lead));
    let typed = |name: &str| {
        String::from_utf8_lossy(&std::fs::read(out.join(format!("{name}.typed"))).unwrap_or_default()).into_owned()
    };
    let url = |n: u64| format!("https://github.com/acme/widgets/pull/{n}");

    // The hook tracks what `gh pr create` printed, for the agent it ran in; other gh commands track nothing.
    gh_state(&gh_dir, 1, "OPEN", "pending", "REVIEW_REQUIRED");
    let run_hook = |input: String| {
        let mut child = env
            .cmd(&["hook", "post-bash"], Some(worker))
            .stdin(Stdio::piped())
            .spawn()
            .unwrap();
        std::io::Write::write_all(&mut child.stdin.take().unwrap(), input.as_bytes()).unwrap();
        assert!(child.wait().unwrap().success());
    };
    run_hook(hook_input("gh pr view 9", &url(9)));
    run_hook(hook_input(
        "git push -u origin HEAD && gh pr create --fill",
        &format!("\nCreating pull request for feat into main in acme/widgets\n\n{}\n", url(1)),
    ));
    let prs = env.prs();
    assert_eq!(prs.len(), 1, "{prs:?}");
    assert_eq!(
        (prs[0].repo.as_str(), prs[0].number, prs[0].workspace),
        ("acme/widgets", 1, worker)
    );
    assert_eq!(prs[0].owner_name, "worker");

    // The first poll is the baseline: it fills in the PR and tells nobody.
    wait_for("the first poll", Duration::from_secs(15), || env.pr(1).polled_at.is_some());
    let pr = env.pr(1);
    assert_eq!(pr.title, "PR number 1");
    assert_eq!(
        (pr.state, pr.checks, pr.review),
        (PrState::Open, Checks::Pending, Review::ReviewRequired)
    );

    // Pass, then approved: shown, but nothing typed by default.
    gh_state(&gh_dir, 1, "OPEN", "pass", "REVIEW_REQUIRED");
    env.wait_pr("checks to pass", 1, |p| p.checks == Checks::Pass);
    gh_state(&gh_dir, 1, "OPEN", "pass", "APPROVED");
    env.wait_pr("the approval", 1, |p| p.review == Review::Approved);
    let ls = env.ok(&["pr", "ls"], None);
    assert!(
        ls.contains("acme/widgets#1 open checks:pass review:approved [worker] PR number 1"),
        "{ls}"
    );

    // Merged: the owner is told, as one paste then Enter.
    gh_state(&gh_dir, 1, "MERGED", "pass", "APPROVED");
    env.wait_pr("the merge", 1, |p| p.state == PrState::Merged);
    let merged = format!("\x1b[200~[FTM PR merged] acme/widgets#1 PR number 1 — {}\x1b[201~\r", url(1));
    wait_for("the merge notification", Duration::from_secs(15), || {
        typed("worker") == merged
    });
    assert_eq!(env.pr(1).merged_at.as_deref(), Some("2026-12-02T12:00:00Z"));
    assert!(env.ok(&["pr", "ls"], None).is_empty(), "merged PRs only show with --all");
    assert!(typed("lead").is_empty());

    // Tracked by hand; failing checks are typed in at once.
    gh_state(&gh_dir, 2, "OPEN", "pending", "REVIEW_REQUIRED");
    let tracked = env.ok(&["pr", "track", "acme/widgets#2"], Some(worker));
    assert_eq!(tracked, "tracking acme/widgets#2 for worker");
    wait_for("the first poll of #2", Duration::from_secs(15), || {
        env.pr(2).polled_at.is_some()
    });
    gh_state(&gh_dir, 2, "OPEN", "fail", "REVIEW_REQUIRED");
    env.wait_pr("checks to fail", 2, |p| p.checks == Checks::Fail);
    let failed = format!(
        "\x1b[200~[FTM PR checks failed] acme/widgets#2 PR number 2 — {}\x1b[201~\r",
        url(2)
    );
    wait_for("the failure notification", Duration::from_secs(15), || {
        typed("worker") == format!("{merged}{failed}")
    });

    // While the agent is on a prompt, notifications wait for it.
    env.ok(&["status", "needs-input", "--id", &worker.to_string()], None);
    gh_state(&gh_dir, 2, "OPEN", "fail", "CHANGES_REQUESTED");
    env.wait_pr("changes requested", 2, |p| p.review == Review::ChangesRequested);
    std::thread::sleep(Duration::from_secs(1));
    assert_eq!(env.pr(2).pending.len(), 1);
    assert_eq!(typed("worker"), format!("{merged}{failed}"));
    env.ok(&["status", "working", "--id", &worker.to_string()], None);
    let changes = format!(
        "\x1b[200~[FTM PR changes requested] acme/widgets#2 PR number 2 — {}\x1b[201~\r",
        url(2)
    );
    wait_for("the held notification", Duration::from_secs(15), || {
        typed("worker") == format!("{merged}{failed}{changes}")
    });

    // While the user is typing in the pane, notifications wait until they stop.
    gh_state(&gh_dir, 2, "OPEN", "pass", "CHANGES_REQUESTED");
    env.wait_pr("checks to pass on #2", 2, |p| p.checks == Checks::Pass);
    env.ok(&["send", &worker.to_string(), "draft"], None);
    gh_state(&gh_dir, 2, "OPEN", "fail", "CHANGES_REQUESTED");
    env.wait_pr("checks to fail again", 2, |p| p.checks == Checks::Fail);
    std::thread::sleep(Duration::from_secs(1));
    assert_eq!(env.pr(2).pending.len(), 1);
    assert_eq!(typed("worker"), format!("{merged}{failed}{changes}draft"));
    wait_for("the notification held for typing", Duration::from_secs(20), || {
        typed("worker") == format!("{merged}{failed}{changes}draft{failed}")
    });

    // gh's error is kept and shown; the PR stays tracked.
    env.ok(&["pr", "track", &url(3)], Some(worker));
    wait_for("the failed poll", Duration::from_secs(15), || env.pr(3).error.is_some());
    assert!(env.pr(3).error.unwrap().contains("Could not resolve"));
    assert!(env.ok(&["pr", "ls"], None).contains("    ! GraphQL: Could not resolve"));

    // Another agent cannot untrack the worker's PR; the user (no workspace) can.
    let other = spawn("other", None);
    let refused = env.err(&["pr", "untrack", "acme/widgets#3"], Some(other));
    assert!(refused.contains("belongs to worker"), "{refused}");
    env.ok(&["pr", "untrack", &url(3)], None);
    assert!(env.prs().iter().all(|p| p.number != 3));
    assert!(env.err(&["pr", "track", "widgets#4"], Some(worker)).contains("is not a PR"));

    // PRs survive a restart.
    daemon.restart();
    let kept: Vec<u64> = env.prs().iter().map(|p| p.number).collect();
    assert_eq!(kept, [1, 2]);

    // When the owner closes, its leader takes its PRs and is told instead.
    env.ok(&["close", "--id", &worker.to_string()], None);
    let pr = env.pr(2);
    assert_eq!((pr.workspace, pr.owner_name.as_str()), (lead, "lead"));
    gh_state(&gh_dir, 2, "MERGED", "pass", "APPROVED");
    env.wait_pr("#2 to merge", 2, |p| p.state == PrState::Merged);
    let lead_told = format!("\x1b[200~[FTM PR merged] acme/widgets#2 PR number 2 — {}\x1b[201~\r", url(2));
    wait_for("the leader to be told", Duration::from_secs(15), || {
        typed("lead") == lead_told
    });

    // With no workspace left to take it, a PR is unclaimed and its notifications go nowhere.
    gh_state(&gh_dir, 5, "OPEN", "pending", "");
    env.ok(&["pr", "track", "acme/widgets#5"], Some(other));
    wait_for("the first poll of #5", Duration::from_secs(15), || {
        env.pr(5).polled_at.is_some()
    });
    env.ok(&["close", "--id", &other.to_string()], None);
    assert!(env.pr(5).unclaimed);
    assert!(env.ok(&["pr", "ls"], None).contains("[other, unclaimed]"));
    gh_state(&gh_dir, 5, "CLOSED", "pending", "");
    env.wait_pr("#5 to close", 5, |p| p.state == PrState::Closed && p.pending.is_empty());
    assert_eq!(typed("lead"), lead_told);

    // `--take` hands it to a workspace again.
    env.ok(&["pr", "track", "acme/widgets#5", "--take"], Some(lead));
    let pr = env.pr(5);
    assert!(!pr.unclaimed && pr.workspace == lead);

    // Finished PRs are not polled again.
    let calls = std::fs::read_to_string(gh_dir.join("calls")).unwrap().lines().count();
    env.ok(&["pr", "refresh"], None);
    std::thread::sleep(Duration::from_secs(1));
    assert_eq!(std::fs::read_to_string(gh_dir.join("calls")).unwrap().lines().count(), calls);

    // Clearing drops merged and closed PRs; an agent only clears its own, open ones stay.
    gh_state(&gh_dir, 6, "OPEN", "pending", "");
    env.ok(&["pr", "track", "acme/widgets#6"], Some(lead));
    let bystander = spawn("bystander", None);
    assert!(env.ok(&["pr", "clear"], Some(bystander)).contains("no merged or closed PRs"));
    assert!(env.ok(&["pr", "clear"], None).contains("cleared 3 merged or closed PRs"));
    let left: Vec<u64> = env.prs().iter().map(|p| p.number).collect();
    assert_eq!(left, [6]);
}

#[test]
fn prs_are_off_when_the_setting_is() {
    let bin = ftm_bin();
    let root = temp_root("prs-off");
    let (gh_dir, config) = (root.join("gh"), root.join("config"));
    std::fs::create_dir_all(&gh_dir).unwrap();
    let gh = root.join("gh-fake");
    write_executable(&gh, GH.as_bytes());
    let daemon = start_daemon("prs-off", |c| {
        c.env("FTM_GH", &gh).env("FAKE_GH", &gh_dir);
    });
    // The daemon reads the config under its own XDG_CONFIG_HOME.
    let ftm_config = daemon.state_home().join("config/ftm");
    std::fs::create_dir_all(&ftm_config).unwrap();
    std::fs::write(ftm_config.join("config.toml"), "[prs]\nenabled = false\n").unwrap();
    let socket = daemon.socket.clone();
    let env = Env {
        bin: &bin,
        socket: &socket,
        config: &config,
    };
    let term = env.ok(&["spawn", "terminal", "--path", root.to_str().unwrap()], None);
    gh_state(&gh_dir, 1, "OPEN", "pass", "");
    env.ok(&["pr", "track", "acme/widgets#1", "--id", &term], None);
    env.ok(&["pr", "refresh"], None);
    std::thread::sleep(Duration::from_secs(2));
    assert!(env.pr(1).polled_at.is_none());
    assert!(!gh_dir.join("calls").exists());
}
