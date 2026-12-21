import DOMPurify from "dompurify";
import { marked } from "marked";
import { CurrentLoad } from "./loading.ts";
import { type ArtifactKind, artifactKind, HTML_CSP, markdownCsp, mimeType, resolvePath, withCsp } from "./artifacts.ts";

type Id = string;

export interface Stat {
  path: string;
  size: number;
  modified: number;
}

export interface ViewerHost {
  read(path: string): Promise<Uint8Array>;
  stat(path: string): Promise<Stat>;
  /// A link clicked in a rendered document: an http(s) URL, or a local path to route like a Cmd+click.
  openLink(url: string): void;
  openPath(path: string): void;
  /// The shown workspace has a file to look at. `quiet` when nobody asked for it just now (`ftm show`).
  reveal(quiet: boolean): void;
  /// The file, or whether it is still to be looked at, changed.
  changed(): void;
}

/// What a workspace's viewer shows, kept across restarts.
interface Entry {
  path: string | null;
  /// Shown by `ftm show` and not on screen since.
  unread: boolean;
  recent: string[];
}

const STATE_KEY = "ftm.viewer";
const RECENT_MAX = 10;
/// Images inlined into a markdown document, each and in all.
const INLINE_IMAGE_MAX = 20 << 20;
const INLINE_TOTAL_MAX = 60 << 20;
const POLL_MS = 1000;

/// Runs inside a rendered markdown frame, the only script there: WebKit runs no listener, even the panel's, in a frame
/// without `allow-scripts`, so links are reported to the panel rather than navigating the frame, and so is the scroll
/// position, which a reload restores.
const DOC_SCRIPT = `
addEventListener("load", () => {
  scrollTo(0, Number(document.documentElement.dataset.scroll) || 0);
  parent.postMessage({ ftmViewer: "scroll", y: scrollY }, "*");
});
document.addEventListener("click", (e) => {
  const a = e.target instanceof Element ? e.target.closest("a") : null;
  const href = a ? a.getAttribute("href") || "" : "";
  if (!a || href.startsWith("#")) return;
  e.preventDefault();
  parent.postMessage({ ftmViewer: "link", href }, "*");
});
let pending;
addEventListener("scroll", () => {
  clearTimeout(pending);
  pending = setTimeout(() => parent.postMessage({ ftmViewer: "scroll", y: scrollY }, "*"), 100);
});
`;

const nonce = () => Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) => b.toString(16).padStart(2, "0")).join("");

const basename = (path: string) => path.split("/").pop() || path;
const dirname = (path: string) => path.replace(/\/[^/]*$/, "") || "/";

function dataUrl(bytes: Uint8Array, mime: string): string {
  let bin = "";
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return `data:${mime};base64,${btoa(bin)}`;
}

function el<K extends keyof HTMLElementTagNameMap>(tag: K, props: Record<string, unknown> = {}, ...children: (Node | string)[]): HTMLElementTagNameMap[K] {
  const e: HTMLElementTagNameMap[K] = document.createElement(tag);
  Object.assign(e, props);
  e.append(...children);
  return e;
}

/// Shows a workspace's artifact (markdown, HTML, images and video) wherever it is docked. One element, its
/// contents swapped as the selected workspace changes; each workspace remembers its file and its recent ones.
export class Viewer {
  readonly body: HTMLElement = el("div", { className: "body" });
  private entries = new Map<Id, Entry>();
  private shown: Id | null = null;
  /// Whether the panel's contents are on screen.
  private visible = false;
  /// What the body currently renders, so a re-render of the same file and version is skipped.
  private rendered: { ws: Id; path: string; version: string } | null = null;
  private blobUrl: string | null = null;
  /// The rendered markdown's folder and last reported scroll position.
  private doc: { dir: string; scroll: number } | null = null;
  private poll: number | undefined;
  /// Bumped per load, so a slower earlier load never replaces a later one.
  private seq = 0;
  private busy = false;
  private readonly load = new CurrentLoad();
  /// Where a document was scrolled to when it moved, for its next render.
  private resume: { path: string; scroll: number } | null = null;

  constructor(
    private readonly host: ViewerHost,
    private readonly home: () => string,
  ) {
    this.loadState();
    document.addEventListener("visibilitychange", () => this.schedule());
    window.addEventListener("message", (e) => this.onFrameMessage(e));
  }

  /// Shows `path` in the workspace's viewer. `focus` is false for files pushed from elsewhere (`ftm show`): the file is
  /// there when the workspace is next looked at, without covering what is on screen now.
  open(ws: Id, path: string, opts: { focus?: boolean } = {}) {
    const quiet = opts.focus === false;
    const entry = this.entry(ws);
    entry.path = path;
    entry.recent = [path, ...entry.recent.filter((p) => p !== path)].slice(0, RECENT_MAX);
    entry.unread = quiet;
    this.save();
    if (ws !== this.shown) return;
    this.host.changed();
    this.host.reveal(quiet);
  }

  /// Called whenever the selected workspace may have changed.
  show(ws: Id | null) {
    if (ws === this.shown) return;
    this.shown = ws;
    if (this.current()?.unread) this.host.reveal(true);
  }

  /// Moves the viewer to another part of the window. A frame reloads when it moves, so the contents are let go first
  /// and rendered again when next on screen, a markdown document where it was scrolled to.
  relocate(parent: HTMLElement) {
    if (this.body.parentElement === parent) return;
    if (this.rendered && this.doc) this.resume = { path: this.rendered.path, scroll: this.doc.scroll };
    this.seq++;
    this.busy = false;
    this.clear();
    this.body.removeAttribute("style");
    parent.append(this.body);
  }

  /// The shown workspace's file.
  path(): string | null {
    return this.current()?.path ?? null;
  }

  /// Files the shown workspace had open, latest first.
  recent(): string[] {
    return this.current()?.recent ?? [];
  }

  close() {
    const entry = this.current();
    if (!entry) return;
    entry.path = null;
    entry.unread = false;
    this.save();
    this.host.changed();
  }

  /// Renders the shown workspace's file, or lets go of it, now that its panel is or is not on screen.
  update(visible: boolean) {
    this.visible = visible;
    const entry = this.current();
    const path = entry?.path ?? null;
    if (visible && entry?.unread) {
      entry.unread = false;
      this.save();
      this.host.changed();
    }
    if (!path || !this.shown) {
      this.clear();
    } else if (!visible) {
      // Out of sight a document stays, but not a video, which would keep the media keys and keep playing.
      if (artifactKind(path) === "video") this.clear();
    } else if ((this.rendered?.ws !== this.shown || this.rendered.path !== path) && !this.load.is(this.shown, path)) {
      this.renderFile(this.shown, path, true).catch(console.error);
    }
    this.schedule();
  }

  /// Forgets workspaces that are gone.
  prune(live: Set<Id>) {
    let changed = false;
    for (const id of this.entries.keys()) {
      if (!live.has(id)) {
        this.entries.delete(id);
        changed = true;
      }
    }
    if (changed) this.save();
  }

  /// Whether the workspace has a file it was sent but nobody has looked at yet.
  unread(ws: Id): boolean {
    return this.entries.get(ws)?.unread ?? false;
  }

  private current(): Entry | undefined {
    return this.shown ? this.entries.get(this.shown) : undefined;
  }

  private entry(ws: Id): Entry {
    let entry = this.entries.get(ws);
    if (!entry) {
      entry = { path: null, unread: false, recent: [] };
      this.entries.set(ws, entry);
    }
    return entry;
  }

  /// Polls the shown file while it and the window are visible, for live reload.
  private schedule() {
    const want = this.visible && !!this.path() && document.visibilityState === "visible";
    if (want && this.poll === undefined) {
      this.poll = window.setInterval(() => this.check().catch(console.error), POLL_MS);
    } else if (!want && this.poll !== undefined) {
      clearInterval(this.poll);
      this.poll = undefined;
    }
  }

  private async check() {
    const ws = this.shown;
    const path = this.current()?.path;
    if (!ws || !path || this.busy || this.rendered?.ws !== ws || this.rendered.path !== path) return;
    const version = await this.version(path);
    if (version !== this.rendered.version && this.current()?.path === path) await this.renderFile(ws, path, false);
  }

  private async version(path: string): Promise<string> {
    try {
      const s = await this.host.stat(path);
      return `${s.size}:${s.modified}`;
    } catch {
      return "missing";
    }
  }

  private clear() {
    for (const media of this.body.querySelectorAll("video")) {
      media.pause();
      media.removeAttribute("src");
      media.load();
    }
    this.body.replaceChildren();
    if (this.blobUrl) URL.revokeObjectURL(this.blobUrl);
    this.blobUrl = null;
    this.rendered = null;
    this.doc = null;
    this.load.end();
  }

  /// Reads and renders `path`; `fresh` is a newly opened file, otherwise a reload that keeps the scroll position.
  private async renderFile(ws: Id, path: string, fresh: boolean) {
    const kind = artifactKind(path);
    const token = ++this.seq;
    this.busy = true;
    this.load.start(ws, path);
    const resumed = this.resume?.path === path ? this.resume.scroll : 0;
    this.resume = null;
    const docScroll = fresh ? resumed : (this.doc?.scroll ?? 0);
    try {
      const version = await this.version(path);
      let node: HTMLElement;
      let url: string | null = null;
      if (version === "missing") {
        node = el("p", { className: "message", textContent: `${path} not found. It shows up here once it exists.` });
      } else if (!kind) {
        node = el("p", { className: "message", textContent: `FTM does not render ${basename(path)}.` });
      } else {
        const bytes = await this.host.read(path);
        if (token !== this.seq) return;
        ({ node, url } = await this.build(kind, path, bytes, docScroll));
      }
      const unwanted = kind === "video" && !this.visible;
      if (token !== this.seq || this.shown !== ws || this.current()?.path !== path || unwanted) {
        if (url) URL.revokeObjectURL(url);
        return;
      }
      const scroll = fresh ? 0 : this.body.scrollTop;
      this.clear();
      this.blobUrl = url;
      this.body.append(node);
      this.rendered = { ws, path, version };
      this.body.scrollTop = scroll;
      if (node.dataset.dir !== undefined) this.doc = { dir: node.dataset.dir, scroll: docScroll };
    } catch (e) {
      if (token !== this.seq) return;
      this.clear();
      this.body.append(el("p", { className: "message error", textContent: String(e) }));
      this.rendered = { ws, path, version: "error" };
    } finally {
      if (token === this.seq) {
        this.busy = false;
        this.load.end();
      }
    }
  }

  /// The node to show, and the Blob URL it holds (revoked once the node is replaced).
  private async build(kind: ArtifactKind, path: string, bytes: Uint8Array, scroll: number): Promise<{ node: HTMLElement; url: string | null }> {
    if (kind === "image" || kind === "video") {
      const url = URL.createObjectURL(new Blob([bytes as BlobPart], { type: mimeType(path) }));
      const media = kind === "image" ? el("img", { alt: basename(path) }) : el("video", { controls: true, preload: "metadata" });
      const box = el("div", { className: `media ${kind}` }, media);
      media.addEventListener("error", () => {
        // Dropped before it was shown, its Blob URL already revoked.
        if (!box.isConnected) return;
        const err = media instanceof HTMLVideoElement ? media.error : null;
        const why = err ? `${err.code} ${err.message}`.trim() : "unknown";
        console.error(`viewer: cannot show ${path}: ${why}`);
        box.replaceChildren(el("p", { className: "message error", textContent: `WebKit cannot show ${basename(path)} (${why}).` }));
      });
      media.src = url;
      return { node: box, url };
    }
    const text = new TextDecoder().decode(bytes);
    const frame = el("iframe", { className: "doc", title: basename(path) });
    if (kind === "html") {
      // Scripts run, but in an opaque origin: no IPC (Tauri injects it into the main frame only and refuses a null
      // Origin), no access to the app's DOM, and the CSP blocks every fetch.
      frame.setAttribute("sandbox", "allow-scripts");
      // Links open in a new window, which the sandbox (no `allow-popups`) refuses, rather than navigating the frame.
      frame.srcdoc = withCsp(text, HTML_CSP, '<base target="_blank">');
      return { node: frame, url: null };
    }
    // Sanitized, and the CSP lets only DOC_SCRIPT run, in an opaque origin like HTML artifacts.
    frame.setAttribute("sandbox", "allow-scripts");
    frame.classList.add("markdown");
    frame.srcdoc = await this.markdownDocument(text, dirname(path), scroll);
    frame.dataset.dir = dirname(path);
    return { node: frame, url: null };
  }

  private async markdownDocument(text: string, dir: string, scroll: number): Promise<string> {
    const html = DOMPurify.sanitize(await marked.parse(text, { gfm: true }), { FORBID_TAGS: ["style", "form"] });
    const doc = new DOMParser().parseFromString(html, "text/html");
    let total = 0;
    for (const img of doc.querySelectorAll("img")) {
      const src = img.getAttribute("src") ?? "";
      if (/^[a-z][\w+.-]*:/i.test(src) || src.startsWith("//")) continue;
      try {
        const path = resolvePath(decodeURI(src.split(/[?#]/)[0]), dir, this.home());
        const bytes = await this.host.read(path);
        if (bytes.length > INLINE_IMAGE_MAX || total + bytes.length > INLINE_TOTAL_MAX) continue;
        total += bytes.length;
        img.setAttribute("src", dataUrl(bytes, mimeType(path)));
      } catch {
        // Left as is: the CSP blocks it and the alt text shows.
      }
    }
    const css = getComputedStyle(document.documentElement);
    const v = (name: string) => css.getPropertyValue(name).trim();
    const style = `
      :root { color-scheme: dark light; }
      body { margin: 0; padding: 16px 20px 40px; background: ${v("--bg")}; color: ${v("--text")};
        font: 14px/1.6 -apple-system, BlinkMacSystemFont, "Segoe UI", Inter, sans-serif; overflow-wrap: break-word; }
      a { color: ${v("--accent")}; }
      h1, h2 { border-bottom: 1px solid ${v("--border")}; padding-bottom: .3em; }
      h1, h2, h3, h4 { color: ${v("--text-strong")}; line-height: 1.25; margin: 1.4em 0 .6em; }
      code, pre { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 12.5px; }
      code { background: ${v("--surface")}; padding: .15em .35em; border-radius: 4px; }
      pre { background: ${v("--surface")}; padding: 10px 12px; border-radius: 6px; overflow-x: auto; }
      pre code { background: none; padding: 0; }
      blockquote { margin: 0; padding: 0 1em; color: ${v("--muted")}; border-left: 3px solid ${v("--border-strong")}; }
      table { border-collapse: collapse; display: block; overflow-x: auto; }
      th, td { border: 1px solid ${v("--border")}; padding: 4px 10px; }
      img { max-width: 100%; }
      hr { border: none; border-top: 1px solid ${v("--border")}; }
    `;
    const n = nonce();
    return `<!doctype html><html data-scroll="${Math.round(scroll)}"><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${markdownCsp(n)}"><style>${style}</style><script nonce="${n}">${DOC_SCRIPT}</script></head><body>${doc.body.innerHTML}</body></html>`;
  }

  /// Messages from the shown markdown frame's DOC_SCRIPT; anything else posting messages is ignored.
  private onFrameMessage(e: MessageEvent) {
    const frame = this.body.querySelector<HTMLIFrameElement>("iframe.markdown");
    const doc = this.doc;
    if (!frame || !doc || e.source !== frame.contentWindow) return;
    const data = e.data as { ftmViewer?: string; y?: unknown; href?: unknown };
    if (data?.ftmViewer === "scroll" && typeof data.y === "number") doc.scroll = data.y;
    if (data?.ftmViewer !== "link" || typeof data.href !== "string") return;
    const href = data.href;
    if (/^[a-z][\w+.-]*:/i.test(href)) {
      this.host.openLink(href);
      return;
    }
    try {
      this.host.openPath(resolvePath(decodeURI(href.split(/[?#]/)[0]), doc.dir, this.home()));
    } catch {
      // A malformed escape: nothing to open.
    }
  }

  private loadState() {
    try {
      const saved = JSON.parse(localStorage.getItem(STATE_KEY) ?? "{}");
      for (const [id, e] of Object.entries(saved as Record<string, Partial<Entry>>)) {
        if (typeof e?.path !== "string" && e?.path !== null) continue;
        this.entries.set(id, {
          path: e.path ?? null,
          unread: !!e.unread,
          recent: Array.isArray(e.recent) ? e.recent.filter((p): p is string => typeof p === "string").slice(0, RECENT_MAX) : [],
        });
      }
    } catch {
      // A corrupt entry only loses the files.
    }
  }

  private save() {
    try {
      localStorage.setItem(STATE_KEY, JSON.stringify(Object.fromEntries(this.entries)));
    } catch {
      // Storage is a convenience.
    }
  }
}
