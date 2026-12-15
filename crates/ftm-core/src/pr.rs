//! Pull requests ftmd watches for an agent through the installed `gh`: their checks, review and merge state, and the
//! notifications typed into the owning agent's pane when one changes.

use crate::model::WorkspaceId;
use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum PrState {
    /// Not polled yet.
    #[default]
    Unknown,
    Open,
    Draft,
    Merged,
    Closed,
    #[serde(other)]
    Other,
}

impl PrState {
    /// Merged or closed: no longer polled.
    pub fn finished(self) -> bool {
        matches!(self, PrState::Merged | PrState::Closed)
    }
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Checks {
    /// No checks reported (yet).
    #[default]
    None,
    Pending,
    Pass,
    Fail,
    #[serde(other)]
    Other,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Review {
    /// No review required or given.
    #[default]
    None,
    ReviewRequired,
    Approved,
    ChangesRequested,
    #[serde(other)]
    Other,
}

/// A change worth telling the owner about.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum PrEvent {
    Merged,
    Closed,
    ChecksFailed,
    ChecksPassed,
    ChangesRequested,
    Approved,
    #[serde(other)]
    Other,
}

impl PrEvent {
    fn label(self) -> &'static str {
        match self {
            PrEvent::Merged => "merged",
            PrEvent::Closed => "closed without merging",
            PrEvent::ChecksFailed => "checks failed",
            PrEvent::ChecksPassed => "checks passed",
            PrEvent::ChangesRequested => "changes requested",
            PrEvent::Approved => "approved",
            PrEvent::Other => "changed",
        }
    }
}

/// What is typed into the owner's pane unless `[prs] notify` says otherwise: what needs the agent to act, plus the
/// merge it waits on. Good news that needs nothing (approved, checks passed) only shows in the app and `ftm pr ls`.
pub const DEFAULT_NOTIFY: &[PrEvent] = &[
    PrEvent::Merged,
    PrEvent::Closed,
    PrEvent::ChecksFailed,
    PrEvent::ChangesRequested,
];

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Pr {
    /// `owner/name`.
    pub repo: String,
    pub number: u64,
    pub url: String,
    /// Empty until the first poll.
    #[serde(default)]
    pub title: String,
    /// The agent told about changes. When it closes, its parent takes over.
    pub workspace: WorkspaceId,
    /// The workspace's shown name when it last took the PR, kept for after it is gone.
    #[serde(default)]
    pub owner_name: String,
    /// No workspace is left to tell: the owner closed with no parent.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub unclaimed: bool,
    #[serde(default)]
    pub state: PrState,
    #[serde(default)]
    pub checks: Checks,
    #[serde(default)]
    pub review: Review,
    /// Unix seconds.
    pub tracked_at: u64,
    /// Unix seconds of the last successful poll.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub polled_at: Option<u64>,
    /// From `gh`, ISO 8601.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub merged_at: Option<String>,
    /// Why the last poll failed; cleared by the next one that works.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    /// Notifications not typed into a pane yet: the agent was on a prompt, or the user was typing in its pane.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub pending: Vec<PrEvent>,
}

impl Pr {
    pub fn key(&self) -> String {
        format!("{}#{}", self.repo, self.number)
    }

    pub fn is(&self, repo: &str, number: u64) -> bool {
        self.number == number && self.repo.eq_ignore_ascii_case(repo)
    }

    /// The fields a poll sets, from `gh pr view --json`.
    pub fn apply(&mut self, poll: &Poll) -> Vec<PrEvent> {
        let events = if self.polled_at.is_some() {
            transitions(self, poll)
        } else {
            Vec::new()
        };
        if !poll.title.is_empty() {
            self.title = poll.title.clone();
        }
        self.state = poll.state;
        self.checks = poll.checks;
        self.review = poll.review;
        self.merged_at = poll.merged_at.clone();
        self.error = None;
        events
    }
}

/// The changes from `old` to `new` worth telling the owner about. The first poll of a PR sets a baseline and reports
/// nothing (see `Pr::apply`), so tracking a PR that already fails does not wake the agent.
pub fn transitions(old: &Pr, new: &Poll) -> Vec<PrEvent> {
    let mut events = Vec::new();
    if !old.state.finished() {
        match new.state {
            PrState::Merged => events.push(PrEvent::Merged),
            PrState::Closed => events.push(PrEvent::Closed),
            _ => {},
        }
    }
    if !new.state.finished() {
        if new.checks != old.checks {
            match new.checks {
                Checks::Fail => events.push(PrEvent::ChecksFailed),
                Checks::Pass => events.push(PrEvent::ChecksPassed),
                _ => {},
            }
        }
        if new.review != old.review {
            match new.review {
                Review::ChangesRequested => events.push(PrEvent::ChangesRequested),
                Review::Approved => events.push(PrEvent::Approved),
                _ => {},
            }
        }
    }
    events
}

/// What one `gh pr view` says about a PR.
#[derive(Debug, Clone, PartialEq)]
pub struct Poll {
    pub title: String,
    pub state: PrState,
    pub checks: Checks,
    pub review: Review,
    pub merged_at: Option<String>,
}

/// The `--json` fields `parse_view` reads.
pub const VIEW_FIELDS: &str = "title,state,isDraft,mergedAt,reviewDecision,statusCheckRollup";

/// Parses `gh pr view <url> --json VIEW_FIELDS`.
pub fn parse_view(json: &str) -> Result<Poll, String> {
    let v: serde_json::Value = serde_json::from_str(json).map_err(|e| format!("gh printed something unexpected: {e}"))?;
    let state = match v["state"].as_str().unwrap_or_default() {
        "MERGED" => PrState::Merged,
        "CLOSED" => PrState::Closed,
        "OPEN" if v["isDraft"].as_bool() == Some(true) => PrState::Draft,
        "OPEN" => PrState::Open,
        _ => PrState::Other,
    };
    let review = match v["reviewDecision"].as_str().unwrap_or_default() {
        "APPROVED" => Review::Approved,
        "CHANGES_REQUESTED" => Review::ChangesRequested,
        "REVIEW_REQUIRED" => Review::ReviewRequired,
        "" => Review::None,
        _ => Review::Other,
    };
    let checks = rollup(v["statusCheckRollup"].as_array().map_or(&[][..], Vec::as_slice));
    Ok(Poll {
        title: v["title"].as_str().unwrap_or_default().to_string(),
        state,
        checks,
        review,
        merged_at: v["mergedAt"].as_str().filter(|s| !s.is_empty()).map(str::to_string),
    })
}

/// One state for all of a PR's checks, as GitHub's own badge reads: any failure fails it, then anything still running
/// keeps it pending. Check runs (Actions) carry `status`/`conclusion`, commit statuses `state`.
fn rollup(items: &[serde_json::Value]) -> Checks {
    if items.is_empty() {
        return Checks::None;
    }
    let mut pending = false;
    for item in items {
        let word = |k: &str| item[k].as_str().unwrap_or_default().to_ascii_uppercase();
        let (failed, running) = if item.get("state").is_some_and(serde_json::Value::is_string) {
            let state = word("state");
            (
                matches!(state.as_str(), "FAILURE" | "ERROR"),
                matches!(state.as_str(), "PENDING" | "EXPECTED"),
            )
        } else {
            let conclusion = word("conclusion");
            (
                matches!(
                    conclusion.as_str(),
                    "FAILURE" | "TIMED_OUT" | "CANCELLED" | "ACTION_REQUIRED" | "STARTUP_FAILURE"
                ),
                word("status") != "COMPLETED",
            )
        };
        if failed {
            return Checks::Fail;
        }
        pending |= running;
    }
    if pending { Checks::Pending } else { Checks::Pass }
}

/// What is typed into the owner's pane. It stands on its own in the agent's transcript.
pub fn notify_message(pr: &Pr, events: &[PrEvent]) -> String {
    let what = events.iter().map(|e| e.label()).collect::<Vec<_>>().join(", ");
    let title = crate::task::clean_title(&pr.title).unwrap_or_default();
    let title = if title.is_empty() {
        String::new()
    } else {
        format!(" {title}")
    };
    format!("[FTM PR {what}] {}{title} — {}", pr.key(), pr.url)
}

/// A PR named by URL (`https://<host>/<owner>/<name>/pull/<n>`, anything after the number ignored) or `owner/name#n`.
/// A bare number needs the repo, which the caller looks up.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum PrRef {
    Full { repo: String, number: u64, url: String },
    Number(u64),
}

pub fn parse_ref(s: &str) -> Result<PrRef, String> {
    let s = s.trim();
    let bad = || format!("{s:?} is not a PR: use its URL, owner/repo#N or N");
    if let Some(found) = find_pr_urls(s).into_iter().next() {
        return Ok(found);
    }
    if let Some((repo, n)) = s.rsplit_once('#') {
        let number = n.parse().map_err(|_| bad())?;
        if repo.is_empty() {
            return Ok(PrRef::Number(number));
        }
        let (owner, name) = repo.split_once('/').ok_or_else(bad)?;
        if !valid_name(owner) || !valid_name(name) {
            return Err(bad());
        }
        return Ok(PrRef::Full {
            repo: repo.to_string(),
            number,
            url: format!("https://github.com/{repo}/pull/{number}"),
        });
    }
    s.parse().map(PrRef::Number).map_err(|_| bad())
}

fn valid_name(s: &str) -> bool {
    !s.is_empty() && s.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.'))
}

/// Every PR URL in `text`, in order, each once.
pub fn find_pr_urls(text: &str) -> Vec<PrRef> {
    let mut found: Vec<PrRef> = Vec::new();
    for (start, _) in text.match_indices("https://") {
        let rest = &text[start + "https://".len()..];
        let end = rest
            .find(|c: char| c.is_whitespace() || matches!(c, '"' | '\'' | '<' | '>' | ')' | ']'))
            .unwrap_or(rest.len());
        let parts: Vec<&str> = rest[..end].split('/').collect();
        let [host, owner, name, "pull", n, ..] = parts.as_slice() else {
            continue;
        };
        let digits: String = n.chars().take_while(char::is_ascii_digit).collect();
        let Ok(number) = digits.parse::<u64>() else { continue };
        if host.is_empty() || !valid_name(owner) || !valid_name(name) {
            continue;
        }
        let r = PrRef::Full {
            repo: format!("{owner}/{name}"),
            number,
            url: format!("https://{host}/{owner}/{name}/pull/{number}"),
        };
        if !found.contains(&r) {
            found.push(r);
        }
    }
    found
}

/// Whether a Bash command line runs `gh pr create` (or its alias `gh pr new`), however it is spaced or chained.
pub fn creates_pr(command: &str) -> bool {
    let words: Vec<&str> = command
        .split(|c: char| c.is_whitespace() || matches!(c, ';' | '&' | '|' | '(' | ')' | '`'))
        .filter(|w| !w.is_empty())
        .collect();
    words
        .windows(3)
        .any(|w| (w[0] == "gh" || w[0].ends_with("/gh")) && w[1] == "pr" && matches!(w[2], "create" | "new"))
}

/// The PRs a `PostToolUse` hook's input shows the Bash tool creating: the command ran `gh pr create`, and its output
/// holds the new PR's URL.
pub fn created_by_hook(hook_input: &str) -> Vec<PrRef> {
    let v: serde_json::Value = serde_json::from_str(hook_input).unwrap_or_default();
    if v["tool_name"] != "Bash" || !creates_pr(v["tool_input"]["command"].as_str().unwrap_or_default()) {
        return Vec::new();
    }
    let response = &v["tool_response"];
    let output = match response {
        serde_json::Value::String(s) => s.clone(),
        _ => format!(
            "{}\n{}",
            response["stdout"].as_str().unwrap_or_default(),
            response["output"].as_str().unwrap_or_default()
        ),
    };
    find_pr_urls(&output)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn pr() -> Pr {
        Pr {
            repo: "Frazzer951/ftm".into(),
            number: 141,
            url: "https://github.com/Frazzer951/ftm/pull/141".into(),
            title: String::new(),
            workspace: WorkspaceId::nil(),
            owner_name: "w".into(),
            unclaimed: false,
            state: PrState::Unknown,
            checks: Checks::None,
            review: Review::None,
            tracked_at: 0,
            polled_at: None,
            merged_at: None,
            error: None,
            pending: vec![],
        }
    }

    fn poll(state: PrState, checks: Checks, review: Review) -> Poll {
        Poll {
            title: "Add a PR manager".into(),
            state,
            checks,
            review,
            merged_at: None,
        }
    }

    #[test]
    fn parses_gh_pr_view() {
        let p = parse_view(
            r#"{"title":"T","state":"OPEN","isDraft":false,"mergedAt":null,"reviewDecision":"REVIEW_REQUIRED",
            "statusCheckRollup":[
              {"__typename":"CheckRun","name":"lint","status":"COMPLETED","conclusion":"SUCCESS"},
              {"__typename":"CheckRun","name":"test","status":"IN_PROGRESS","conclusion":""},
              {"__typename":"StatusContext","context":"ci/x","state":"SUCCESS"}]}"#,
        )
        .unwrap();
        assert_eq!(
            p,
            poll(PrState::Open, Checks::Pending, Review::ReviewRequired).with_title("T")
        );
        let p = parse_view(
            r#"{"title":"T","state":"OPEN","isDraft":true,"reviewDecision":"","statusCheckRollup":[
              {"status":"IN_PROGRESS","conclusion":""},{"status":"COMPLETED","conclusion":"FAILURE"}]}"#,
        )
        .unwrap();
        assert_eq!((p.state, p.checks, p.review), (PrState::Draft, Checks::Fail, Review::None));
        let p = parse_view(
            r#"{"title":"T","state":"MERGED","isDraft":false,"mergedAt":"2026-12-02T10:00:00Z","reviewDecision":"APPROVED",
            "statusCheckRollup":[{"status":"COMPLETED","conclusion":"SKIPPED"},{"state":"SUCCESS"}]}"#,
        )
        .unwrap();
        assert_eq!(
            (p.state, p.checks, p.review),
            (PrState::Merged, Checks::Pass, Review::Approved)
        );
        assert_eq!(p.merged_at.as_deref(), Some("2026-12-02T10:00:00Z"));
        let p = parse_view(r#"{"title":"T","state":"CLOSED","statusCheckRollup":[{"state":"ERROR"}]}"#).unwrap();
        assert_eq!((p.state, p.checks), (PrState::Closed, Checks::Fail));
        assert_eq!(
            parse_view(r#"{"state":"OPEN","statusCheckRollup":[]}"#).unwrap().checks,
            Checks::None
        );
        assert!(parse_view("not json").is_err());
    }

    impl Poll {
        fn with_title(mut self, t: &str) -> Poll {
            self.title = t.into();
            self
        }
    }

    #[test]
    fn the_first_poll_is_a_baseline() {
        let mut p = pr();
        assert!(
            p.apply(&poll(PrState::Open, Checks::Fail, Review::ChangesRequested))
                .is_empty()
        );
        assert_eq!(p.title, "Add a PR manager");
        assert_eq!(p.checks, Checks::Fail);
    }

    #[test]
    fn a_pr_goes_through_pass_approved_merged() {
        let mut p = pr();
        p.apply(&poll(PrState::Open, Checks::Pending, Review::ReviewRequired));
        p.polled_at = Some(1);
        assert_eq!(p.apply(&poll(PrState::Open, Checks::Pending, Review::ReviewRequired)), vec![]);
        assert_eq!(
            p.apply(&poll(PrState::Open, Checks::Pass, Review::ReviewRequired)),
            vec![PrEvent::ChecksPassed]
        );
        assert_eq!(
            p.apply(&poll(PrState::Open, Checks::Pass, Review::Approved)),
            vec![PrEvent::Approved]
        );
        assert_eq!(
            p.apply(&poll(PrState::Merged, Checks::Pass, Review::Approved)),
            vec![PrEvent::Merged]
        );
        assert_eq!(p.apply(&poll(PrState::Merged, Checks::Pass, Review::Approved)), vec![]);
    }

    #[test]
    fn failures_report_each_time_they_come_back() {
        let mut p = pr();
        p.apply(&poll(PrState::Open, Checks::Pending, Review::None));
        p.polled_at = Some(1);
        assert_eq!(
            p.apply(&poll(PrState::Open, Checks::Fail, Review::None)),
            vec![PrEvent::ChecksFailed]
        );
        assert_eq!(p.apply(&poll(PrState::Open, Checks::Fail, Review::None)), vec![]);
        assert_eq!(p.apply(&poll(PrState::Open, Checks::Pending, Review::None)), vec![]);
        assert_eq!(
            p.apply(&poll(PrState::Open, Checks::Fail, Review::ChangesRequested)),
            vec![PrEvent::ChecksFailed, PrEvent::ChangesRequested]
        );
        // Closing reports the close only, not the checks of a PR that is gone.
        assert_eq!(
            p.apply(&poll(PrState::Closed, Checks::Pass, Review::Approved)),
            vec![PrEvent::Closed]
        );
    }

    #[test]
    fn messages_stand_on_their_own() {
        let mut p = pr();
        p.title = "Add a PR\nmanager \x1b[201~".into();
        assert_eq!(
            notify_message(&p, &[PrEvent::Merged]),
            "[FTM PR merged] Frazzer951/ftm#141 Add a PR manager [201~ — https://github.com/Frazzer951/ftm/pull/141"
        );
        p.title.clear();
        assert_eq!(
            notify_message(&p, &[PrEvent::ChecksFailed, PrEvent::ChangesRequested]),
            "[FTM PR checks failed, changes requested] Frazzer951/ftm#141 — https://github.com/Frazzer951/ftm/pull/141"
        );
    }

    #[test]
    fn refs() {
        let full = |repo: &str, n, url: &str| PrRef::Full {
            repo: repo.into(),
            number: n,
            url: url.into(),
        };
        assert_eq!(
            parse_ref("https://github.com/Frazzer951/ftm/pull/141/files#diff").unwrap(),
            full("Frazzer951/ftm", 141, "https://github.com/Frazzer951/ftm/pull/141")
        );
        assert_eq!(
            parse_ref("https://ghe.example.com/a/b.c/pull/3").unwrap(),
            full("a/b.c", 3, "https://ghe.example.com/a/b.c/pull/3")
        );
        assert_eq!(
            parse_ref("Frazzer951/ftm#7").unwrap(),
            full("Frazzer951/ftm", 7, "https://github.com/Frazzer951/ftm/pull/7")
        );
        assert_eq!(parse_ref("#7").unwrap(), PrRef::Number(7));
        assert_eq!(parse_ref(" 7 ").unwrap(), PrRef::Number(7));
        assert!(parse_ref("ftm#7").is_err());
        assert!(parse_ref("https://github.com/a/b/issues/7").is_err());
        assert!(parse_ref("a b/c#1").is_err());
    }

    #[test]
    fn finds_created_prs_in_hook_input() {
        assert!(creates_pr("gh pr create --fill"));
        assert!(creates_pr("cd x && /opt/homebrew/bin/gh  pr new -t t"));
        assert!(creates_pr("git push -u origin HEAD; gh pr create --body-file b.md | tee out"));
        assert!(!creates_pr("gh pr view 3"));
        assert!(!creates_pr("echo gh pr list"));
        let input = serde_json::json!({
            "tool_name": "Bash",
            "tool_input": {"command": "gh pr create --title t --body-file /tmp/b.md"},
            "tool_response": {"stdout": "\nCreating pull request for x into main in Frazzer951/ftm\n\nhttps://github.com/Frazzer951/ftm/pull/141\n", "stderr": ""},
        });
        assert_eq!(
            created_by_hook(&input.to_string()),
            vec![PrRef::Full {
                repo: "Frazzer951/ftm".into(),
                number: 141,
                url: "https://github.com/Frazzer951/ftm/pull/141".into()
            }]
        );
        let other = serde_json::json!({
            "tool_name": "Bash",
            "tool_input": {"command": "gh pr view 141"},
            "tool_response": {"stdout": "https://github.com/Frazzer951/ftm/pull/141"},
        });
        assert!(created_by_hook(&other.to_string()).is_empty());
        assert!(created_by_hook("").is_empty());
    }

    #[test]
    fn values_from_a_newer_ftmd_still_parse() {
        assert_eq!(serde_json::from_str::<PrState>(r#""queued""#).unwrap(), PrState::Other);
        assert_eq!(serde_json::from_str::<PrEvent>(r#""rebased""#).unwrap(), PrEvent::Other);
        let p: Pr = serde_json::from_str(
            r#"{"repo":"a/b","number":1,"url":"u","workspace":"00000000-0000-0000-0000-000000000000","tracked_at":0,"future":1}"#,
        )
        .unwrap();
        assert_eq!((p.state, p.checks, p.review), (PrState::Unknown, Checks::None, Review::None));
    }
}
