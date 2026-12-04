/// A PR ftmd watches for an agent (`ftm pr track`, or the `gh pr create` hook), as it sends them in `Event::Prs`.
export interface Pr {
  repo: string;
  number: number;
  url: string;
  title: string;
  workspace: string;
  owner_name: string;
  unclaimed?: boolean;
  /// "unknown" until the first poll; "other" for a state from a newer ftmd.
  state: "unknown" | "open" | "draft" | "merged" | "closed" | "other";
  checks: "none" | "pending" | "pass" | "fail" | "other";
  review: "none" | "review_required" | "approved" | "changes_requested" | "other";
  tracked_at: number;
  polled_at?: number | null;
  merged_at?: string | null;
  error?: string | null;
}

export const prKey = (p: Pr) => `${p.repo}#${p.number}`;
export const finished = (p: Pr) => p.state === "merged" || p.state === "closed";
/// Waiting on its agent: checks failed or changes were requested.
export const needsWork = (p: Pr) => !finished(p) && (p.checks === "fail" || p.review === "changes_requested");

/// Merged and closed PRs stay in the list this long after ftmd last saw them, then only `ftm pr ls --all` has them.
export const FINISHED_SHOWN_SECS = 24 * 60 * 60;

/// The PRs the panel lists: open ones, and ones that finished in the last day.
export const shownPrs = (prs: Pr[], now: number): Pr[] =>
  prs.filter((p) => !finished(p) || now - (p.polled_at ?? p.tracked_at) < FINISHED_SHOWN_SECS);

export interface PrGroup<W> {
  /// The owner's id, or "" for unclaimed PRs.
  workspace: string;
  ws: W | undefined;
  prs: Pr[];
}

/// PRs grouped by owner, groups in `workspaces` order (the sidebar's) with unclaimed ones last, open before finished
/// and then oldest first within each.
export function prGroups<W extends { id: string }>(prs: Pr[], workspaces: W[]): PrGroup<W>[] {
  const order = new Map(workspaces.map((w, i) => [w.id, i]));
  const groups = new Map<string, PrGroup<W>>();
  for (const p of prs) {
    const id = p.unclaimed ? "" : p.workspace;
    let group = groups.get(id);
    if (!group) {
      group = { workspace: id, ws: id ? workspaces.find((w) => w.id === id) : undefined, prs: [] };
      groups.set(id, group);
    }
    group.prs.push(p);
  }
  const rank = (g: PrGroup<W>) => (g.workspace ? (order.get(g.workspace) ?? Number.MAX_SAFE_INTEGER - 1) : Number.MAX_SAFE_INTEGER);
  return [...groups.values()]
    .sort((a, b) => rank(a) - rank(b))
    .map((g) => ({
      ...g,
      prs: g.prs.sort((a, b) => Number(finished(a)) - Number(finished(b)) || a.tracked_at - b.tracked_at),
    }));
}

/// Picks out PRs that merged since the last update, for a notification. The first update (the replay on subscribe)
/// only primes it, and a reconnect's replay repeats states already seen.
export class PrAlerts {
  private seen = new Map<string, Pr["state"]>();
  private primed = false;

  update(prs: Pr[]): Pr[] {
    const key = (p: Pr) => `${prKey(p)}@${p.tracked_at}`;
    const fresh = this.primed ? prs.filter((p) => p.state === "merged" && this.seen.get(key(p)) !== "merged") : [];
    this.seen = new Map(prs.map((p) => [key(p), p.state]));
    this.primed = true;
    return fresh;
  }
}

const STATE_ICON: Record<Pr["state"], [string, string]> = {
  unknown: ["…", "Not polled yet"],
  open: ["●", "Open"],
  draft: ["◌", "Draft"],
  merged: ["✓", "Merged"],
  closed: ["✕", "Closed without merging"],
  other: ["?", "Unknown state"],
};

const CHECKS: Record<Pr["checks"], [string, string] | null> = {
  none: null,
  pending: ["checks …", "Checks running"],
  pass: ["checks ✓", "Checks passed"],
  fail: ["checks ✗", "Checks failed"],
  other: null,
};

const REVIEW: Record<Pr["review"], [string, string] | null> = {
  none: null,
  review_required: ["review needed", "Review required"],
  approved: ["approved", "Approved"],
  changes_requested: ["changes requested", "Changes requested"],
  other: null,
};

export interface PrHost<W> {
  workspaces(): W[];
  name(ws: W): string;
  color(ws: W): string | null;
  dot(ws: W): { className: string; title: string };
  select(id: string): void;
  request(req: object): Promise<unknown>;
  openUrl(url: string): void;
  /// The shown PRs changed: their count, for the badges that show it.
  changed(): void;
}

const el = <K extends keyof HTMLElementTagNameMap>(tag: K, className = "", text = ""): HTMLElementTagNameMap[K] => {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text) node.textContent = text;
  return node;
};

/// Every tracked PR, in the viewer panel's PRs tab, grouped by the agent that owns it.
export class PrList<W extends { id: string }> {
  private prs: Pr[] = [];
  private errors = new Map<string, string>();
  private drawn = "";
  private clearError = "";
  readonly root: HTMLElement;
  private host: PrHost<W>;

  constructor(root: HTMLElement, host: PrHost<W>) {
    this.root = root;
    this.host = host;
  }

  setPrs(prs: Pr[]) {
    const before = this.summary();
    this.prs = prs;
    this.render();
    if (this.summary() !== before) this.host.changed();
  }

  private shown = () => shownPrs(this.prs, Date.now() / 1000);
  private summary = () => JSON.stringify(this.counts()) + this.prs.map((p) => `${p.workspace}${p.state}`).join();

  /// Open PRs, and how many of them wait on their agent.
  counts(): { open: number; attention: number } {
    const open = this.prs.filter((p) => !finished(p));
    return { open: open.length, attention: open.filter(needsWork).length };
  }

  /// Open PRs `ws` owns, and whether any of them wait on it.
  openFor(ws: string): { open: number; attention: boolean } {
    const mine = this.prs.filter((p) => !finished(p) && !p.unclaimed && p.workspace === ws);
    return { open: mine.length, attention: mine.some(needsWork) };
  }

  render() {
    const groups = prGroups(this.shown(), this.host.workspaces());
    const key = JSON.stringify([
      groups.map((g) => [g.workspace, g.ws && [this.host.name(g.ws), this.host.color(g.ws), this.host.dot(g.ws)], g.prs]),
      [...this.errors],
      this.clearError,
    ]);
    if (key === this.drawn) return;
    this.drawn = key;
    if (!groups.length) {
      this.root.replaceChildren(
        el("p", "message", "No tracked PRs. Agents' gh pr create is tracked on its own; ftm pr track <url> adds one by hand."),
      );
      return;
    }
    this.root.replaceChildren(...this.actions(), ...groups.map((g) => this.group(g)));
  }

  private actions(): HTMLElement[] {
    const done = this.shown().filter(finished).length;
    if (!done && !this.clearError) return [];
    const row = el("div", "task-actions pr-actions");
    if (this.clearError) row.append(el("span", "task-error", this.clearError));
    if (done) {
      const clear = el("button", "", `Clear ${done} merged/closed`);
      clear.title = "Stop tracking every merged or closed PR";
      clear.onclick = () => this.clearFinished(clear);
      row.append(clear);
    }
    return [row];
  }

  private async clearFinished(button: HTMLButtonElement) {
    button.disabled = true;
    this.clearError = "";
    try {
      await this.host.request({ op: "clear_finished_prs" });
    } catch (e) {
      this.clearError = String(e);
      button.disabled = false;
      this.render();
    }
  }

  private group(g: PrGroup<W>): HTMLElement {
    const group = el("div", "task-group");
    const agent = el("div", "ws task-agent");
    const color = g.ws && this.host.color(g.ws);
    if (color) {
      agent.classList.add("colored");
      agent.style.setProperty("--ws-color", color);
    }
    const dot = el("span");
    if (g.ws) Object.assign(dot, this.host.dot(g.ws));
    const label = g.ws ? this.host.name(g.ws) : g.workspace ? "(closed workspace)" : "Unclaimed (owner closed)";
    agent.append(dot, el("span", "name", label));
    if (g.ws) {
      agent.title = "Show this agent";
      agent.onclick = () => this.host.select(g.workspace);
    }
    group.append(agent, ...g.prs.map((p) => this.item(p)));
    return group;
  }

  private item(p: Pr): HTMLElement {
    const item = el("div", `pr ${p.state}`);
    if (needsWork(p)) item.classList.add("attention");
    const head = el("div", "task-head");
    const [glyph, what] = STATE_ICON[p.state] ?? STATE_ICON.other;
    const icon = el("span", "pr-icon", glyph);
    icon.title = what;
    const link = el("a", "pr-title");
    link.href = p.url;
    link.append(el("span", "pr-ref", `${p.repo}#${p.number}`), " ", p.title || "");
    link.title = `${p.url}\n${p.unclaimed ? `${p.owner_name} (closed)` : p.owner_name}`;
    link.onclick = (e) => {
      e.preventDefault();
      this.host.openUrl(p.url);
    };
    const untrack = el("button", "close", "×");
    untrack.title = "Stop tracking";
    untrack.onclick = () => this.untrack(p);
    head.append(icon, link, untrack);
    item.append(head);
    const chips = [CHECKS[p.checks], finished(p) ? null : REVIEW[p.review]].filter((c): c is [string, string] => !!c);
    if (chips.length) {
      const row = el("div", "pr-chips");
      chips.forEach(([text, title], i) => {
        const chip = el("span", `pr-chip ${i === 0 ? `checks-${p.checks}` : `review-${p.review}`}`, text);
        chip.title = title;
        row.append(chip);
      });
      item.append(row);
    }
    const error = this.errors.get(prKey(p)) ?? p.error;
    if (error) item.append(el("div", "task-error", error));
    return item;
  }

  private async untrack(p: Pr) {
    this.errors.delete(prKey(p));
    try {
      await this.host.request({ op: "untrack_pr", repo: p.repo, number: p.number });
    } catch (e) {
      this.errors.set(prKey(p), String(e));
      this.render();
    }
  }
}
