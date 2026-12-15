//! `ftm watch`: turns the full trees of `Event::Workspaces` into one `WatchEvent` per change.

use ftm_core::model::{Kind, Status, Workspace, WorkspaceId};
use ftm_core::protocol::{WatchChange, WatchEvent, WatchRequest};
use ftm_core::time::Timestamp;
use std::collections::HashMap;
use std::time::Duration;

pub struct Watcher {
    request: WatchRequest,
    known: HashMap<WorkspaceId, Workspace>,
    /// The `status_since` of the idle period each agent was last reported stale for.
    reported_stale: HashMap<WorkspaceId, Timestamp>,
}

impl Watcher {
    /// Starts from `workspaces` without reporting them.
    pub fn new(request: WatchRequest, workspaces: Vec<Workspace>) -> Watcher {
        Watcher {
            request,
            known: workspaces.into_iter().map(|w| (w.id, w)).collect(),
            reported_stale: HashMap::new(),
        }
    }

    /// What changed since the last tree, then any agent gone stale by `now`.
    pub fn update(&mut self, workspaces: Vec<Workspace>, now: Timestamp) -> Vec<WatchEvent> {
        let current: HashMap<WorkspaceId, Workspace> = workspaces.into_iter().map(|w| (w.id, w)).collect();
        let mut events = Vec::new();
        for ws in self.known.values().filter(|w| !current.contains_key(&w.id)) {
            if self.wanted(ws, &self.known) {
                events.push(event(ws, WatchChange::Closed, now));
            }
        }
        for ws in current.values() {
            let change = match self.known.get(&ws.id) {
                None => WatchChange::Created,
                Some(old) if old.status != ws.status => WatchChange::Status {
                    from: old.status,
                    to: ws.status,
                    unseen: ws.unseen,
                },
                Some(_) => continue,
            };
            if self.wanted(ws, &current) {
                let at = match change {
                    WatchChange::Status { .. } => ws.status_since.unwrap_or(now),
                    _ => now,
                };
                events.push(event(ws, change, at));
            }
        }
        events.sort_by_key(|e| (e.at, matches!(e.change, WatchChange::Created), e.id));
        self.reported_stale.retain(|id, _| current.contains_key(id));
        self.known = current;
        events.extend(self.stale(now));
        events
    }

    /// Agents idle for `idle_after_secs` with no open task, not yet reported for this idle period.
    pub fn stale(&mut self, now: Timestamp) -> Vec<WatchEvent> {
        let mut events = Vec::new();
        for (ws, since) in self.idle_candidates() {
            if self.deadline(since) <= now {
                events.push(event(ws, WatchChange::IdleStale { since }, now));
            }
        }
        for e in &events {
            if let WatchChange::IdleStale { since } = e.change {
                self.reported_stale.insert(e.id, since);
            }
        }
        events
    }

    /// When the next `idle-stale` is due, if one may be.
    pub fn next_deadline(&self) -> Option<Timestamp> {
        self.idle_candidates().map(|(_, since)| self.deadline(since)).min()
    }

    fn deadline(&self, since: Timestamp) -> Timestamp {
        since + Duration::from_secs(self.request.idle_after_secs.unwrap_or(0))
    }

    fn idle_candidates(&self) -> impl Iterator<Item = (&Workspace, Timestamp)> {
        let enabled = self.request.idle_after_secs.is_some();
        self.known
            .values()
            .filter(move |_| enabled)
            .filter(|w| w.kind == Kind::Agent && w.status == Status::Idle && w.open_tasks.unwrap_or(0) == 0)
            .filter_map(|w| Some((w, w.status_since?)))
            .filter(|(w, since)| self.reported_stale.get(&w.id) != Some(since))
            .filter(|(w, _)| self.wanted(w, &self.known))
    }

    fn wanted(&self, ws: &Workspace, tree: &HashMap<WorkspaceId, Workspace>) -> bool {
        if self.request.top_level && ws.parent.is_some() {
            return false;
        }
        let Some(excluded) = self.request.exclude_children_of else {
            return true;
        };
        let mut parent = ws.parent;
        // A parent loop never happens, but a bound keeps a corrupt tree from hanging the stream.
        for _ in 0..tree.len() + 1 {
            match parent {
                Some(p) if p == excluded => return false,
                Some(p) => parent = tree.get(&p).and_then(|w| w.parent),
                None => return true,
            }
        }
        true
    }
}

fn event(ws: &Workspace, change: WatchChange, at: Timestamp) -> WatchEvent {
    WatchEvent {
        change,
        id: ws.id,
        name: ws.display_name().to_string(),
        parent: ws.parent,
        kind: ws.kind,
        at,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::PathBuf;

    fn ws(n: u128, parent: Option<u128>, status: Status, since: u64) -> Workspace {
        Workspace {
            id: WorkspaceId::from_u128(n),
            parent: parent.map(WorkspaceId::from_u128),
            name: format!("ws{n}"),
            title: None,
            auto_title: None,
            agent_pane: None,
            pinned: false,
            color: None,
            kind: Kind::Agent,
            cwd: PathBuf::from("/"),
            worktree: None,
            status,
            status_since: Some(Timestamp(since)),
            open_tasks: Some(0),
            unseen: false,
            background_agents: 0,
            tabs: Vec::new(),
        }
    }

    fn kinds(events: &[WatchEvent]) -> Vec<(u128, &'static str)> {
        events
            .iter()
            .map(|e| {
                let kind = match e.change {
                    WatchChange::Created => "created",
                    WatchChange::Status { .. } => "status",
                    WatchChange::Closed => "closed",
                    WatchChange::IdleStale { .. } => "idle-stale",
                };
                (e.id.as_u128(), kind)
            })
            .collect()
    }

    #[test]
    fn reports_creates_status_changes_and_closes() {
        let mut w = Watcher::new(WatchRequest::default(), vec![ws(1, None, Status::Working, 10)]);
        assert!(w.update(vec![ws(1, None, Status::Working, 10)], Timestamp(11)).is_empty());

        let mut done = ws(1, None, Status::Idle, 20);
        done.unseen = true;
        done.title = Some("renamed".into());
        let events = w.update(vec![done.clone(), ws(2, Some(1), Status::Starting, 20)], Timestamp(20));
        assert_eq!(kinds(&events), [(1, "status"), (2, "created")]);
        assert_eq!(
            events[0].change,
            WatchChange::Status {
                from: Status::Working,
                to: Status::Idle,
                unseen: true
            }
        );
        assert_eq!((events[0].name.as_str(), events[0].at), ("renamed", Timestamp(20)));
        assert_eq!(events[1].parent, Some(WorkspaceId::from_u128(1)));

        let events = w.update(vec![ws(2, None, Status::Starting, 20)], Timestamp(30));
        assert_eq!(kinds(&events), [(1, "closed")]);
        assert_eq!(events[0].name, "renamed");
    }

    #[test]
    fn filters_by_tree_position() {
        let top = WatchRequest {
            top_level: true,
            ..WatchRequest::default()
        };
        let mut w = Watcher::new(top, vec![ws(1, None, Status::Working, 0), ws(2, Some(1), Status::Working, 0)]);
        let events = w.update(
            vec![ws(1, None, Status::Idle, 5), ws(2, Some(1), Status::Idle, 5)],
            Timestamp(5),
        );
        assert_eq!(kinds(&events), [(1, "status")]);
        assert_eq!(kinds(&w.update(vec![], Timestamp(6))), [(1, "closed")]);

        let not_under_1 = WatchRequest {
            exclude_children_of: Some(WorkspaceId::from_u128(1)),
            ..WatchRequest::default()
        };
        let tree = vec![
            ws(1, None, Status::Working, 0),
            ws(2, Some(1), Status::Working, 0),
            ws(3, Some(2), Status::Working, 0),
            ws(4, None, Status::Working, 0),
        ];
        let mut w = Watcher::new(not_under_1, tree);
        let events = w.update(
            vec![
                ws(1, None, Status::Idle, 5),
                ws(2, Some(1), Status::Idle, 5),
                ws(3, Some(2), Status::Idle, 5),
                ws(4, None, Status::Idle, 5),
            ],
            Timestamp(5),
        );
        let mut got = kinds(&events);
        got.sort_unstable();
        assert_eq!(got, [(1, "status"), (4, "status")]);
        // A grandchild's close is judged by the tree it was last seen in.
        let events = w.update(vec![ws(1, None, Status::Idle, 5), ws(4, None, Status::Idle, 5)], Timestamp(6));
        assert!(events.is_empty(), "{events:?}");
    }

    #[test]
    fn idle_stale_once_per_idle_period_and_only_without_open_tasks() {
        let request = WatchRequest {
            idle_after_secs: Some(60),
            ..WatchRequest::default()
        };
        let mut terminal = ws(9, None, Status::Idle, 0);
        terminal.kind = Kind::Terminal;
        let mut w = Watcher::new(
            request,
            vec![ws(1, None, Status::Idle, 100), ws(2, None, Status::Done, 0), terminal.clone()],
        );
        assert_eq!(w.next_deadline(), Some(Timestamp(160)));
        assert!(w.stale(Timestamp(159)).is_empty());
        let events = w.stale(Timestamp(160));
        assert_eq!(kinds(&events), [(1, "idle-stale")]);
        assert_eq!(events[0].change, WatchChange::IdleStale { since: Timestamp(100) });
        assert!(w.stale(Timestamp(500)).is_empty());
        assert_eq!(w.next_deadline(), None);

        // A new idle period with an open task waits for the task to close.
        let mut busy = ws(1, None, Status::Idle, 600);
        busy.open_tasks = Some(1);
        let events = w.update(
            vec![
                ws(1, None, Status::Working, 550),
                ws(2, None, Status::Done, 0),
                terminal.clone(),
            ],
            Timestamp(550),
        );
        assert_eq!(kinds(&events), [(1, "status")]);
        let events = w.update(vec![busy, ws(2, None, Status::Done, 0), terminal.clone()], Timestamp(600));
        assert_eq!(kinds(&events), [(1, "status")]);
        assert_eq!(w.next_deadline(), None);
        assert!(w.stale(Timestamp(700)).is_empty());
        let events = w.update(
            vec![ws(1, None, Status::Idle, 600), ws(2, None, Status::Done, 0), terminal.clone()],
            Timestamp(700),
        );
        assert_eq!(kinds(&events), [(1, "idle-stale")]);
    }

    #[test]
    fn no_idle_stale_without_idle_after() {
        let mut w = Watcher::new(WatchRequest::default(), vec![ws(1, None, Status::Idle, 0)]);
        assert_eq!(w.next_deadline(), None);
        assert!(w.stale(Timestamp(1_000_000)).is_empty());
    }
}
