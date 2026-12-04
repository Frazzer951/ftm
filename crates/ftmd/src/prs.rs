//! The PR manager: polls each tracked PR with the installed `gh`, and types what changed into the owning agent's pane.

use crate::state::{Shared, State, Unreachable, lock, prompt_target, type_prompt, unix_now};
use eyre::{Result, bail, eyre};
use ftm_core::config::{PrSettings, Settings};
use ftm_core::model::{Kind, WorkspaceId};
use ftm_core::pr::{VIEW_FIELDS, notify_message, parse_view};
use ftm_core::protocol::Response;
use ftm_core::{ENV_GH, paths};
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::{Arc, Condvar, Mutex, PoisonError, Weak};
use std::time::{Duration, Instant};

/// How often the poller looks for PRs that are due and notifications that are waiting.
const TICK: Duration = Duration::from_secs(5);
/// A failing PR is retried after its interval doubled per failure in a row, up to this.
const MAX_BACKOFF: Duration = Duration::from_secs(15 * 60);
const GH_TIMEOUT: Duration = Duration::from_secs(30);

/// Wakes the poller early: a PR was tracked, or someone asked to poll now.
#[derive(Default)]
pub struct Wake {
    /// `Some(true)` polls every open PR, `Some(false)` only the due ones.
    pending: Mutex<Option<bool>>,
    cv: Condvar,
}

impl Wake {
    pub fn poke(&self) {
        let mut p = self.pending.lock().unwrap_or_else(PoisonError::into_inner);
        p.get_or_insert(false);
        self.cv.notify_one();
    }

    pub fn refresh(&self) {
        *self.pending.lock().unwrap_or_else(PoisonError::into_inner) = Some(true);
        self.cv.notify_one();
    }

    /// Waits up to `timeout`; true when every open PR should be polled.
    fn wait(&self, timeout: Duration) -> bool {
        let p = self.pending.lock().unwrap_or_else(PoisonError::into_inner);
        let (mut p, _) = self
            .cv
            .wait_timeout_while(p, timeout, |p| p.is_none())
            .unwrap_or_else(PoisonError::into_inner);
        p.take().unwrap_or(false)
    }
}

pub fn start(shared: &Shared) {
    let wake = lock(shared).pr_wake.clone();
    let state = Arc::downgrade(shared);
    std::thread::Builder::new()
        .name("prs".into())
        .spawn(move || run(&state, &wake))
        .expect("starting the PR poller");
}

struct Due {
    next: Instant,
    failures: u32,
}

fn run(state: &Weak<Mutex<State>>, wake: &Wake) {
    let mut schedule: HashMap<String, Due> = HashMap::new();
    let mut all = false;
    loop {
        let Some(shared) = state.upgrade() else { return };
        let settings = Settings::load(&paths::settings_path()).unwrap_or_default().prs;
        if settings.enabled() {
            poll_due(&shared, &settings, &mut schedule, all);
            deliver(&shared);
        }
        drop(shared);
        all = wake.wait(TICK);
    }
}

fn poll_due(shared: &Shared, settings: &PrSettings, schedule: &mut HashMap<String, Due>, all: bool) {
    let now = Instant::now();
    let due: Vec<(String, String)> = {
        let state = lock(shared);
        schedule.retain(|k, _| state.prs.iter().any(|p| p.key() == *k && !p.state.finished()));
        state
            .prs
            .iter()
            .filter(|p| !p.state.finished())
            .filter(|p| all || schedule.get(&p.key()).is_none_or(|d| d.next <= now))
            .map(|p| (p.key(), p.url.clone()))
            .collect()
    };
    if due.is_empty() {
        return;
    }
    let gh = gh_path(settings);
    let interval = Duration::from_secs(settings.poll_secs());
    for (key, url) in due {
        let result = match &gh {
            Some(gh) => view(gh, &url),
            None => Err("gh is not installed (or set [prs] gh in config.toml)".to_string()),
        };
        let entry = schedule.entry(key.clone()).or_insert(Due { next: now, failures: 0 });
        match &result {
            Ok(_) => {
                entry.failures = 0;
                entry.next = Instant::now() + interval;
            },
            Err(_) => {
                entry.failures += 1;
                let backoff = interval.saturating_mul(1 << entry.failures.min(10)).min(MAX_BACKOFF);
                entry.next = Instant::now() + backoff;
            },
        }
        let mut state = lock(shared);
        let Some(pr) = state.prs.iter_mut().find(|p| p.key() == key) else {
            continue;
        };
        match result {
            Ok(poll) => {
                let before = pr.clone();
                let events = pr.apply(&poll);
                pr.polled_at = Some(unix_now());
                for event in events {
                    tracing::info!("PR {key}: {event:?}");
                    if settings.notifies(event) && !pr.pending.contains(&event) {
                        pr.pending.push(event);
                    }
                }
                let changed = PrView::of(&before) != PrView::of(pr);
                if changed {
                    state.emit_prs();
                }
            },
            Err(e) => {
                tracing::warn!("polling PR {key}: {e}");
                if pr.error.as_deref() != Some(e.as_str()) {
                    pr.error = Some(e);
                    state.emit_prs();
                }
            },
        }
    }
}

/// What subscribers see change; `polled_at` alone moving is not worth an event and a save.
#[derive(PartialEq)]
struct PrView<'a> {
    title: &'a str,
    rest: String,
}

impl<'a> PrView<'a> {
    fn of(pr: &'a ftm_core::pr::Pr) -> Self {
        PrView {
            title: &pr.title,
            rest: format!(
                "{:?}{:?}{:?}{:?}{:?}{:?}",
                pr.state, pr.checks, pr.review, pr.merged_at, pr.error, pr.pending
            ),
        }
    }
}

/// Types each PR's waiting notifications into its owner's pane, or the nearest agent above it that can take them. An
/// owner on a prompt keeps them waiting for the next tick; with no agent left to tell, they are dropped (the app
/// raises its own desktop notification for a merge).
fn deliver(shared: &Shared) {
    let jobs: Vec<(String, ftm_core::model::PaneId, bool, String)> = {
        let mut state = lock(shared);
        let mut jobs = Vec::new();
        let mut changed = false;
        for i in 0..state.prs.len() {
            if state.prs[i].pending.is_empty() {
                continue;
            }
            match target(&state, state.prs[i].workspace, state.prs[i].unclaimed) {
                Target::Wait => {},
                Target::Nobody => {
                    let pr = &mut state.prs[i];
                    tracing::info!("PR {}: no agent left to tell of {:?}", pr.key(), pr.pending);
                    pr.pending.clear();
                    changed = true;
                },
                Target::Pane(pane, paste) => {
                    let pr = &mut state.prs[i];
                    let message = notify_message(pr, &pr.pending);
                    pr.pending.clear();
                    changed = true;
                    jobs.push((pr.key(), pane, paste, message));
                },
            }
        }
        if changed {
            state.emit_prs();
        }
        jobs
    };
    for (key, pane, paste, message) in jobs {
        match type_prompt(shared, pane, paste, &message) {
            Ok(()) => tracing::info!("PR {key}: told pane {pane}: {message}"),
            Err(e) => tracing::warn!("PR {key}: telling pane {pane}: {e:#}"),
        }
    }
}

enum Target {
    Pane(ftm_core::model::PaneId, bool),
    Wait,
    Nobody,
}

fn target(state: &State, owner: WorkspaceId, unclaimed: bool) -> Target {
    if unclaimed {
        return Target::Nobody;
    }
    let mut at = Some(owner);
    let mut seen = Vec::new();
    while let Some(id) = at {
        if seen.contains(&id) {
            break;
        }
        seen.push(id);
        match prompt_target(state, id) {
            Ok((pane, paste)) => return Target::Pane(pane, paste),
            Err(Unreachable::Busy(_)) => return Target::Wait,
            Err(Unreachable::Gone(_)) => at = state.workspace(id).and_then(|w| w.parent),
        }
    }
    Target::Nobody
}

/// `$FTM_GH`, then `[prs] gh`, then `gh` on PATH or where Homebrew and distros put it: an ftmd the app started can
/// have a bare PATH.
fn gh_path(settings: &PrSettings) -> Option<PathBuf> {
    if let Some(gh) = std::env::var_os(ENV_GH).filter(|v| !v.is_empty()) {
        return Some(gh.into());
    }
    if let Some(gh) = settings.gh.as_deref().filter(|g| !g.is_empty()) {
        return Some(gh.into());
    }
    let path = std::env::var_os("PATH").unwrap_or_default();
    std::env::split_paths(&path)
        .chain(
            [
                "/opt/homebrew/bin",
                "/usr/local/bin",
                "/usr/bin",
                "/home/linuxbrew/.linuxbrew/bin",
            ]
            .map(PathBuf::from),
        )
        .map(|dir| dir.join("gh"))
        .find(|p| p.is_file())
}

/// One `gh pr view`, killed after `GH_TIMEOUT`. The error is gh's last line of stderr.
fn view(gh: &Path, url: &str) -> Result<ftm_core::pr::Poll, String> {
    let child = Command::new(gh)
        .args(["pr", "view", url, "--json", VIEW_FIELDS])
        .env("GH_PROMPT_DISABLED", "1")
        .env("NO_COLOR", "1")
        .env("GH_NO_UPDATE_NOTIFIER", "1")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|e| format!("running {}: {e}", gh.display()))?;
    let pid = child.id();
    let (tx, rx) = std::sync::mpsc::channel();
    std::thread::spawn(move || {
        let _ = tx.send(child.wait_with_output());
    });
    let output = match rx.recv_timeout(GH_TIMEOUT) {
        Ok(output) => output.map_err(|e| format!("running gh: {e}"))?,
        Err(_) => {
            // SAFETY: plain kill(2) on the child's pid, which wait_with_output has not reaped yet.
            unsafe { libc::kill(pid as libc::pid_t, libc::SIGKILL) };
            return Err(format!("gh took over {}s", GH_TIMEOUT.as_secs()));
        },
    };
    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr);
        let line = stderr.lines().map(str::trim).rfind(|l| !l.is_empty()).unwrap_or("");
        let line: String = line.chars().take(200).collect();
        return Err(if line.is_empty() {
            format!("gh failed ({})", output.status)
        } else {
            line
        });
    }
    parse_view(&String::from_utf8_lossy(&output.stdout))
}

pub fn track(shared: &Shared, workspace: WorkspaceId, repo: &str, number: u64, url: &str, take: bool) -> Result<Response> {
    let Some((owner, name)) = repo.split_once('/') else {
        bail!("{repo:?} is not owner/name");
    };
    if owner.is_empty() || name.is_empty() || name.contains('/') || number == 0 {
        bail!("{repo}#{number} is not a PR");
    }
    if !url.starts_with("https://") {
        bail!("{url:?} is not a PR URL");
    }
    let mut state = lock(shared);
    let owner_name = state
        .workspace(workspace)
        .ok_or_else(|| eyre!("no workspace {workspace}"))?
        .display_name()
        .to_string();
    let pr = match state.prs.iter_mut().find(|p| p.is(repo, number)) {
        Some(pr) => {
            if take && (pr.workspace != workspace || pr.unclaimed) {
                pr.workspace = workspace;
                pr.owner_name = owner_name;
                pr.unclaimed = false;
            } else {
                return Ok(Response::Pr {
                    pr: Box::new(pr.clone()),
                });
            }
            pr.clone()
        },
        None => {
            let pr = ftm_core::pr::Pr {
                repo: repo.to_string(),
                number,
                url: url.to_string(),
                title: String::new(),
                workspace,
                owner_name,
                unclaimed: false,
                state: Default::default(),
                checks: Default::default(),
                review: Default::default(),
                tracked_at: unix_now(),
                polled_at: None,
                merged_at: None,
                error: None,
                pending: Vec::new(),
            };
            tracing::info!("tracking PR {} for {workspace}", pr.key());
            state.prs.push(pr.clone());
            state.pr_wake.poke();
            pr
        },
    };
    state.emit_prs();
    Ok(Response::Pr { pr: Box::new(pr) })
}

pub fn untrack(shared: &Shared, repo: &str, number: u64, workspace: Option<WorkspaceId>) -> Result<Response> {
    let mut state = lock(shared);
    let i = state
        .prs
        .iter()
        .position(|p| p.is(repo, number))
        .ok_or_else(|| eyre!("{repo}#{number} is not tracked"))?;
    let caller_is_agent = workspace
        .and_then(|w| state.workspace(w))
        .is_some_and(|w| w.kind == Kind::Agent);
    let pr = &state.prs[i];
    if caller_is_agent && workspace != Some(pr.workspace) {
        bail!("{} belongs to {}", pr.key(), pr.owner_name);
    }
    state.prs.remove(i);
    state.emit_prs();
    Ok(Response::Ok)
}

pub fn clear_finished(shared: &Shared, workspace: Option<WorkspaceId>) -> Result<Response> {
    let mut state = lock(shared);
    let only = workspace.filter(|&w| state.workspace(w).is_some_and(|w| w.kind == Kind::Agent));
    let (cleared, kept): (Vec<_>, Vec<_>) = std::mem::take(&mut state.prs)
        .into_iter()
        .partition(|p| p.state.finished() && only.is_none_or(|w| w == p.workspace));
    state.prs = kept;
    if !cleared.is_empty() {
        tracing::info!("cleared {} finished PRs", cleared.len());
        state.emit_prs();
    }
    Ok(Response::Prs { prs: cleared })
}
