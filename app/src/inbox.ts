import DOMPurify from "dompurify";
import { marked } from "marked";
import { icon, iconButton, statusMark } from "./icons.ts";
import { openableUrl } from "./links.ts";
import { exitedNote, ownerName, replyKey, type Task, taskGroups } from "./tasks.ts";

export interface InboxHost<W> {
  workspaces(): W[];
  name(ws: W): string;
  /// CSS color of the workspace's stripe, if it has one.
  color(ws: W): string | null;
  dot(ws: W): { state: string; title: string };
  select(id: string): void;
  request(req: object): Promise<unknown>;
  openUrl(url: string): void;
  /// The open tasks changed: their count, for the badges that show it.
  changed(): void;
}

/// Bodies are agent-written markdown shown in the app's own DOM, unlike the viewer's sandboxed frame, so only text
/// formatting survives: no images, media, forms, styles or attributes beyond a link's target.
const BODY_TAGS = [
  "p", "br", "strong", "em", "b", "i", "del", "s", "code", "pre", "blockquote", "ul", "ol", "li", "a", "hr",
  "h1", "h2", "h3", "h4", "h5", "h6", "table", "thead", "tbody", "tr", "th", "td",
];

function bodyHtml(markdown: string): string {
  const html = marked.parse(markdown, { gfm: true, async: false });
  return DOMPurify.sanitize(html, { ALLOWED_TAGS: BODY_TAGS, ALLOWED_ATTR: ["href", "title"] });
}

const el = <K extends keyof HTMLElementTagNameMap>(tag: K, className = "", text = ""): HTMLElementTagNameMap[K] => {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text) node.textContent = text;
  return node;
};

function fitReply(box: HTMLTextAreaElement) {
  box.style.height = "auto";
  box.style.height = box.scrollHeight ? `${Math.min(box.scrollHeight, 160)}px` : "";
}

/// Every agent's open tasks, in the Tasks panel. It redraws only when what it shows changes, so a reply
/// being typed keeps its focus and caret through the tree updates every status change brings.
export class Inbox<W extends { id: string }> {
  private tasks: Task[] = [];
  private drafts = new Map<number, string>();
  private expanded = new Set<number>();
  private pending = new Set<number>();
  private errors = new Map<number, string>();
  private drawn = "";

  constructor(
    readonly root: HTMLElement,
    private host: InboxHost<W>,
  ) {}

  setTasks(tasks: Task[]) {
    const before = this.openIds();
    this.tasks = tasks;
    const live = new Set(tasks.filter((t) => t.state === "open").map((t) => t.id));
    for (const set of [this.drafts, this.errors, this.expanded]) {
      for (const id of set.keys()) if (!live.has(id)) set.delete(id);
    }
    this.render();
    if (this.openIds() !== before) this.host.changed();
  }

  private openIds = () =>
    this.tasks
      .filter((t) => t.state === "open")
      .map((t) => t.id)
      .join();

  /// Open tasks, and how many of them are decisions.
  counts(): { open: number; decisions: number } {
    const open = this.tasks.filter((t) => t.state === "open");
    return { open: open.length, decisions: open.filter((t) => t.kind === "decision").length };
  }

  /// Open tasks posted from `ws`.
  openFor(ws: string): number {
    return this.tasks.filter((t) => t.state === "open" && t.workspace === ws).length;
  }

  render() {
    const groups = taskGroups(this.tasks, this.host.workspaces());
    const key = JSON.stringify([
      groups.map((g) => [
        g.workspace,
        g.ws && [this.host.name(g.ws), this.host.color(g.ws), this.host.dot(g.ws)],
        g.tasks.map((t) => [t.id, t.exited_at ?? null, t.moved_from ?? null, t.owner_name ?? null]),
      ]),
      [...this.expanded],
      [...this.pending],
      [...this.errors],
    ]);
    if (key === this.drawn) return;
    this.drawn = key;

    const active = document.activeElement;
    const focused =
      active instanceof HTMLTextAreaElement && this.root.contains(active)
        ? { id: active.dataset.task, start: active.selectionStart, end: active.selectionEnd }
        : null;

    if (!groups.length) {
      const empty = el("div", "side-empty");
      empty.append(el("p", "", "No open tasks"), "Agents' questions (ftm ask) and notes (ftm flag) show up here.");
      this.root.replaceChildren(empty);
      return;
    }
    this.root.replaceChildren(...groups.map((g) => this.group(g.workspace, g.ws, g.tasks)));

    if (focused) {
      const box = this.root.querySelector<HTMLTextAreaElement>(`textarea[data-task="${focused.id}"]`);
      if (box) {
        box.focus();
        box.setSelectionRange(focused.start, focused.end);
      }
    }
  }

  /// Sizes the reply boxes to their text, which can't be measured while the panel is off screen.
  fitReplies() {
    for (const box of this.root.querySelectorAll<HTMLTextAreaElement>(".task-reply")) fitReply(box);
  }

  private group(id: string, ws: W | undefined, tasks: Task[]): HTMLElement {
    const group = el("div", "task-group");
    const agent = el("div", "ws task-agent");
    const color = ws && this.host.color(ws);
    if (color) {
      agent.classList.add("colored");
      agent.style.setProperty("--ws-color", color);
    }
    const name = el("span", "name", ws ? this.host.name(ws) : ownerName(tasks[0]));
    agent.append(el("span", "mark"), ...(ws ? [statusMark(this.host.dot(ws))] : []), name);
    if (ws) {
      agent.title = "Show this agent";
      agent.onclick = () => this.host.select(id);
    } else if (tasks.some((t) => t.exited_at)) {
      const marker = el("span", "task-exited", "exited");
      marker.title = "This agent's workspace has closed";
      agent.append(marker);
      agent.classList.add("exited");
    }
    group.append(agent, ...tasks.map((t) => this.item(t)));
    return group;
  }

  private item(t: Task): HTMLElement {
    const busy = this.pending.has(t.id);
    const item = el("div", `task ${t.kind}`);
    item.dataset.id = `${t.id}`;
    const head = el("div", "task-head");
    const kind = el("span", "task-icon");
    kind.append(icon(t.kind === "flag" ? "flag" : "needs_input"));
    kind.title = t.kind === "flag" ? "Flag (FYI)" : "Decision";
    const title = el("span", "task-title");
    title.append(el("span", "task-num", `#${t.id}`), t.title);
    title.title = `#${t.id} ${t.title}`;
    head.append(kind, title);
    if (t.body) {
      const open = this.expanded.has(t.id);
      const more = iconButton(open ? "chevron-down" : "chevron-right", open ? "Hide details" : "Show details", "task-more", 13);
      head.append(more);
      head.classList.add("expandable");
      head.onclick = () => {
        if (!this.expanded.delete(t.id)) this.expanded.add(t.id);
        this.render();
      };
    }
    if (t.kind === "decision") {
      const close = iconButton("close", "Dismiss without answering", "close", 13);
      close.disabled = busy;
      close.onclick = (e) => {
        e.stopPropagation();
        void this.act(t, { op: "dismiss_task", id: t.id });
      };
      head.append(close);
    }
    item.append(head);
    if (t.moved_from) item.append(el("div", "task-note", `moved from ${t.moved_from}`));
    if (t.body && this.expanded.has(t.id)) {
      const body = el("div", "task-body");
      body.innerHTML = bodyHtml(t.body);
      body.onclick = (e) => {
        const link = (e.target as HTMLElement).closest("a");
        if (!link) return;
        e.preventDefault();
        const url = openableUrl(link.getAttribute("href") ?? "");
        if (url) this.host.openUrl(url);
      };
      item.append(body);
    }
    if (t.exited_at) {
      item.classList.add("exited");
      item.append(el("div", "task-note", exitedNote(t)));
      const error = this.errors.get(t.id);
      if (error) item.append(el("div", "task-error", error));
      const actions = el("div", "task-actions");
      const dismiss = el("button", "", "Dismiss");
      dismiss.disabled = busy;
      dismiss.onclick = () => this.act(t, { op: "dismiss_task", id: t.id });
      actions.append(dismiss);
      item.append(actions);
      return item;
    }
    if (t.options?.length) {
      const options = el("div", "task-options");
      for (const option of t.options) {
        const b = el("button", "", option);
        b.title = `Answer "${option}"`;
        b.disabled = busy;
        b.onclick = () => this.answer(t, option);
        options.append(b);
      }
      item.append(options);
    }
    const reply = el("textarea", "task-reply");
    reply.dataset.task = `${t.id}`;
    reply.rows = 1;
    reply.placeholder = t.kind === "flag" ? "Reply (optional)…" : "Answer…";
    reply.title = "Enter sends, Shift+Enter adds a line";
    reply.value = this.drafts.get(t.id) ?? "";
    reply.disabled = busy;
    reply.oninput = () => {
      this.drafts.set(t.id, reply.value);
      fitReply(reply);
    };
    reply.onkeydown = (e) => {
      if (replyKey(e) !== "send") return;
      e.preventDefault();
      if (reply.value.trim()) this.answer(t, reply.value);
    };
    requestAnimationFrame(() => fitReply(reply));
    item.append(reply);
    const error = this.errors.get(t.id);
    if (error) item.append(el("div", "task-error", error));
    if (t.kind !== "decision") {
      const actions = el("div", "task-actions");
      const dismiss = el("button", "", "Dismiss");
      dismiss.disabled = busy;
      dismiss.onclick = () => this.act(t, { op: "dismiss_task", id: t.id });
      actions.append(dismiss);
      item.append(actions);
    }
    return item;
  }

  private answer(t: Task, answer: string) {
    void this.act(t, { op: "answer_task", id: t.id, answer }).then((ok) => {
      if (ok) this.drafts.delete(t.id);
    });
  }

  /// Leaves the task in place with the reason when ftmd refuses (the agent is busy at a prompt, its pane is gone,
  /// it withdrew the task meanwhile).
  private async act(t: Task, req: object): Promise<boolean> {
    this.pending.add(t.id);
    this.errors.delete(t.id);
    this.render();
    try {
      await this.host.request(req);
      return true;
    } catch (e) {
      this.errors.set(t.id, String(e));
      return false;
    } finally {
      this.pending.delete(t.id);
      this.render();
    }
  }
}
