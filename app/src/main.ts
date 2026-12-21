import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { homeDir } from "@tauri-apps/api/path";
import { getCurrentWebview } from "@tauri-apps/api/webview";
import { readText, writeText } from "@tauri-apps/plugin-clipboard-manager";
import { open } from "@tauri-apps/plugin-dialog";
import { isPermissionGranted, requestPermission, sendNotification } from "@tauri-apps/plugin-notification";
import { FitAddon } from "@xterm/addon-fit";
import { ImageAddon } from "@xterm/addon-image";
import { LigaturesAddon } from "@xterm/addon-ligatures";
import { WebLinksAddon } from "@xterm/addon-web-links";
import { WebglAddon } from "@xterm/addon-webgl";
import { type ILinkProvider, Terminal } from "@xterm/xterm";
import "@xterm/xterm/css/xterm.css";
import {
  chipBackground,
  chromeColors,
  folderSpawnColor,
  pickerColor,
  WORKSPACE_COLORS,
  WORKSPACE_PALETTE,
} from "./colors.ts";
import { artifactKind, fileUrlPath, findPaths, resolvePath, splitLine } from "./artifacts.ts";
import { PanelDrag } from "./drag.ts";
import { dropText } from "./drop.ts";
import { FILTERS, type FilterKey, filterCounts, filterRows } from "./filter.ts";
import { StatusSounds, statusDot, stillFinished } from "./finish.ts";
import { icon, iconButton, type IconName, statusMark } from "./icons.ts";
import { clipboardKey, type OptionAsMeta, optionIsMeta, paneKey } from "./keys.ts";
import { MultipartImages } from "./iterm.ts";
import { KeyLayout, type KeyProtocol, kittyKeyboard } from "./kitty.ts";
import { openableUrl, opensLink } from "./links.ts";
import {
  defaultSort,
  moveItem,
  parseSectionSort,
  reorderWithin,
  type SortMode,
  sameOrder,
  sortRows,
} from "./order.ts";
import { Inbox } from "./inbox.ts";
import { PerfMeter } from "./perf.ts";
import { replyFilter } from "./replies.ts";
import { type MenuItem, Side } from "./side.ts";
import { clampSidebarWidth, SIDEBAR_DEFAULT } from "./sidebar.ts";
import { elapsed, parseSince } from "./since.ts";
import { loadSounds, play, type SoundEntry, type SoundSettings } from "./sounds.ts";
import "./style.css";
import { tabName, Tabs } from "./tabs.ts";
import { type Pr, PrAlerts, PrList } from "./prs.ts";
import { type Task, TaskAlerts, taskNotification } from "./tasks.ts";
import { checkStatus, compareVersions, type UpdateCheck, versionNotice } from "./version.ts";
import { type Stat, Viewer } from "./viewer.ts";
import { ViewerDock } from "./viewer-dock.ts";
import { type AppScroll, type AppWheel, appWheel } from "./wheel.ts";

type Id = string;
type Layout =
  | { type: "pane"; id: Id }
  | { type: "split"; dir: "row" | "column"; ratio: number; first: Layout; second: Layout };
interface Tab {
  id: Id;
  layout: Layout;
}
interface Workspace {
  id: Id;
  parent: Id | null;
  name: string;
  title: string | null;
  auto_title: string | null;
  pinned: boolean;
  /// A name from `WORKSPACE_COLORS` or `#rrggbb`; missing from an ftmd that predates colors.
  color?: string | null;
  /// "unknown" for a kind or status from a newer ftmd than this app knows.
  kind: "terminal" | "agent" | "unknown";
  cwd: string;
  worktree: { repo: string; branch: string } | null;
  status: string;
  /// RFC 3339; missing from an ftmd that predates it.
  status_since?: string | null;
  unseen: boolean;
  background_agents: number;
  tabs: Tab[];
}
interface Folder {
  path: string;
  last_used: number;
  /// For workspaces spawned here: a palette name, `#rrggbb`, `random` or `none`; missing follows the app's setting.
  color?: string | null;
}
type FtmEvent =
  | { event: "workspaces"; workspaces: Workspace[] }
  | { event: "folders"; folders: Folder[]; order?: string[] }
  | { event: "output"; pane: Id; data: string; reset: boolean }
  | { event: "update_blocked"; version: string | null; reason: string }
  | { event: "show"; workspace: Id; path: string }
  | { event: "tasks"; tasks: Task[] }
  | { event: "prs"; prs: Pr[] };

interface PaneView {
  term: Terminal;
  fit: FitAddon;
  ligatures?: LigaturesAddon;
  kitty: KeyProtocol;
  wheel: AppWheel;
  images: MultipartImages;
  /// What the program last named its terminal. ftmd replays only recent output, so after a restart it can be missing
  /// until the program sets it again.
  title: string;
  /// Replays of the daemon's buffer in flight; queries in them (DA, DSR, kitty's `CSI ? u`) were answered long ago,
  /// so nothing xterm sends meanwhile reaches the pane.
  replaying: number;
  el: HTMLElement;
  cols: number;
  rows: number;
}

const isMac = navigator.userAgent.includes("Mac");

const report = (message: string) => {
  invoke("log", { message }).catch(() => {});
};
const perf = new PerfMeter(performance.now());
const HEARTBEAT_MS = 250;
let beat = performance.now();
setInterval(() => {
  const now = performance.now();
  // A hidden or occluded window's timers are throttled, and a sleeping Mac stops them; neither is the page stalling.
  const late = now - beat - HEARTBEAT_MS;
  if (document.visibilityState === "visible" && late < 60_000) perf.stall(late);
  beat = now;
  const line = perf.take(now);
  if (line) invoke("log_perf", { message: line }).catch(() => {});
}, HEARTBEAT_MS);

const consoleError = console.error.bind(console);
console.error = (...args: unknown[]) => {
  consoleError(...args);
  report(args.map((a) => (a instanceof Error ? `${a.message}\n${a.stack}` : String(a))).join(" "));
};
window.addEventListener("error", (e) => report(`${e.message} at ${e.filename}:${e.lineno}`));
window.addEventListener("unhandledrejection", (e) => report(`unhandled rejection: ${e.reason?.stack ?? e.reason}`));
/// A Cmd+clicked link in a pane: web and mail links go to the OS, `file:` links to the viewer or VS Code.
function activateLink(pane: Id, e: MouseEvent, text: string) {
  if (!opensLink(e, isMac)) return;
  const file = fileUrlPath(text);
  if (file) {
    e.preventDefault();
    openPath(workspaceOf(pane)?.id, file);
    return;
  }
  const url = openableUrl(text);
  if (!url) return;
  e.preventDefault();
  invoke("open_url", { url }).catch(console.error);
}

/// Rendered kinds (markdown, HTML, images, video) open in the workspace's viewer, anything else in VS Code.
function openPath(ws: Id | undefined, path: string, line?: number) {
  if (ws && artifactKind(path)) {
    viewer.open(ws, path);
    return;
  }
  invoke("open_file", { path, line: line ?? null }).catch((e) => notice("open-file", String(e), "error"));
}

const workspaceOf = (pane: Id) => workspaces.find((w) => w.tabs.some((t) => panesOf(t.layout).includes(pane)));

const statCache = new Map<string, { ok: boolean; at: number }>();
/// Whether `path` is a file, remembered briefly: hovering a line asks for every path-like run in it.
async function isFile(path: string): Promise<boolean> {
  const cached = statCache.get(path);
  if (cached && Date.now() - cached.at < 3000) return cached.ok;
  const ok = await invoke<Stat>("artifact_stat", { path }).then(
    () => true,
    () => false,
  );
  if (statCache.size > 500) statCache.clear();
  statCache.set(path, { ok, at: Date.now() });
  return ok;
}

/// Paths printed as plain text (`docs/plan.md`, `src/a.rs:12`), relative to the workspace folder, link when the file
/// exists. Cell columns are counted per cell, since wide characters take two.
function pathLinks(term: Terminal, pane: Id): ILinkProvider {
  return {
    provideLinks(y, callback) {
      const line = term.buffer.active.getLine(y - 1);
      const ws = workspaceOf(pane);
      if (!line || !ws) return callback(undefined);
      const columns: number[] = [];
      let text = "";
      for (let x = 0; x < line.length; x++) {
        const cell = line.getCell(x);
        if (!cell || cell.getWidth() === 0) continue;
        const chars = cell.getChars() || " ";
        for (let i = 0; i < chars.length; i++) columns.push(x);
        text += chars;
      }
      const runs = findPaths(text);
      if (!runs.length) return callback(undefined);
      Promise.all(
        runs.map(async (run) => {
          const { path, line: at } = splitLine(run.text);
          const abs = resolvePath(path, ws.cwd, home);
          return (await isFile(abs)) ? { run, abs, at } : undefined;
        }),
      ).then((found) => {
        const links = found.flatMap((f) =>
          f
            ? [
                {
                  range: { start: { x: columns[f.run.start] + 1, y }, end: { x: columns[f.run.end - 1] + 1, y } },
                  text: f.run.text,
                  activate: (e: MouseEvent) => {
                    if (opensLink(e, isMac)) openPath(ws.id, f.abs, f.at);
                  },
                },
              ]
            : [],
        );
        callback(links.length ? links : undefined);
      }, () => callback(undefined));
    },
  };
}

const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;

let workspaces: Workspace[] = [];
/// Most recently used first.
let folders: Folder[] = [];
/// The sidebar's order, rearranged by dragging; empty from an ftmd that predates it.
let folderOrder: string[] = [];
let selected: Id | null = null;
/// Restored from the last run once the daemon's tree arrives; ftmd keeps the sessions, this keeps where you were.
let restoredUi = false;
let focused: Id | null = null;
let pendingFocus: Id | null = null;
let shownLayout = "";
/// The workspace whose name is being edited; the sidebar is not rebuilt meanwhile, so the input survives tree updates.
let editing: Id | null = null;
const activeTab = new Map<Id, Id>();
const views = new Map<Id, PaneView>();

// biome-ignore lint/suspicious/noExplicitAny: ftmd responses are untyped JSON whose shape depends on the op
const request = (req: object): Promise<any> => invoke("request", { request: req });
const send = (req: object) => {
  invoke("send", { request: req }).catch(console.error);
};

function encode(text: string): string {
  let bin = "";
  for (const b of new TextEncoder().encode(text)) bin += String.fromCharCode(b);
  return btoa(bin);
}

function decode(data: string): Uint8Array {
  const bin = atob(data);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function panesOf(layout: Layout): Id[] {
  return layout.type === "pane" ? [layout.id] : [...panesOf(layout.first), ...panesOf(layout.second)];
}

/// Terminals live in a hidden parking element while their tab is not shown, so they keep scrollback and state.
function view(pane: Id): PaneView {
  const existing = views.get(pane);
  if (existing) return existing;
  const el = document.createElement("div");
  el.className = "term";
  $("parking").appendChild(el);
  const term = new Terminal({
    fontFamily: cssFamily(settings.font_family),
    fontSize: settings.font_size,
    lineHeight: settings.line_height,
    scrollback: 10000,
    theme: xtermTheme,
    allowProposedApi: true,
    // OSC 8 hyperlinks; mailto: and the rest still go through openableUrl's allowlist.
    linkHandler: {
      activate: (e, text) => activateLink(pane, e, text),
      hover: (_e, text) => {
        if (term.element) term.element.title = text;
      },
      leave: () => term.element?.removeAttribute("title"),
      allowNonHttpProtocols: true,
    },
  });
  const fit = new FitAddon();
  term.loadAddon(fit);
  term.loadAddon(new WebLinksAddon((e, uri) => activateLink(pane, e, uri)));
  term.registerLinkProvider(pathLinks(term, pane));
  term.open(el);
  // WebKitGTK without its DMA-BUF renderer (forced on in main.rs) leaves a WebGL canvas unpainted until something
  // else repaints the page, so output shows up one keystroke late; the DOM renderer has no such lag.
  if (!navigator.userAgent.includes("Linux")) {
    try {
      const gl = new WebglAddon();
      gl.onContextLoss(() => {
        perf.contextLost();
        gl.dispose();
      });
      term.loadAddon(gl);
    } catch (e) {
      console.warn("webgl unavailable, using the DOM renderer", e);
    }
  }
  // Sixel and iTerm2 inline images (imgcat, chafa, timg, viu). A replay redraws them, and the storage keeps every copy
  // until it is full, so each pane gets a small share rather than the addon's 128 MB.
  term.loadAddon(new ImageAddon({ storageLimit: 16, pixelLimit: 8 << 20 }));
  const input = (data: string) => send({ op: "input", pane, data });
  const replies = replyFilter(() => v.replaying > 0);
  term.onData((d) => {
    if (replies.keep(d)) input(encode(d));
  });
  term.onBinary((d) => input(btoa(d)));
  const kitty = kittyKeyboard(term, (d) => {
    if (!v.replaying) input(encode(d));
  });
  const wheel = appWheel(term, () => settings.app_scroll, (d) => input(encode(d)));
  term.attachCustomKeyEventHandler((e) => {
    replies.key();
    const clip = clipboardKey(e, isMac);
    if (clip) {
      e.preventDefault();
      if (clip === "paste") readText().then((text) => text && term.paste(text), console.error);
      else if (term.hasSelection()) writeText(term.getSelection()).catch(console.error);
      return false;
    }
    const altIsMeta = !isMac || optionIsMeta(settings.option_as_meta, optionsDown);
    if (isMac && e.type === "keydown") term.options.macOptionIsMeta = altIsMeta;
    const seq = paneKey(e, { mac: isMac, altIsMeta, kitty, layout });
    if (seq === undefined) return true;
    e.preventDefault();
    term.input(seq);
    return false;
  });
  // xterm already turns off autocorrect, autocapitalize and spellcheck; macOS inline predictions also need these.
  term.textarea?.setAttribute("writingsuggestions", "false");
  term.textarea?.setAttribute("autocomplete", "off");
  term.textarea?.addEventListener("focus", () => setFocus(pane));
  const v: PaneView = { term, fit, kitty, wheel, images: new MultipartImages(), title: "", replaying: 0, el, cols: 0, rows: 0 };
  term.onTitleChange((title) => {
    v.title = title;
    nameTabs();
  });
  setLigatures(v);
  views.set(pane, v);
  return v;
}

interface ThemeColors {
  name: string;
  background: string;
  foreground: string;
  cursor: string;
  cursor_text: string;
  selection_background: string;
  selection_foreground: string | null;
  palette: string[];
}

interface ThemeSettings {
  name: string;
  follow_system: boolean;
  dark: string;
  light: string;
}

let themeSettings: ThemeSettings = { name: "Supacode Dark", follow_system: false, dark: "Supacode Dark", light: "Supacode Light" };
let themes: Promise<(ThemeColors & { source: string })[]> | null = null;
const loadThemes = () => (themes ??= invoke<(ThemeColors & { source: string })[]>("list_themes"));
let xtermTheme: Record<string, string> = { background: "#1e1e1e", foreground: "#ffffff" };

const systemDark = window.matchMedia("(prefers-color-scheme: dark)");
/// The theme name the settings call for right now, following the system appearance if asked to.
const wantedTheme = (t: ThemeSettings) => (t.follow_system ? (systemDark.matches ? t.dark : t.light) : t.name);

/// Terminal colors from the theme; the app's chrome derived from its background, foreground and palette.
function applyTheme(t: ThemeColors) {
  const p = t.palette;
  xtermTheme = {
    background: t.background,
    foreground: t.foreground,
    cursor: t.cursor,
    cursorAccent: t.cursor_text,
    selectionBackground: t.selection_background,
    ...(t.selection_foreground ? { selectionForeground: t.selection_foreground } : {}),
    black: p[0], red: p[1], green: p[2], yellow: p[3], blue: p[4], magenta: p[5], cyan: p[6], white: p[7],
    brightBlack: p[8], brightRed: p[9], brightGreen: p[10], brightYellow: p[11],
    brightBlue: p[12], brightMagenta: p[13], brightCyan: p[14], brightWhite: p[15],
  };
  for (const v of views.values()) v.term.options.theme = xtermTheme;

  const { vars, dark } = chromeColors(t.background, t.foreground, p);
  for (const [k, v] of Object.entries(vars)) document.documentElement.style.setProperty(k, v);
  document.documentElement.style.colorScheme = dark ? "dark" : "light";
}

/// Applies the named theme, falling back to the default when it is missing (e.g. a removed user file).
async function applyThemeNamed(name: string) {
  const list = await loadThemes();
  const theme =
    list.find((t) => t.name.toLowerCase() === name.toLowerCase()) ??
    list.find((t) => t.name === "Supacode Dark") ??
    list[0];
  if (theme) applyTheme(theme);
}

systemDark.addEventListener("change", () => {
  if (themeSettings.follow_system) applyThemeNamed(wantedTheme(themeSettings)).catch(console.error);
});

interface TerminalSettings {
  font_family: string;
  font_size: number;
  ligatures: boolean;
  line_height: number;
  option_as_meta: OptionAsMeta;
  app_scroll: AppScroll;
}

let settings: TerminalSettings = {
  font_family: 'Menlo, "DejaVu Sans Mono", monospace',
  font_size: 13,
  ligatures: false,
  line_height: 1,
  option_as_meta: "both",
  app_scroll: "rows",
};

/// Which Option keys are down, for Option as Meta on one side only; key events only say that some Alt is held.
const optionsDown = new Set<string>();
/// Learned from every key typed anywhere in the window.
const layout = new KeyLayout();
for (const type of ["keydown", "keyup"] as const)
  window.addEventListener(
    type,
    (e) => {
      if (e.code === "AltLeft" || e.code === "AltRight") optionsDown[type === "keydown" ? "add" : "delete"](e.code);
      layout.learn(e);
    },
    true,
  );
window.addEventListener("blur", () => optionsDown.clear());

/// A bare family name gets quoted and a monospace fallback; a CSS list is used as written.
const cssFamily = (family: string) => (/[,"']/.test(family) ? family : `"${family.trim()}", Menlo, monospace`);

/// WebKit has no font access API, so the addon cannot read the font's own ligature table; it joins a list of common
/// sequences (=>, !=, ->, === ...) instead, and the renderer then draws each joined run with the font's glyphs.
function setLigatures(v: PaneView) {
  if (settings.ligatures && !v.ligatures) {
    try {
      const addon = new LigaturesAddon();
      v.term.loadAddon(addon);
      v.ligatures = addon;
    } catch (e) {
      console.error("ligatures unavailable", e);
    }
  } else if (!settings.ligatures && v.ligatures) {
    v.ligatures.dispose();
    v.ligatures = undefined;
  }
}

async function applySettings() {
  await document.fonts.load(`${settings.font_size}px ${cssFamily(settings.font_family)}`).catch(() => {});
  for (const v of views.values()) {
    v.term.options.fontFamily = cssFamily(settings.font_family);
    v.term.options.fontSize = settings.font_size;
    v.term.options.lineHeight = settings.line_height;
    setLigatures(v);
    v.term.clearTextureAtlas();
    v.cols = 0;
  }
  requestAnimationFrame(fitVisible);
}


interface FontFamily {
  name: string;
  monospace: boolean;
}

let fontList: Promise<FontFamily[]> | null = null;

let soundSettings: SoundSettings = { needs_input: "Clink", completed: "Done", volume: 0.7, wait_for_subagents: false };

type Channel = "stable" | "nightly";
/// Unset (`null`) means automatic: check only on a pacman install, on this build's own channel.
interface UpdateSettings {
  check: boolean | null;
  channel: Channel | null;
}
let updateSettings: UpdateSettings = { check: null, channel: null };

/// `folder_color` is what a folder without its own color gives new workspaces, as `Folder.color` takes it; empty is none.
interface WorkspaceSettings {
  folder_color: string;
}
let workspaceSettings: WorkspaceSettings = { folder_color: "" };
/// `[notifications] enabled` and `[tasks] enabled`; both on unless config.toml says otherwise.
let notificationsEnabled = true;
let tasksEnabled = true;
/// `[prs] enabled`, which only config.toml sets; off hides the PRs panel and badges.
let prsEnabled = true;

const playSound = (name: string, volume = soundSettings.volume) => {
  play(name, volume).catch((err) => console.error(`playing ${name}`, err));
};

/// A searchable list of installed families (monospace first, the rest behind "Show all fonts"), each drawn in its own
/// font, with "Custom…" for a CSS font stack, and a preview line that shows ligatures on or off.
function setupSettingsDialog() {
  const dialog = $<HTMLDialogElement>("settings");
  const form = $<HTMLFormElement>("settings-form");
  const field = (name: string) => form.elements.namedItem(name) as HTMLInputElement;
  const custom = $<HTMLInputElement>("font-custom");
  const search = $<HTMLInputElement>("font-search");
  const showAll = $<HTMLInputElement>("font-all");
  let fonts: FontFamily[] = [];
  let family = settings.font_family;
  let customMode = false;

  const folderColor = $<HTMLSelectElement>("folder-color");
  const folderColorCustom = $<HTMLInputElement>("folder-color-custom");
  folderColor.append(
    ...[
      ["", "None"],
      ...WORKSPACE_COLORS.map((c) => [c, c[0].toUpperCase() + c.slice(1)]),
      ["random", "Random"],
      ["custom", "Custom…"],
    ].map(([value, label]) => new Option(label, value)),
  );
  folderColor.onchange = () => {
    folderColorCustom.hidden = folderColor.value !== "custom";
  };

  // The open tab outlives the dialog, so settings reopens where it was left.
  const tabButtons = [...document.querySelectorAll<HTMLButtonElement>("#settings-tabs [role=tab]")];
  const panels = tabButtons.map((t) => $(t.getAttribute("aria-controls") ?? ""));
  // Hidden lists cannot scroll to their pick, so it is done when the tab shows.
  const revealChosen = (id: string) =>
    panels[tabButtons.findIndex((t) => t.id === id)]
      ?.querySelector("#font-list .chosen:not(.custom), #theme-list .chosen")
      ?.scrollIntoView({ block: "nearest" });
  const tabs = new Tabs(tabButtons, panels, revealChosen);
  for (const t of tabButtons) t.onclick = () => tabs.select(t.id);
  $("settings-tabs").onkeydown = (e) => {
    if (tabs.key(e.key)) e.preventDefault();
  };

  const isStack = (f: string) => /[,"']/.test(f);
  const chosen = () => (customMode ? custom.value.trim() : family);

  const preview = () => {
    const p = $("font-preview");
    p.style.fontFamily = cssFamily(chosen() || settings.font_family);
    p.style.fontSize = `${Number(field("font_size").value) || settings.font_size}px`;
    p.style.lineHeight = String(Number(field("line_height").value) || 1);
    p.style.fontVariantLigatures = field("ligatures").checked ? "normal" : "none";
    p.style.fontFeatureSettings = field("ligatures").checked ? '"calt" 1, "liga" 1' : '"calt" 0, "liga" 0';
    $("line-height-value").textContent = Number(field("line_height").value).toFixed(2);
    // Only a custom stack can name a font that is not installed: picks come from list_fonts. Its first family is
    // checked against that list, since WebKit's own font checks are unreliable for system fonts.
    const first = chosen().split(",")[0].trim().replace(/^["']|["']$/g, "");
    const generic = /^(monospace|serif|sans-serif|ui-monospace|system-ui|cursive|fantasy)$/i.test(first);
    const known = fonts.some((f) => f.name.toLowerCase() === first.toLowerCase());
    $("font-hint").textContent =
      customMode && first && !generic && fonts.length && !known ? `"${first}" is not an installed font; the next one in the stack will be used.` : "";
  };

  const renderList = () => {
    const query = search.value.trim().toLowerCase();
    const matches = fonts.filter((f) => !query || f.name.toLowerCase().includes(query));
    const mono = matches.filter((f) => f.monospace);
    const rest = showAll.checked || query ? matches.filter((f) => !f.monospace) : [];
    const option = (f: FontFamily) => {
      const b = document.createElement("button");
      b.type = "button";
      b.textContent = f.name;
      b.title = f.name;
      b.style.fontFamily = `"${f.name}", monospace`;
      b.className = !customMode && f.name === family ? "chosen" : "";
      b.onclick = () => {
        customMode = false;
        family = f.name;
        custom.hidden = true;
        renderList();
        preview();
      };
      return b;
    };
    const group = (label: string) => {
      const g = document.createElement("div");
      g.className = "group";
      g.textContent = label;
      return g;
    };
    const customOption = document.createElement("button");
    customOption.type = "button";
    customOption.className = "custom" + (customMode ? " chosen" : "");
    customOption.textContent = "Custom… (a CSS font stack)";
    customOption.onclick = () => {
      customMode = true;
      custom.hidden = false;
      if (!custom.value) custom.value = family;
      custom.focus();
      renderList();
      preview();
    };
    const items: HTMLElement[] = [customOption];
    if (mono.length) items.push(group("Monospace"), ...mono.map(option));
    if (rest.length) items.push(group("Other fonts"), ...rest.map(option));
    if (!mono.length && !rest.length) {
      const none = document.createElement("p");
      none.className = "hint";
      none.textContent = fonts.length ? "No matching fonts" : "No fonts found";
      items.push(none);
    }
    $("font-list").replaceChildren(...items);
    $("font-list").querySelector(".chosen:not(.custom)")?.scrollIntoView({ block: "nearest" });
  };

  search.oninput = renderList;
  showAll.onchange = renderList;
  custom.oninput = preview;
  for (const name of ["font_size", "line_height", "ligatures"]) field(name).addEventListener("input", preview);
  form.querySelectorAll<HTMLButtonElement>(".stepper button").forEach((b) => {
    b.onclick = () => {
      const input = field("font_size");
      const next = (Number(input.value) || settings.font_size) + Number(b.dataset.step);
      input.value = String(Math.min(Number(input.max), Math.max(Number(input.min), next)));
      preview();
    };
  });

  // Theme: a draft that previews live, saved with the rest or reverted on cancel.
  let draft: ThemeSettings = { ...themeSettings };
  let slot: "dark" | "light" = "dark";
  let saved = false;
  let themeList: (ThemeColors & { source: string })[] = [];
  const themeSearch = $<HTMLInputElement>("theme-search");
  const follow = $<HTMLInputElement>("theme-follow");
  const target = () => (draft.follow_system ? draft[slot] : draft.name);
  const swatches = (t: ThemeColors) => {
    const s = document.createElement("span");
    s.className = "swatches";
    for (const c of t.palette.slice(0, 8)) {
      const i = document.createElement("i");
      i.style.background = c;
      s.append(i);
    }
    return s;
  };
  // What Save will apply, drawn in the theme's own colors once the list has loaded.
  const chip = (name: string) => {
    const c = document.createElement("span");
    c.className = "theme-chip";
    const label = document.createElement("span");
    label.textContent = name;
    c.append(label);
    const t = themeList.find((x) => x.name === name);
    if (t) {
      c.style.background = t.background;
      c.style.color = t.foreground;
      c.append(swatches(t));
    }
    return c;
  };
  const renderThemes = () => {
    $("theme-current").hidden = draft.follow_system;
    $("theme-slots").hidden = !draft.follow_system;
    $("theme-current-name").replaceChildren(chip(draft.name));
    $("theme-dark").replaceChildren(chip(draft.dark));
    $("theme-light").replaceChildren(chip(draft.light));
    document.querySelectorAll<HTMLButtonElement>("#theme-slots button").forEach((b) => {
      b.classList.toggle("active", b.dataset.slot === slot);
    });
    const query = themeSearch.value.trim().toLowerCase();
    const shown = themeList.filter((t) => !query || t.name.toLowerCase().includes(query));
    $("theme-count").textContent = themeList.length ? `${shown.length} of ${themeList.length}` : "";
    const items: HTMLElement[] = [];
    const labels: Record<string, string> = { builtin: "Built-in", user: "Yours (~/.config/ftm/themes)", system: "From other apps" };
    let group = "";
    for (const t of shown) {
      if (t.source !== group) {
        group = t.source;
        const g = document.createElement("div");
        g.className = "group";
        g.textContent = labels[group] ?? group;
        items.push(g);
      }
      const b = document.createElement("button");
      b.type = "button";
      b.className = t.name === target() ? "chosen" : "";
      b.style.background = t.background;
      b.style.color = t.foreground;
      const name = document.createElement("span");
      name.className = "theme-name";
      name.textContent = t.name;
      b.append(name, swatches(t));
      b.onclick = () => {
        if (draft.follow_system) draft[slot] = t.name;
        else draft.name = t.name;
        applyTheme(t);
        renderThemes();
      };
      items.push(b);
    }
    if (!items.length) {
      const none = document.createElement("p");
      none.className = "hint";
      none.textContent = themeList.length ? "No matching themes" : "Loading themes…";
      items.push(none);
    }
    $("theme-list").replaceChildren(...items);
  };
  themeSearch.oninput = renderThemes;
  follow.onchange = () => {
    draft.follow_system = follow.checked;
    slot = systemDark.matches ? "dark" : "light";
    applyThemeNamed(wantedTheme(draft)).catch(console.error);
    renderThemes();
  };
  document.querySelectorAll<HTMLButtonElement>("#theme-slots button").forEach((b) => {
    b.onclick = () => {
      slot = b.dataset.slot as "dark" | "light";
      applyThemeNamed(draft[slot]).catch(console.error);
      renderThemes();
    };
  });
  dialog.addEventListener("close", () => {
    if (!saved) applyThemeNamed(wantedTheme(themeSettings)).catch(console.error);
  });

  // Sounds: a draft saved with the rest; picking one plays it.
  let soundDraft: SoundSettings = { ...soundSettings };
  let soundList: SoundEntry[] = [];
  const events = ["needs_input", "completed"] as const;
  const volume = $<HTMLInputElement>("sound-volume");
  const renderSounds = () => {
    const labels: Record<string, string> = { builtin: "Built-in", user: "Yours (~/.config/ftm/sounds)", system: "System" };
    for (const event of events) {
      const select = $<HTMLSelectElement>(`sound-${event}`);
      const option = (value: string, label: string) => {
        const o = document.createElement("option");
        o.value = value;
        o.textContent = label;
        return o;
      };
      const items: HTMLElement[] = [option("", "None")];
      for (const source of ["builtin", "user", "system"]) {
        const sounds = soundList.filter((s) => s.source === source);
        if (!sounds.length) continue;
        const group = document.createElement("optgroup");
        group.label = labels[source];
        group.append(...sounds.map((s) => option(s.name, s.name)));
        items.push(group);
      }
      const current = soundDraft[event];
      if (current && !soundList.some((s) => s.name.toLowerCase() === current.toLowerCase())) {
        items.push(option(current, soundList.length ? `${current} (not found)` : current));
      }
      select.replaceChildren(...items);
      select.value = soundList.find((s) => s.name.toLowerCase() === current.toLowerCase())?.name ?? current;
    }
    volume.value = String(soundDraft.volume);
    $<HTMLInputElement>("sound-wait-subagents").checked = soundDraft.wait_for_subagents;
    $("sound-volume-value").textContent = `${Math.round(soundDraft.volume * 100)}%`;
  };
  for (const event of events) {
    $<HTMLSelectElement>(`sound-${event}`).onchange = (e) => {
      soundDraft[event] = (e.target as HTMLSelectElement).value;
      playSound(soundDraft[event], soundDraft.volume);
    };
  }
  form.querySelectorAll<HTMLButtonElement>("[data-preview]").forEach((b) => {
    b.onclick = () => playSound(soundDraft[b.dataset.preview as (typeof events)[number]], soundDraft.volume);
  });
  volume.oninput = () => {
    soundDraft.volume = Number(volume.value);
    $("sound-volume-value").textContent = `${Math.round(soundDraft.volume * 100)}%`;
  };
  $<HTMLInputElement>("sound-wait-subagents").onchange = (e) => {
    soundDraft.wait_for_subagents = (e.target as HTMLInputElement).checked;
  };

  $("open-settings").onclick = () => {
    saved = false;
    draft = { ...themeSettings };
    slot = systemDark.matches ? "dark" : "light";
    follow.checked = draft.follow_system;
    themeSearch.value = "";
    renderThemes();
    loadThemes()
      .then((list) => {
        themeList = list;
        renderThemes();
        $("theme-list").querySelector(".chosen")?.scrollIntoView({ block: "center" });
      })
      .catch((err) => console.error("listing themes", err));
    soundDraft = { ...soundSettings };
    renderSounds();
    loadSounds()
      .then((list) => {
        soundList = list;
        renderSounds();
      })
      .catch((err) => console.error("listing sounds", err));
    family = settings.font_family;
    customMode = isStack(family);
    custom.hidden = !customMode;
    custom.value = customMode ? family : "";
    search.value = "";
    field("font_size").value = String(settings.font_size);
    field("line_height").value = String(settings.line_height);
    field("ligatures").checked = settings.ligatures;
    $("keyboard-settings").hidden = !isMac;
    panels.forEach((p, i) => {
      tabs.setHidden(tabButtons[i].id, !p.querySelector(":scope > :not([hidden])"));
    });
    tabs.select(tabs.current);
    $<HTMLSelectElement>("option-as-meta").value = settings.option_as_meta;
    $<HTMLSelectElement>("app-scroll").value = settings.app_scroll;
    $<HTMLSelectElement>("update-check").value = updateSettings.check === null ? "" : String(updateSettings.check);
    $<HTMLSelectElement>("update-channel").value = updateSettings.channel ?? "";
    renderUpdateStatus();
    const hex = workspaceSettings.folder_color.startsWith("#");
    folderColor.value = hex ? "custom" : workspaceSettings.folder_color;
    folderColorCustom.value = pickerColor(workspaceSettings.folder_color);
    folderColorCustom.hidden = !hex;
    $<HTMLInputElement>("notifications-enabled").checked = notificationsEnabled;
    $<HTMLInputElement>("tasks-enabled").checked = tasksEnabled;
    $("settings-error").textContent = "";
    preview();
    dialog.showModal();
    fontList ??= invoke<FontFamily[]>("list_fonts");
    fontList
      .then((list) => {
        fonts = list;
        preview();
        // A saved family that is not monospace (or not found) would otherwise be hidden.
        if (!customMode && !list.some((f) => f.name === family && f.monospace)) showAll.checked = true;
        renderList();
      })
      .catch((err) => {
        console.error("listing fonts", err);
        $("font-list").textContent = "Could not list fonts; use Custom…";
      });
  };

  $("save-settings").onclick = async (e) => {
    e.preventDefault();
    // Save skips the form's own validation, which would also refuse sizes off the stepper's half-point grid.
    const invalid = [...form.elements].find(
      (el): el is HTMLInputElement => el instanceof HTMLInputElement && !el.validity.valid && !el.validity.stepMismatch,
    );
    if (invalid) {
      const tab = tabs.tabOf(invalid.closest<HTMLElement>("[role=tabpanel]") as HTMLElement);
      if (tab) tabs.select(tab);
      const label = invalid.closest(".field")?.querySelector(":scope > span")?.textContent;
      $("settings-error").textContent = label ? `${label}: ${invalid.validationMessage}` : invalid.validationMessage;
      invalid.focus();
      return;
    }
    const next: TerminalSettings = {
      font_family: chosen() || settings.font_family,
      font_size: Number(field("font_size").value) || settings.font_size,
      line_height: Number(field("line_height").value) || settings.line_height,
      ligatures: field("ligatures").checked,
      option_as_meta: $<HTMLSelectElement>("option-as-meta").value as OptionAsMeta,
      app_scroll: $<HTMLSelectElement>("app-scroll").value as AppScroll,
    };
    const check = $<HTMLSelectElement>("update-check").value;
    const updates: UpdateSettings = {
      check: check === "" ? null : check === "true",
      channel: ($<HTMLSelectElement>("update-channel").value || null) as Channel | null,
    };
    const workspacesNext: WorkspaceSettings = {
      folder_color: folderColor.value === "custom" ? folderColorCustom.value : folderColor.value,
    };
    const notificationsNext = $<HTMLInputElement>("notifications-enabled").checked;
    const tasksNext = $<HTMLInputElement>("tasks-enabled").checked;
    try {
      await invoke("save_settings", {
        settings: {
          terminal: next,
          theme: draft,
          sounds: soundDraft,
          updates,
          workspaces: workspacesNext,
          notifications: { enabled: notificationsNext },
          tasks: { enabled: tasksNext },
        },
      });
      notificationsEnabled = notificationsNext;
      if (tasksNext !== tasksEnabled) {
        tasksEnabled = tasksNext;
        side.render();
        renderSidebar();
      }
      const recheck = updates.check !== updateSettings.check || updates.channel !== updateSettings.channel;
      updateSettings = updates;
      if (recheck) checkForRelease().catch(console.error);
      settings = next;
      themeSettings = { ...draft };
      soundSettings = { ...soundDraft };
      workspaceSettings = workspacesNext;
      saved = true;
      dialog.close();
      await applySettings();
    } catch (err) {
      $("settings-error").textContent = String(err);
    }
  };
}

function selectedWorkspace(): Workspace | undefined {
  return workspaces.find((w) => w.id === selected);
}

function currentTab(): Tab | undefined {
  const ws = selectedWorkspace();
  if (!ws) return undefined;
  return ws.tabs.find((t) => t.id === activeTab.get(ws.id)) ?? ws.tabs[0];
}

function setFocus(pane: Id) {
  focused = pane;
  document.querySelectorAll(".slot").forEach((s) => {
    s.classList.toggle("focused", (s as HTMLElement).dataset.pane === pane);
  });
}

/// Panes in some layout. Output can trail a pane's removal, and a view made for it then would never be disposed.
let live = new Set<Id>();

function onWorkspaces(list: Workspace[]) {
  perf.workspaces();
  onStatusChanges(list);
  workspaces = list;
  live = new Set(list.flatMap((w) => w.tabs.flatMap((t) => panesOf(t.layout))));
  for (const [id, v] of views) {
    if (!live.has(id)) {
      v.term.dispose();
      v.el.remove();
      views.delete(id);
    }
  }
  if (list.length) viewer.prune(new Set(list.map((w) => w.id)));
  if (!restoredUi) {
    restoredUi = true;
    restoreUi(list);
  }
  refreshGit(list.map((w) => w.cwd).filter((cwd) => !gitInfo.has(cwd))).catch(console.error);
  if (!list.some((w) => w.id === selected)) selected = list[0]?.id ?? null;
  claimPendingFocus();
  render();
}

const UI_KEY = "ftm.ui";

function saveUi() {
  try {
    localStorage.setItem(UI_KEY, JSON.stringify({ selected, activeTab: [...activeTab], fileTabs: [...fileTabs] }));
  } catch {
    // Storage is a convenience; losing it only loses the selection.
  }
}

function restoreUi(list: Workspace[]) {
  try {
    const saved = JSON.parse(localStorage.getItem(UI_KEY) ?? "null");
    if (!saved) return;
    if (list.some((w) => w.id === saved.selected)) selected = saved.selected;
    for (const [ws, tab] of saved.activeTab ?? []) activeTab.set(ws, tab);
    for (const ws of saved.fileTabs ?? []) if (list.some((w) => w.id === ws)) fileTabs.add(ws);
  } catch {
    // Ignore a corrupt or missing entry.
  }
}

/// A new tab or split's pane can show up in the tree before or after its request returns; whichever is second focuses it.
function claimPendingFocus() {
  const target = pendingFocus;
  if (!target) return;
  for (const ws of workspaces) {
    const tab = ws.tabs.find((t) => panesOf(t.layout).includes(target));
    if (tab) {
      selected = ws.id;
      activeTab.set(ws.id, tab.id);
      fileTabs.delete(ws.id);
      focused = target;
      pendingFocus = null;
      return;
    }
  }
}

/// Looking at a workspace (selected, window focused) clears its finished-but-unseen mark.
const seenPending = new Set<Id>();
function markSelectedSeen() {
  for (const id of seenPending) if (!workspaces.some((w) => w.id === id && w.unseen)) seenPending.delete(id);
  const ws = selectedWorkspace();
  if (!ws?.unseen || !document.hasFocus() || seenPending.has(ws.id)) return;
  seenPending.add(ws.id);
  request({ op: "mark_seen", id: ws.id }).catch((err) => {
    seenPending.delete(ws.id);
    console.error(err);
  });
}

function render() {
  saveUi();
  markSelectedSeen();
  // Before the sidebar: looking at a file clears its workspace's badge.
  viewer.show(selected);
  side.render();
  dock.render();
  renderSidebar();
  renderTabs();
  renderPanes();
}

const displayName = (ws: Workspace) => ws.title ?? ws.auto_title ?? ws.name;

const COLLAPSED_KEY = "ftm.collapsed";
const collapsed = new Set<string>(
  (() => {
    try {
      return JSON.parse(localStorage.getItem(COLLAPSED_KEY) ?? "[]");
    } catch {
      return [];
    }
  })(),
);

function toggleSection(key: string) {
  if (!collapsed.delete(key)) collapsed.add(key);
  try {
    localStorage.setItem(COLLAPSED_KEY, JSON.stringify([...collapsed]));
  } catch {
    // Only the collapsed state is lost.
  }
  renderSidebar();
}

const SORT_KEY = "ftm.sectionSort";
/// Each section's sort, by section key; a section that is not listed has its `defaultSort`.
const sectionSort: Record<string, SortMode> = (() => {
  try {
    return parseSectionSort(localStorage.getItem(SORT_KEY));
  } catch {
    return {};
  }
})();
const sortOf = (key: string): SortMode => sectionSort[key] ?? defaultSort(key);

function setSectionSort(key: string, mode: SortMode) {
  if (mode === defaultSort(key)) delete sectionSort[key];
  else sectionSort[key] = mode;
  try {
    localStorage.setItem(SORT_KEY, JSON.stringify(sectionSort));
  } catch {
    // Only the sort is lost.
  }
  renderSidebar();
}

const SORT_LABELS: Record<SortMode, string> = {
  manual: "Manual (drag to rearrange)",
  name: "Name",
  color: "Color",
};

/// Section header's sort button: hidden until hovered while the section has its default sort.
function sortButton(key: string, modes: SortMode[]): HTMLButtonElement {
  const mode = sortOf(key);
  const button = iconButton("sort", `Sort: ${SORT_LABELS[mode]}`, "section-sort", 12);
  button.classList.toggle("active", mode !== defaultSort(key));
  button.onclick = () => {
    const r = button.getBoundingClientRect();
    showMenu(
      r.left,
      r.bottom,
      modes.map((m) => [SORT_LABELS[m], () => setSectionSort(key, m), { checked: m === mode }]),
    );
  };
  return button;
}

const sortWorkspaces = (list: Workspace[], mode: SortMode) =>
  sortRows(list, mode, displayName, (w) => w.color, WORKSPACE_COLORS);

const SIDEBAR_WIDTH_KEY = "ftm.sidebarWidth";

function setSidebarWidth(width: number) {
  document.documentElement.style.setProperty("--sidebar-width", `${width}px`);
}

function saveSidebarWidth(width: number) {
  try {
    if (width === SIDEBAR_DEFAULT) localStorage.removeItem(SIDEBAR_WIDTH_KEY);
    else localStorage.setItem(SIDEBAR_WIDTH_KEY, String(width));
  } catch {
    // Only the width is lost; the next start uses the default.
  }
}

/// Drag the sidebar's right edge to resize it, double-click it to go back to the default. The panes refit through
/// their ResizeObserver.
function setupSidebarResize() {
  try {
    const saved = localStorage.getItem(SIDEBAR_WIDTH_KEY);
    if (saved) setSidebarWidth(clampSidebarWidth(Number(saved), window.innerWidth));
  } catch {
    // Keep the default.
  }
  const handle = $("sidebar-resize");
  let drag: { x: number; width: number; last: number } | null = null;
  handle.onpointerdown = (e) => {
    if (e.button !== 0) return;
    const width = $("sidebar").getBoundingClientRect().width;
    drag = { x: e.clientX, width, last: width };
    handle.setPointerCapture(e.pointerId);
    document.body.classList.add("resizing-sidebar");
    e.preventDefault();
  };
  handle.onpointermove = (e) => {
    if (!drag) return;
    drag.last = clampSidebarWidth(drag.width + e.clientX - drag.x, window.innerWidth);
    setSidebarWidth(drag.last);
  };
  const end = () => {
    if (!drag) return;
    saveSidebarWidth(drag.last);
    drag = null;
    document.body.classList.remove("resizing-sidebar");
  };
  handle.onpointerup = end;
  handle.onpointercancel = end;
  handle.ondblclick = () => {
    setSidebarWidth(SIDEBAR_DEFAULT);
    saveSidebarWidth(SIDEBAR_DEFAULT);
  };
}

/// Agents' hooks change statuses often, and a rebuild between a press and its release replaces the element under the
/// pointer, so the browser drops the click. While a press in the sidebar or tab bar is down, rebuilds wait for its
/// release (and the click it brings).
let pressed = false;
let pressStale = false;
for (const id of ["sections", "tabs"]) $(id).addEventListener("pointerdown", () => (pressed = true), true);
function release() {
  if (!pressed) return;
  pressed = false;
  if (!pressStale) return;
  setTimeout(() => {
    if (!pressStale || pressed) return;
    pressStale = false;
    renderSidebar();
    renderTabs();
  });
}
window.addEventListener("pointerup", release, true);
window.addEventListener("pointercancel", release, true);
window.addEventListener("blur", release);
// A release outside the window never arrives; the next move without a button held stands in for it.
window.addEventListener("pointermove", (e) => e.buttons === 0 && release(), true);

/// The header's state filter; not saved, so a restart shows everything.
let stateFilter: FilterKey | null = null;
/// The row clicked while filtered, until another workspace is selected or the filter changes.
let keptRow: Id | null = null;
const filterButtons = new Map<FilterKey, { button: HTMLButtonElement; count: HTMLElement }>();

function setFilter(key: FilterKey | null) {
  stateFilter = key;
  keptRow = null;
  renderSidebar();
}

function setupFilters() {
  for (const { key, state, label } of FILTERS) {
    const button = document.createElement("button");
    button.type = "button";
    const count = document.createElement("span");
    const mark = statusMark({ state, title: "" }, 12);
    mark.removeAttribute("role");
    mark.setAttribute("aria-hidden", "true");
    button.append(mark, count);
    button.onclick = () => setFilter(stateFilter === key ? null : key);
    button.dataset.label = label;
    filterButtons.set(key, { button, count });
    $("filters").append(button);
  }
}

function renderFilters() {
  const counts = filterCounts(workspaces);
  $("filters").classList.toggle("filtering", stateFilter !== null);
  for (const [key, { button, count }] of filterButtons) {
    const n = counts[key];
    count.textContent = n > 99 ? "99+" : `${n}`;
    button.classList.toggle("zero", n === 0);
    button.setAttribute("aria-pressed", String(stateFilter === key));
    button.setAttribute("aria-label", `${button.dataset.label}: ${n}`);
    button.title = stateFilter === key ? `${button.dataset.label} (click to show all)` : `${button.dataset.label}`;
  }
}

/// Top to bottom: Pinned, Terminals, Agents, Folders. Children stay under their parent, wherever the parent is, sorted
/// the way the parent's section is.
function renderSidebar() {
  renderFilters();
  if (pressed) {
    pressStale = true;
    return;
  }
  const start = performance.now();
  buildSidebar();
  perf.sidebar(performance.now() - start);
}

/// What the state filter leaves of the sidebar, or null while it is off.
type Filtered = ReturnType<typeof filterRows> | null;

function buildSidebar() {
  if (editing && workspaces.some((w) => w.id === editing)) return;
  editing = null;
  if (rowDrag?.moved) return;
  if (keptRow !== selected) keptRow = null;
  const filtered: Filtered = stateFilter && filterRows(workspaces, stateFilter, keptRow);
  const ids = new Set(workspaces.map((w) => w.id));
  const top = workspaces.filter((w) => (!w.parent || !ids.has(w.parent)) && (!filtered || filtered.shown.has(w.id)));
  const trees = (key: string, list: Workspace[]) =>
    sortWorkspaces(list, sortOf(key)).map((w) => workspaceTree(w, sortOf(key), filtered, 0));
  const sections: [string, string, HTMLElement[], SortMode[]][] = [
    ["pinned", "Pinned", trees("pinned", top.filter((w) => w.pinned)), ["manual", "name", "color"]],
    [
      "terminals",
      "Terminals",
      trees("terminals", top.filter((w) => !w.pinned && w.kind !== "agent")),
      ["manual", "name", "color"],
    ],
    ["agents", "Agents", trees("agents", top.filter((w) => !w.pinned && w.kind === "agent")), ["manual", "name", "color"]],
  ];
  if (!filtered) {
    const byName = sortOf("folders") === "name";
    sections.push([
      "folders",
      "Folders",
      sortRows(sidebarFolders(), byName ? "name" : "manual", (f) => basename(f.path), () => null, []).map((f) =>
        folderRow(f, !byName),
      ),
      ["manual", "name"],
    ]);
  }
  inbox.render();
  prList.render();
  $("sections").replaceChildren(
    ...sections
      .filter(([key, , rows]) => rows.length > 0 || key === "folders")
      .map(([key, title, rows, modes]) => sidebarSection(key, title, rows, modes, !!filtered)),
    ...(filtered && stateFilter ? [filterNote(stateFilter, filtered.hits.size)] : []),
  );
}

/// Filtered, a section is always open, so its header neither toggles nor counts.
function sidebarSection(key: string, title: string, rows: HTMLElement[], modes: SortMode[], filtered: boolean): HTMLElement {
  const section = document.createElement("section");
  const bar = document.createElement("div");
  bar.className = "section-bar";
  const head = document.createElement("button");
  head.type = "button";
  head.className = "section-head";
  head.append(title);
  bar.append(head);
  const open = filtered || !collapsed.has(key);
  if (filtered) {
    head.disabled = true;
  } else {
    head.classList.toggle("collapsed", !open);
    head.setAttribute("aria-expanded", String(open));
    head.append(icon(open ? "chevron-down" : "chevron-right", 12));
    head.onclick = () => toggleSection(key);
    const count = document.createElement("span");
    count.className = "count";
    count.textContent = rows.length ? `${rows.length}` : "";
    bar.append(sortButton(key, modes), count);
  }
  section.append(bar);
  if (open) {
    const ul = document.createElement("ul");
    ul.append(...rows);
    section.append(ul);
  }
  return section;
}

function filterNote(key: FilterKey, hits: number): HTMLElement {
  const note = document.createElement("p");
  note.className = "filter-note";
  const all = document.createElement("button");
  all.type = "button";
  all.className = "link";
  all.textContent = "Show all";
  all.onclick = () => setFilter(null);
  const text = hits ? `Showing ${hits} of ${workspaces.length}.` : FILTERS.find((f) => f.key === key)?.empty;
  note.append(`${text} `, all);
  return note;
}

function workspaceTree(ws: Workspace, sort: SortMode, filtered: Filtered, depth: number): HTMLLIElement {
  const li = document.createElement("li");
  const row = workspaceRow(ws, sort === "manual" && !filtered);
  row.style.setProperty("--depth", `${depth}`);
  row.classList.toggle("context", !!filtered && !filtered.full.has(ws.id));
  li.append(row);
  const children = sortWorkspaces(
    workspaces.filter((w) => w.parent === ws.id && (!filtered || filtered.shown.has(w.id))),
    sort,
  );
  if (children.length) {
    const ul = document.createElement("ul");
    ul.append(...children.map((w) => workspaceTree(w, sort, filtered, depth + 1)));
    li.append(ul);
  }
  return li;
}

/// A row's two lines: the name with whatever sits beside it, and where it works across the full width below.
function rowText(line: HTMLElement, where: string): HTMLElement {
  const text = document.createElement("div");
  text.className = "text";
  const sub = document.createElement("span");
  sub.className = "sub";
  sub.textContent = where;
  text.append(line, sub);
  return text;
}

/// A small icon in a row, with a number when there is something to count.
function rowBadge(name: IconName, className: string, title: string, count?: number): HTMLElement {
  const badge = document.createElement("span");
  badge.className = `row-badge ${className}`.trim();
  badge.title = title;
  badge.append(icon(name, 13));
  if (count !== undefined) badge.append(`${count}`);
  return badge;
}

/// Time in the current status, kept current by `tickSince`; null when ftmd does not say or the status means nothing.
function sinceLabel(ws: Workspace, state: string): HTMLElement | null {
  const at = state === "terminal" ? null : parseSince(ws.status_since);
  if (at === null) return null;
  const label = document.createElement("span");
  label.className = "since";
  label.dataset.since = `${at}`;
  label.textContent = elapsed(at, Date.now());
  return label;
}

function tickSince() {
  if (document.visibilityState !== "visible") return;
  const now = Date.now();
  for (const label of document.querySelectorAll<HTMLElement>("#sections .since")) {
    const text = elapsed(Number(label.dataset.since), now);
    if (label.textContent !== text) label.textContent = text;
  }
}
setInterval(tickSince, 10_000);
document.addEventListener("visibilitychange", tickSince);

/// `draggable` while its section is in manual order.
function workspaceRow(ws: Workspace, draggable: boolean): HTMLElement {
  const row = document.createElement("div");
  const dot = statusDot(ws);
  row.className = `ws is-${dot.state}`;
  row.classList.toggle("selected", ws.id === selected);
  row.dataset.id = ws.id;
  if (ws.color) {
    row.classList.add("colored");
    row.style.setProperty("--ws-color", workspaceColor(ws.color));
  }
  row.title = [
    displayName(ws) === ws.name ? ws.name : `${displayName(ws)} (${ws.name})`,
    ws.kind,
    ...new Set([location(ws), tilde(ws.cwd)]),
  ].join("\n");
  const mark = document.createElement("span");
  mark.className = "mark";
  const name = document.createElement("span");
  name.className = "name";
  name.textContent = displayName(ws);
  name.ondblclick = (e) => {
    e.stopPropagation();
    startRename(ws.id);
  };
  const line = document.createElement("div");
  line.className = "line";
  line.append(name);
  const waiting = descendantsNeedingInput(ws.id);
  if (waiting > 0) {
    line.append(rowBadge("needs_input", "urgent", `${waiting} agent${waiting === 1 ? "" : "s"} below need input`, waiting));
  }
  const asked = tasksEnabled ? inbox.openFor(ws.id) : 0;
  if (asked > 0) {
    line.append(rowBadge("tasks", "", `${asked} open task${asked === 1 ? "" : "s"} in the Tasks panel`, asked));
  }
  const prs = prsEnabled ? prList.openFor(ws.id) : { open: 0, attention: false };
  if (prs.open > 0) {
    const title = `${prs.open} open PR${prs.open === 1 ? "" : "s"}${prs.attention ? ", some with failing checks or changes requested" : ""}`;
    line.append(rowBadge("pr", prs.attention ? "urgent" : "", title, prs.open));
  }
  if (viewer.unread(ws.id)) line.append(rowBadge("file", "shown", "A file was shown in this workspace's viewer"));
  const since = sinceLabel(ws, dot.state);
  if (since) line.append(since);
  const close = iconButton("close", "Close workspace", "close", 13);
  close.onclick = (e) => {
    e.stopPropagation();
    closeWorkspace(ws.id);
  };
  line.append(close);
  row.append(mark, statusMark(dot), rowText(line, location(ws)));
  if (draggable) {
    startRowDrag(
      row,
      ws.id,
      () => siblingRows(row),
      (target) => dropWorkspace(row, ws.id, target),
    );
  }
  row.onclick = () => {
    if (swallowRowClick) return;
    selected = ws.id;
    if (stateFilter) keptRow = ws.id;
    render();
  };
  row.oncontextmenu = (e) => {
    e.preventDefault();
    const items: MenuItem[] = [["Rename", () => startRename(ws.id)]];
    if (!ws.parent || !workspaces.some((w) => w.id === ws.parent)) {
      items.push([ws.pinned ? "Unpin" : "Pin", () => request({ op: "pin", id: ws.id, pinned: !ws.pinned }).catch(console.error)]);
    }
    items.push(["Color…", () => showColorMenu(e.clientX, e.clientY, ws)]);
    items.push(...openInItems(ws.cwd), ["Close", () => closeWorkspace(ws.id)]);
    showMenu(e.clientX, e.clientY, items);
  };
  return row;
}

/// The CSS color for a workspace's `color`: a palette name's fixed color, or the hex as given.
const workspaceColor = (color: string) => WORKSPACE_PALETTE[color] ?? color;

const inbox = new Inbox<Workspace>(document.createElement("div"), {
  workspaces: () => workspaces,
  name: displayName,
  color: (ws) => (ws.color ? workspaceColor(ws.color) : null),
  dot: statusDot,
  select: (id) => {
    if (!workspaces.some((w) => w.id === id)) return;
    selected = id;
    render();
  },
  request,
  openUrl: (url) => invoke("open_url", { url }).catch(console.error),
  changed: () => {
    side.render();
    renderSidebar();
  },
});
const taskAlerts = new TaskAlerts();

const prList = new PrList<Workspace>(document.createElement("div"), {
  workspaces: () => workspaces,
  name: displayName,
  color: (ws) => (ws.color ? workspaceColor(ws.color) : null),
  dot: statusDot,
  select: (id) => {
    if (!workspaces.some((w) => w.id === id)) return;
    selected = id;
    render();
  },
  request,
  openUrl: (url) => invoke("open_url", { url }).catch(console.error),
  changed: () => {
    side.render();
    renderSidebar();
  },
});
const prAlerts = new PrAlerts();

/// A merge gets a desktop notification; the owning agent hears of it in its pane from ftmd.
async function onPrs(prs: Pr[]) {
  prList.setPrs(prs);
  const merged = prAlerts.update(prs);
  if (!merged.length || !notificationsEnabled || !prsEnabled) return;
  let granted = await isPermissionGranted();
  if (!granted) granted = (await requestPermission()) === "granted";
  if (!granted) return;
  for (const p of merged) {
    const ws = p.unclaimed ? undefined : workspaces.find((w) => w.id === p.workspace);
    const who = ws ? displayName(ws) : p.owner_name;
    sendNotification({ title: `PR merged: ${p.repo}#${p.number}`, body: `${p.title} (${who})` });
  }
}

/// A new decision is announced like an agent needing input; a flag gets the notification without the sound.
async function onTasks(tasks: Task[]) {
  inbox.setTasks(tasks);
  const fresh = taskAlerts.update(tasks);
  if (!fresh.length || !tasksEnabled) return;
  if (fresh.some((t) => t.kind === "decision")) playSound(soundSettings.needs_input);
  if (!notificationsEnabled) return;
  let granted = await isPermissionGranted();
  if (!granted) granted = (await requestPermission()) === "granted";
  if (!granted) return;
  for (const t of fresh) {
    const ws = workspaces.find((w) => w.id === t.workspace);
    const who = ws ? displayName(ws) : "An agent";
    sendNotification(taskNotification(t, who));
  }
}

function setColor(ws: Workspace, color: string | null) {
  request({ op: "set_color", id: ws.id, color }).catch((err) => {
    console.error(err);
    notice("color", `Could not color ${displayName(ws)}: ${err}`, "error");
  });
}

/// The palette, the current `#rrggbb` color if any, Random (ftmd picks a `#rrggbb`), Custom… for the system color
/// picker, and None.
function showColorMenu(x: number, y: number, ws: Workspace) {
  showMenu(x, y, [
    ...WORKSPACE_COLORS.map((c): MenuItem => [
      c[0].toUpperCase() + c.slice(1),
      () => setColor(ws, c),
      { swatch: workspaceColor(c), checked: ws.color === c },
    ]),
    ...(ws.color?.startsWith("#") ? [[ws.color, () => {}, { swatch: ws.color, checked: true }] as MenuItem] : []),
    ["Random", () => setColor(ws, "random"), { swatch: chipBackground("random") }],
    ["Custom…", () => pickColor(x, y, ws.color, (hex) => setColor(ws, hex))],
    ["None", () => setColor(ws, null), { checked: !ws.color }],
  ]);
}

let colorPicker: HTMLInputElement | undefined;
let pickedColor: ((hex: string) => void) | undefined;

/// Opens the system color picker at the menu's spot, starting from `current`. Only `change` calls `apply`, so dragging
/// around the picker sends ftmd one request rather than one per step.
function pickColor(x: number, y: number, current: string | null | undefined, apply: (hex: string) => void) {
  if (!colorPicker) {
    const input = document.createElement("input");
    input.type = "color";
    input.id = "color-picker";
    input.tabIndex = -1;
    input.onchange = () => pickedColor?.(input.value);
    document.body.append(input);
    colorPicker = input;
  }
  pickedColor = apply;
  colorPicker.value = pickerColor(current);
  colorPicker.style.left = `${x}px`;
  colorPicker.style.top = `${y}px`;
  colorPicker.click();
}

function setFolderColor(folder: Folder, color: string | null) {
  request({ op: "set_folder_color", path: folder.path, color }).catch((err) => {
    console.error(err);
    notice("color", `Could not color ${basename(folder.path)}: ${err}`, "error");
  });
}

/// The color workspaces spawned from the folder get: the app's setting unless the folder has its own.
function showFolderColorMenu(x: number, y: number, folder: Folder) {
  const own = folder.color ?? null;
  showMenu(x, y, [
    ["Use global setting", () => setFolderColor(folder, null), { checked: own === null }],
    ["None", () => setFolderColor(folder, "none"), { checked: own === "none" }],
    ...WORKSPACE_COLORS.map((c): MenuItem => [
      c[0].toUpperCase() + c.slice(1),
      () => setFolderColor(folder, c),
      { swatch: workspaceColor(c), checked: own === c },
    ]),
    ...(own?.startsWith("#") ? [[own, () => {}, { swatch: own, checked: true }] as MenuItem] : []),
    ["Random", () => setFolderColor(folder, "random"), { swatch: chipBackground("random"), checked: own === "random" }],
    ["Custom…", () => pickColor(x, y, own, (hex) => setFolderColor(folder, hex))],
  ]);
}

interface OpenTarget {
  id: string;
  name: string;
  label: string;
}

/// Installed apps a folder can be opened in, detected once by the backend.
let openTargets: OpenTarget[] = [];
invoke<OpenTarget[]>("open_targets")
  .then((list) => {
    openTargets = list;
    renderTabs();
  })
  .catch(console.error);

function openIn(target: string, path: string) {
  invoke("open_in", { target, path })
    .then(() => notice("open-in", null))
    .catch((err) => {
      console.error(err);
      notice("open-in", `Could not open ${tilde(path)}: ${err}`, "error");
    });
}

const openInItems = (path: string): MenuItem[] => openTargets.map((t) => [t.label, () => openIn(t.id, path)]);

function closeWorkspace(id: Id) {
  request({ op: "close", id, remove_worktree: false }).catch(console.error);
}

function sidebarFolders(): Folder[] {
  const byName = (a: Folder, b: Folder) => basename(a.path).localeCompare(basename(b.path));
  const byPath = new Map(folders.map((f) => [f.path, f]));
  const ranked = folderOrder.flatMap((p) => byPath.get(p) ?? []);
  const listed = new Set(folderOrder);
  return [...ranked, ...folders.filter((f) => !listed.has(f.path)).sort(byName)];
}

/// A sidebar row being dragged to a new place among its siblings: a folder in the Folders section, or a workspace
/// among the rows under the same parent in its section. Pointer events rather than HTML5 drag and drop, which Tauri's
/// native file-drop handler intercepts.
let rowDrag: { key: string; x: number; y: number; moved: boolean; target: number } | null = null;
/// Set between the end of a drag and the click that follows it, so dropping a row does not also click it.
let swallowRowClick = false;

/// Index among `rows` the dragged one would be dropped before, and the indicator shown there.
function markDrop(rows: HTMLElement[], y: number): number {
  let target = rows.findIndex((r) => {
    const box = r.getBoundingClientRect();
    return y < box.top + box.height / 2;
  });
  if (target < 0) target = rows.length;
  rows.forEach((r, i) => {
    r.classList.toggle("drop-before", i === target);
    r.classList.toggle("drop-after", target === rows.length && i === rows.length - 1);
  });
  return target;
}

/// Lets `row` be dragged among `siblings()` (which include it); a drop calls `drop` with the index among them to put
/// it before.
function startRowDrag(row: HTMLElement, key: string, siblings: () => HTMLElement[], drop: (target: number) => void) {
  row.onpointerdown = (e) => {
    if (e.button !== 0 || (e.target as HTMLElement).closest("button, input")) return;
    const drag = { key, x: e.clientX, y: e.clientY, moved: false, target: -1 };
    rowDrag = drag;
    // Until the drag starts nothing is captured, so a release elsewhere never reaches the row.
    const abandon = () => {
      window.removeEventListener("pointerup", abandon);
      window.removeEventListener("pointercancel", abandon);
      if (rowDrag === drag && !drag.moved) rowDrag = null;
    };
    window.addEventListener("pointerup", abandon);
    window.addEventListener("pointercancel", abandon);
  };
  row.onpointermove = (e) => {
    if (!rowDrag || rowDrag.key !== key) return;
    if (!rowDrag.moved) {
      if (e.buttons === 0) {
        rowDrag = null;
        return;
      }
      if (Math.hypot(e.clientX - rowDrag.x, e.clientY - rowDrag.y) < 4) return;
      // Captured only once it is a drag, so clicks and double-clicks (rename) still reach what was under the pointer.
      rowDrag.moved = true;
      row.setPointerCapture(e.pointerId);
      row.classList.add("dragging");
    }
    rowDrag.target = markDrop(siblings(), e.clientY);
  };
  const end = (dropped: boolean) => {
    const drag = rowDrag;
    if (!drag || drag.key !== key) return;
    rowDrag = null;
    if (!drag.moved) return;
    if (dropped) drop(drag.target);
    swallowRowClick = true;
    setTimeout(() => {
      swallowRowClick = false;
      renderSidebar();
    });
  };
  row.onpointerup = () => end(true);
  row.onpointercancel = () => end(false);
}

/// The workspace rows directly under the same list as `row`: its siblings in the sidebar.
function siblingRows(row: HTMLElement): HTMLElement[] {
  const ul = row.closest("ul");
  return ul ? [...ul.querySelectorAll<HTMLElement>(":scope > li > .ws")] : [row];
}

function dropWorkspace(row: HTMLElement, id: Id, target: number) {
  // The rows were not re-rendered during the drag, so they can list workspaces that have closed since.
  const group = moveItem(
    siblingRows(row).map((r) => r.dataset.id ?? ""),
    id,
    target,
  );
  const current = workspaces.map((w) => w.id);
  const order = reorderWithin(current, group);
  if (sameOrder(order, current)) return;
  const byId = new Map(workspaces.map((w) => [w.id, w]));
  const before = workspaces;
  const reordered = order.flatMap((i) => byId.get(i) ?? []);
  workspaces = reordered;
  request({ op: "reorder_workspaces", ids: order }).catch((err) => {
    console.error(err);
    notice("reorder", `Could not save the new order: ${err}`, "error");
    // Undone unless a newer tree from ftmd has replaced it meanwhile.
    if (workspaces !== reordered) return;
    workspaces = before;
    renderSidebar();
  });
}

/// `draggable` while the Folders section is in manual order.
function folderRow(folder: Folder, draggable: boolean): HTMLLIElement {
  const li = document.createElement("li");
  const row = document.createElement("div");
  row.className = "ws folder";
  if (draggable) startRowDrag(
    row,
    folder.path,
    () => [...document.querySelectorAll<HTMLElement>("#sections .ws.folder")],
    (target) => {
      const before = folderOrder;
      const current = sidebarFolders().map((f) => f.path);
      const order = moveItem(current, folder.path, target);
      if (sameOrder(order, current)) return;
      folderOrder = order;
      request({ op: "reorder_folders", paths: order }).catch((err) => {
        console.error(err);
        if (folderOrder !== order) return;
        folderOrder = before;
        renderSidebar();
      });
    },
  );
  const git = gitInfo.get(folder.path);
  const branch = git?.branch === "HEAD" ? "detached" : git?.branch;
  row.title = folder.path;
  const name = document.createElement("span");
  name.className = "name";
  name.textContent = basename(folder.path);
  if (folder.color && folder.color !== "none") {
    const chip = document.createElement("span");
    chip.className = "swatch";
    chip.style.background = chipBackground(folder.color);
    chip.title = `New workspaces here: ${folder.color}`;
    name.prepend(chip);
  }
  const add = iconButton("plus", "New workspace here", "close", 13);
  const menu = (x: number, y: number) => {
    const items: MenuItem[] = [
      ["Agent", () => spawnAt("agent", folder.path)],
      ["Terminal", () => spawnAt("terminal", folder.path)],
    ];
    if (git) items.push(["Worktree…", () => openSpawn({ folder: folder.path, worktree: true })]);
    showMenu(x, y, items);
  };
  add.onclick = (e) => {
    e.stopPropagation();
    const r = add.getBoundingClientRect();
    menu(r.left, r.bottom);
  };
  row.onclick = (e) => {
    if (swallowRowClick) return;
    menu(e.clientX, e.clientY);
  };
  row.oncontextmenu = (e) => {
    e.preventDefault();
    showMenu(e.clientX, e.clientY, [
      ...openInItems(folder.path),
      ["Color…", () => showFolderColorMenu(e.clientX, e.clientY, folder)],
      ["Remove from list", () => request({ op: "remove_folder", path: folder.path }).catch(console.error)],
    ]);
  };
  const line = document.createElement("div");
  line.className = "line";
  line.append(name, add);
  row.append(icon("folder"), rowText(line, branch ?? tilde(folder.path)));
  li.append(row);
  return li;
}

async function spawnAt(kind: "agent" | "terminal", path: string) {
  try {
    const r = await request({
      op: "spawn",
      kind,
      name: null,
      parent: null,
      cwd: path,
      worktree_branch: null,
      base: null,
      copy_changes: false,
      brief: null,
      color: folderSpawnColor(folders.find((f) => f.path === path)?.color, workspaceSettings.folder_color),
    });
    selected = r.workspace.id;
    render();
  } catch (err) {
    console.error(err);
  }
}

let home = "";
const viewer = new Viewer(
  {
    read: async (path) => new Uint8Array(await invoke<ArrayBuffer>("read_artifact", { path })),
    stat: (path) => invoke<Stat>("artifact_stat", { path }),
    openLink: (url) => {
      const file = fileUrlPath(url);
      if (file) openPath(selected ?? undefined, file);
      else if (openableUrl(url)) invoke("open_url", { url: openableUrl(url) }).catch(console.error);
    },
    openPath: (path) => openPath(selected ?? undefined, path),
    reveal: (quiet) => dock.reveal(quiet),
    changed: () => {
      // A closed file's tab is gone; the next file that arrives on its own must not start in front.
      if (selected && viewer.path() === null) fileTabs.delete(selected);
      side.render();
      dock.render();
      renderSidebar();
      renderTabs();
      if (dock.place === "tab") renderPanes();
    },
  },
  () => home,
);

const plural = (n: number, what: string) => `${n} ${what}${n === 1 ? "" : "s"}`;

const viewerTitle = () => ({ text: basename(viewer.path() ?? ""), tooltip: viewer.path() ?? "" });

function viewerMenu(): MenuItem[] {
  const path = viewer.path();
  if (!path) return [];
  const others = viewer.recent().filter((p) => p !== path);
  return [
    ["Open in VS Code", () => openPath(undefined, path)],
    ...dock.moves(),
    ...others.map((p): MenuItem => [`Show ${basename(p)}`, () => selected && viewer.open(selected, p)]),
  ];
}

const panelDrag = new PanelDrag();
/// Workspaces whose file, docked as a tab, is in front of their terminals.
const fileTabs = new Set<Id>();
const fileInFront = () => dock.place === "tab" && viewer.path() !== null && selected !== null && fileTabs.has(selected);

const dock: ViewerDock = new ViewerDock(
  viewer,
  { sidebar: $("sidebar"), left: $("dock-left"), tabs: $("tabs"), tab: $("dock-tab"), side: $("side") },
  panelDrag,
  {
    side: () => side,
    title: viewerTitle,
    menu: viewerMenu,
    showMenu,
    tabInFront: fileInFront,
    bringTab: (front) => {
      if (!front) fileTabs.clear();
      else if (selected) fileTabs.add(selected);
      render();
    },
    changed: () => render(),
  },
);

const side: Side = new Side(
  $("side"),
  [
    {
      id: "file",
      name: "File",
      icon: "file",
      el: viewer.body,
      available: () => dock.place === "right" && viewer.path() !== null,
      title: viewerTitle,
      count: () => null,
      unread: () => selected !== null && viewer.unread(selected),
      close: () => viewer.close(),
      menu: viewerMenu,
      targets: () => dock.targets(),
      arrive: () => dock.moveTo("right"),
      shown: (visible) => {
        if (dock.place === "right") viewer.update(visible);
      },
    },
    {
      id: "tasks",
      name: "Tasks",
      icon: "tasks",
      el: inbox.root,
      available: () => tasksEnabled,
      title: () => ({ text: "Tasks", tooltip: "every agent's open tasks" }),
      count: () => {
        const { open, decisions } = inbox.counts();
        return { n: open, urgent: decisions > 0, tooltip: `${plural(open, "open task")}, ${decisions} waiting on a decision` };
      },
      unread: () => false,
      menu: () => [],
      shown: (visible) => {
        if (visible) inbox.fitReplies();
      },
    },
    {
      id: "prs",
      name: "PRs",
      icon: "pr",
      el: prList.root,
      available: () => prsEnabled,
      title: () => ({ text: "Pull requests", tooltip: "every tracked PR" }),
      count: () => {
        const { open, attention } = prList.counts();
        const tooltip = `${plural(open, "open PR")}, ${attention} with failing checks or changes requested`;
        return { n: open, urgent: attention > 0, tooltip };
      },
      unread: () => false,
      menu: () => [],
      shown: () => {},
    },
  ],
  panelDrag,
  isMac ? "⌘B" : "Ctrl+Shift+B",
  showMenu,
);
homeDir().then((h) => (home = h.replace(/\/$/, ""))).catch(() => {});

const tilde = (path: string) => (home && (path === home || path.startsWith(home + "/")) ? "~" + path.slice(home.length) : path);
const basename = (path: string) => path.replace(/\/$/, "").split("/").pop() || path;

/// Git root and branch per folder, refreshed when the window gains focus and every few seconds; `null` means not a repo.
type GitInfo = { root: string; repo: string; branch: string };
const gitInfo = new Map<string, GitInfo | null>();

async function refreshGit(paths: Iterable<string>) {
  let changed = false;
  await Promise.all(
    [...new Set(paths)].map(async (path) => {
      const info = await invoke<GitInfo | null>("git_info", { path }).catch(() => null);
      if (JSON.stringify(info) !== JSON.stringify(gitInfo.get(path))) {
        gitInfo.set(path, info);
        changed = true;
      }
    }),
  );
  if (changed) renderSidebar();
}

const refreshAllGit = () => refreshGit([...workspaces.map((w) => w.cwd), ...folders.map((f) => f.path)]);

/// Second sidebar line: `repo · branch` in a git repo (`repo/sub · branch` below its root), else the folder.
function location(ws: Workspace): string {
  const git = gitInfo.get(ws.cwd);
  if (ws.worktree) return `${git?.repo ?? basename(ws.worktree.repo)} · ${git?.branch ?? ws.worktree.branch}`;
  if (!git) return tilde(ws.cwd);
  const below = ws.cwd.startsWith(git.root + "/") ? ws.cwd.slice(git.root.length) : "";
  const branch = git.branch === "HEAD" ? "detached" : git.branch;
  return `${git.repo}${below} · ${branch}`;
}

function startRename(id: Id) {
  closeMenu();
  const ws = workspaces.find((w) => w.id === id);
  const label = document.querySelector(`.ws[data-id="${id}"] .name`);
  if (!ws || !label || editing) return;
  editing = id;
  const input = document.createElement("input");
  input.className = "rename";
  input.value = displayName(ws);
  let done = false;
  const finish = () => {
    done = true;
    editing = null;
    render();
  };
  const save = async () => {
    if (done) return;
    done = true;
    const value = input.value.trim();
    if (value === displayName(ws)) return finish();
    try {
      await request({ op: "rename", id: ws.id, name: value });
      finish();
    } catch (err) {
      done = false;
      input.classList.add("invalid");
      input.title = String(err);
    }
  };
  input.onkeydown = (e) => {
    e.stopPropagation();
    if (e.key === "Enter") save().catch(console.error);
    else if (e.key === "Escape" && !done) finish();
    else input.classList.remove("invalid");
  };
  input.onblur = save;
  for (const ev of ["click", "dblclick", "mousedown", "contextmenu"] as const) input.addEventListener(ev, (e) => e.stopPropagation());
  label.replaceWith(input);
  input.focus();
  input.select();
}

function showMenu(x: number, y: number, items: MenuItem[]) {
  closeMenu();
  const menu = document.createElement("div");
  menu.id = "menu";
  for (const [label, action, { swatch, checked } = {}] of items) {
    const item = document.createElement("button");
    if (swatch) {
      const chip = document.createElement("span");
      chip.className = "swatch";
      chip.style.background = swatch;
      item.append(chip);
    }
    const text = document.createElement("span");
    text.textContent = label;
    item.append(text);
    if (checked) item.append(icon("check", 13));
    item.onclick = () => {
      closeMenu();
      action();
    };
    menu.append(item);
  }
  document.body.append(menu);
  menu.style.left = `${Math.min(x, innerWidth - menu.offsetWidth - 4)}px`;
  menu.style.top = `${Math.min(y, innerHeight - menu.offsetHeight - 4)}px`;
}

function closeMenu() {
  document.getElementById("menu")?.remove();
}

function descendantsNeedingInput(id: Id): number {
  return workspaces
    .filter((w) => w.parent === id)
    .reduce((n, w) => n + (w.status === "needs_input" ? 1 : 0) + descendantsNeedingInput(w.id), 0);
}

const statusSounds = new StatusSounds<Workspace>();
const heldFinish = new Set<Id>();
let heldTimer: ReturnType<typeof setTimeout> | undefined;

/// How long `wait_for_subagents` holds the finished sound: two subagents finishing together can leave the second
/// hand-back queued behind a turn that ended with none running.
const FINISH_HOLD_MS = 1500;

const finishCounts = (w: Workspace) => w.id !== selected || !document.hasFocus();

/// Plays the sound a new tree calls for (see `StatusSounds`); needs_input also sends a desktop notification.
function onStatusChanges(list: Workspace[]) {
  const decision = statusSounds.update(list, soundSettings.wait_for_subagents, finishCounts);
  if (!decision) return;
  if ("hold" in decision) {
    for (const w of decision.hold) heldFinish.add(w.id);
    clearTimeout(heldTimer);
    heldTimer = setTimeout(() => {
      if (workspaces.some((w) => heldFinish.has(w.id) && stillFinished(w, finishCounts))) playSound(soundSettings.completed);
      heldFinish.clear();
    }, FINISH_HOLD_MS);
  } else if (decision.sound === "needs_input") {
    playSound(soundSettings.needs_input);
    notifyNeedsInput(decision.waiting).catch(console.error);
  } else {
    playSound(soundSettings.completed);
  }
}

async function notifyNeedsInput(fresh: Workspace[]) {
  if (!notificationsEnabled) return;
  let granted = await isPermissionGranted();
  if (!granted) granted = (await requestPermission()) === "granted";
  if (!granted) return;
  for (const w of fresh) sendNotification({ title: displayName(w), body: "needs input" });
}

function renderTabs() {
  if (pressed) {
    pressStale = true;
    return;
  }
  const nav = $("tabs");
  nav.replaceChildren();
  const ws = selectedWorkspace();
  if (!ws) return;
  const current = fileInFront() ? undefined : currentTab();
  const list = document.createElement("div");
  list.className = "tab-list";
  ws.tabs.forEach((tab) => {
    const b = document.createElement("button");
    b.type = "button";
    b.className = "tab";
    b.classList.toggle("active", tab.id === current?.id);
    if (tab.id === current?.id) b.setAttribute("aria-current", "true");
    b.dataset.tab = tab.id;
    const label = document.createElement("span");
    label.className = "label";
    b.append(icon("terminal"), label);
    b.onclick = () => {
      activeTab.set(ws.id, tab.id);
      fileTabs.delete(ws.id);
      render();
    };
    list.append(b);
  });
  const file = fileTab(ws.id);
  if (file) list.append(file);
  const add = iconButton("plus", "New tab", "new-tab");
  add.onclick = () => newTab().catch(console.error);
  nav.append(list, add);
  const control = openInControl(ws.cwd);
  if (control) nav.append(control);
  nameTabs();
}

/// The viewer's tab while it is docked as one: the app's own, unknown to ftmd.
function fileTab(ws: Id): HTMLElement | null {
  if (dock.place !== "tab" || viewer.path() === null) return null;
  const { text, tooltip } = viewerTitle();
  const front = fileInFront();
  const tab = document.createElement("div");
  tab.className = "file-tab";
  tab.classList.toggle("active", front);
  const pick = document.createElement("button");
  pick.type = "button";
  pick.className = "tab";
  pick.title = tooltip;
  if (front) pick.setAttribute("aria-current", "true");
  const label = document.createElement("span");
  label.className = "label";
  label.textContent = text;
  pick.append(icon("file"), label);
  if (viewer.unread(ws)) {
    const mark = document.createElement("span");
    mark.className = "side-new";
    mark.title = "Not looked at yet";
    pick.append(mark);
  }
  pick.onclick = () => {
    if (!panelDrag.swallowClick) dock.reveal(false);
  };
  dock.makeDraggable(pick, renderTabs);
  tab.append(pick);
  if (front) {
    const more = iconButton("more", "File menu");
    more.onclick = () => dock.openMenu(more);
    const close = iconButton("close", "Close the file", "", 13);
    close.onclick = () => viewer.close();
    tab.append(more, close);
  }
  tab.oncontextmenu = (e) => {
    e.preventDefault();
    showMenu(e.clientX, e.clientY, [...viewerMenu(), ["Close", () => viewer.close()]]);
  };
  return tab;
}

/// Names the tabs on screen after the program in their first pane, by number while it has not said.
function nameTabs() {
  const tabs = selectedWorkspace()?.tabs ?? [];
  for (const b of document.querySelectorAll<HTMLElement>("#tabs .tab[data-tab]")) {
    const i = tabs.findIndex((t) => t.id === b.dataset.tab);
    if (i < 0) continue;
    const name = tabName(views.get(panesOf(tabs[i].layout)[0])?.title);
    const label = b.querySelector(".label");
    const text = name ?? `${i + 1}`;
    if (label && label.textContent !== text) label.textContent = text;
    b.title = name ? `Tab ${i + 1}: ${name}` : `Tab ${i + 1}`;
  }
}

/// The main click opens VS Code (or the first installed target without it); the chevron lists every target.
function openInControl(path: string): HTMLElement | null {
  const main = openTargets.find((t) => t.id === "vscode") ?? openTargets[0];
  if (!main) return null;
  const group = document.createElement("div");
  group.className = "open-in";
  const button = document.createElement("button");
  button.append(icon("external"), main.name);
  button.title = `Open ${tilde(path)} in ${main.name}`;
  button.onclick = () => openIn(main.id, path);
  const more = iconButton("chevron-down", "Open in…", "chevron", 12);
  more.onclick = () => {
    const r = group.getBoundingClientRect();
    showMenu(r.left, r.bottom + 2, openInItems(path));
  };
  group.append(button, more);
  return group;
}

/// The panes in the tab on screen.
let shownPanes = new Set<Id>();

function renderPanes() {
  const root = $("panes");
  const tab = currentTab();
  const key = tab ? tab.id + JSON.stringify(tab.layout) : "";
  if (key !== shownLayout) {
    shownLayout = key;
    for (const v of views.values()) $("parking").appendChild(v.el);
    if (!tab) {
      const empty = document.createElement("div");
      empty.className = "empty";
      empty.textContent = selectedWorkspace() ? "No tabs. Press + to open one." : "No workspaces. Press + in the sidebar.";
      root.replaceChildren(empty);
    } else {
      root.replaceChildren(build(tab.layout));
    }
  }
  shownPanes = new Set(tab ? panesOf(tab.layout) : []);
  // The file's tab lies over the panes, which keep their size; typing must not reach them.
  $("panes").inert = fileInFront();
  if (!tab) return;
  const panes = panesOf(tab.layout);
  if (!focused || !panes.includes(focused)) focused = panes[0];
  setFocus(focused);
  requestAnimationFrame(() => {
    fitVisible();
    // A reply being typed in the Tasks panel keeps its focus through the redraw every status change brings.
    const active = document.activeElement;
    const typing = active instanceof HTMLTextAreaElement && !$("panes").contains(active);
    if (!editing && !typing && !fileInFront() && focused) views.get(focused)?.term.focus();
  });
}

function build(layout: Layout): HTMLElement {
  if (layout.type === "pane") {
    const slot = document.createElement("div");
    slot.className = "slot";
    slot.dataset.pane = layout.id;
    slot.append(view(layout.id).el);
    slot.onmousedown = () => setFocus(layout.id);
    return slot;
  }
  const el = document.createElement("div");
  el.className = `split ${layout.dir}`;
  const a = build(layout.first);
  const b = build(layout.second);
  a.style.flex = `${layout.ratio} 1 0`;
  b.style.flex = `${1 - layout.ratio} 1 0`;
  el.append(a, b);
  return el;
}

function fitVisible() {
  const tab = currentTab();
  if (!tab) return;
  for (const pane of panesOf(tab.layout)) {
    const v = views.get(pane);
    if (!v) continue;
    v.fit.fit();
    if (v.term.cols !== v.cols || v.term.rows !== v.rows) {
      v.cols = v.term.cols;
      v.rows = v.term.rows;
      send({ op: "resize", pane, cols: v.cols, rows: v.rows });
    }
  }
}

function targetPane(): Id | undefined {
  const tab = currentTab();
  if (!tab) return undefined;
  const panes = panesOf(tab.layout);
  return focused && panes.includes(focused) ? focused : panes[0];
}

/**
 * A dismissable message in the corner; showing one under a key that is already up replaces it, `null` removes it.
 * Each action is a button that also closes the notice; `onClose` runs when × closes it.
 */
function notice(
  key: string,
  message: string | null,
  kind: "warning" | "error" | "info" = "warning",
  actions: [string, () => void][] = [],
  onClose?: () => void,
) {
  const box = $("notices");
  box.querySelector(`[data-key="${key}"]`)?.remove();
  if (message === null) return;
  const el = document.createElement("div");
  el.className = `notice ${kind}`;
  el.dataset.key = key;
  const body = document.createElement("div");
  body.className = "notice-body";
  const text = document.createElement("span");
  text.textContent = message;
  body.append(text);
  if (actions.length) {
    const row = document.createElement("div");
    row.className = "notice-actions";
    for (const [label, run] of actions) {
      const button = document.createElement("button");
      button.textContent = label;
      button.onclick = () => {
        el.remove();
        run();
      };
      row.append(button);
    }
    body.append(row);
  }
  const close = iconButton("close", "Dismiss", "notice-close", 13);
  close.onclick = () => {
    el.remove();
    onClose?.();
  };
  el.append(body, close);
  box.append(el);
}

function paneFailed(err: unknown) {
  console.error(err);
  notice("pane", `Could not open a pane: ${err}`, "error");
}

async function newTab() {
  if (!selected) return;
  const r = await request({ op: "new_tab", workspace: selected }).catch(paneFailed);
  if (r?.pane) focusWhenShown(r.pane);
}

async function split(dir: "row" | "column") {
  const pane = targetPane();
  if (!pane) return newTab();
  const r = await request({ op: "split", pane, dir }).catch(paneFailed);
  if (r?.pane) focusWhenShown(r.pane);
}

function focusWhenShown(pane: Id) {
  pendingFocus = pane;
  claimPendingFocus();
  if (!pendingFocus) render();
}

function closePane() {
  const pane = targetPane();
  if (pane) request({ op: "close_pane", pane }).catch(console.error);
}

/// Cmd+T/D/Shift+D/W on macOS; Ctrl+Shift+T/D/E/W on Linux (Ctrl+Shift+D can't also carry a second Shift).
function shortcut(e: KeyboardEvent) {
  if (e.key === "Escape") closeMenu();
  if (editing || document.querySelector("dialog[open]")) return;
  const mod = isMac ? e.metaKey && !e.ctrlKey && !e.altKey : e.ctrlKey && e.shiftKey && !e.metaKey && !e.altKey;
  if (!mod) return;
  const key = e.key.toLowerCase();
  const action =
    key === "t"
      ? newTab
      : key === "d"
        ? () => split(isMac && e.shiftKey ? "column" : "row")
        : key === "e" && !isMac
          ? () => split("column")
          : key === "w"
            ? () => (fileInFront() ? viewer.close() : closePane())
            : key === "b"
              ? () => side.toggle()
              : null;
  if (!action) return;
  e.preventDefault();
  e.stopPropagation();
  if (!e.repeat) Promise.resolve(action()).catch(console.error);
}

let openSpawn: (preset?: { folder?: string; worktree?: boolean }) => void = () => {};

function setupSpawnDialog() {
  const dialog = $<HTMLDialogElement>("spawn");
  const form = $<HTMLFormElement>("spawn-form");
  const error = $("spawn-error");
  const create = $<HTMLButtonElement>("create");
  let folder: string | null = null;
  /// `auto` follows the folder's color, else the setting; `none`, a palette name, `random` or `#rrggbb` is explicit.
  let colorChoice = "auto";
  const autoColor = () =>
    folderSpawnColor(folders.find((f) => f.path === folder)?.color, workspaceSettings.folder_color);

  const custom = document.createElement("input");
  custom.type = "color";
  custom.tabIndex = -1;
  const customChip = document.createElement("label");
  customChip.className = "chip dot";
  customChip.title = "Custom…";
  customChip.textContent = "…";
  customChip.append(custom);
  custom.onchange = () => {
    colorChoice = custom.value;
    showColors();
  };
  const chip = (value: string, label: string, title: string, swatch?: string) => {
    const b = document.createElement("button");
    b.type = "button";
    b.className = swatch ? "chip dot" : "chip";
    b.dataset.color = value;
    b.title = title;
    b.setAttribute("role", "radio");
    if (swatch) b.style.background = swatch;
    else b.textContent = label;
    b.onclick = () => {
      colorChoice = value;
      showColors();
    };
    return b;
  };
  $("spawn-colors").replaceChildren(
    chip("auto", "Auto", "The folder's color, else the one in Settings → Workspaces"),
    chip("none", "None", "No color"),
    ...WORKSPACE_COLORS.map((c) => chip(c, c, c[0].toUpperCase() + c.slice(1), workspaceColor(c))),
    chip("random", "Random", "A random color", chipBackground("random")),
    customChip,
  );
  const showColors = () => {
    for (const b of $("spawn-colors").querySelectorAll<HTMLElement>("[data-color]")) {
      b.setAttribute("aria-checked", String(b.dataset.color === colorChoice));
    }
    const isCustom = colorChoice.startsWith("#");
    customChip.setAttribute("aria-checked", String(isCustom));
    customChip.style.background = isCustom ? colorChoice : "";
    customChip.textContent = isCustom ? "" : "…";
    customChip.append(custom);
    const auto = autoColor();
    $("spawn-color-note").textContent =
      colorChoice === "auto" ? `Auto: ${auto ?? "none"}, from the folder's color, else Settings → Workspaces.` : "";
  };

  const choose = async (dir: string) => {
    folder = dir;
    $("folder").textContent = tilde(dir);
    $("folder").title = dir;
    showColors();
    const root = await invoke<string | null>("git_root", { path: dir });
    $("git").hidden = !root;
  };

  /// One-click picks from the folders ftmd remembers, most recently used first.
  const showRecent = () => {
    $("recent").replaceChildren(
      ...folders.slice(0, 10).map((f) => {
        const b = document.createElement("button");
        b.type = "button";
        b.className = "recent" + (f.path === folder ? " chosen" : "");
        b.textContent = tilde(f.path);
        b.title = f.path;
        b.onclick = () => choose(f.path).then(showRecent).catch(console.error);
        return b;
      }),
    );
  };

  openSpawn = (preset = {}) => {
    form.reset();
    folder = null;
    colorChoice = "auto";
    custom.value = WORKSPACE_PALETTE.blue;
    showColors();
    $("folder").textContent = "none";
    $("git").hidden = true;
    error.textContent = "";
    showRecent();
    if (preset.folder) {
      choose(preset.folder)
        .then(() => {
          showRecent();
          (form.elements.namedItem("worktree") as HTMLInputElement).checked = !!preset.worktree;
          if (preset.worktree) (form.elements.namedItem("branch") as HTMLInputElement).focus();
        })
        .catch(console.error);
    }
    dialog.showModal();
  };
  $("add").onclick = () => openSpawn();

  $("pick").onclick = async () => {
    try {
      const dir = await open({ directory: true, defaultPath: folder ?? undefined });
      if (typeof dir === "string") await choose(dir);
      showRecent();
    } catch (err) {
      console.error(err);
      error.textContent = String(err);
    }
  };

  create.onclick = async (e) => {
    e.preventDefault();
    if (!folder) {
      error.textContent = "Pick a folder first.";
      return;
    }
    const data = new FormData(form);
    const text = (k: string) => ((data.get(k) as string | null) ?? "").trim() || null;
    const worktree = !$("git").hidden && data.get("worktree") === "on";
    if (worktree && !text("branch")) {
      error.textContent = "A worktree needs a branch name.";
      return;
    }
    create.disabled = true;
    error.textContent = worktree ? "Creating worktree…" : "";
    try {
      const r = await request({
        op: "spawn",
        kind: data.get("kind"),
        name: text("name"),
        parent: null,
        cwd: folder,
        worktree_branch: worktree ? text("branch") : null,
        base: worktree ? text("base") : null,
        copy_changes: worktree && data.get("copy") === "on",
        brief: null,
        color: colorChoice === "auto" ? autoColor() : colorChoice === "none" ? null : colorChoice,
      });
      selected = r.workspace.id;
      dialog.close();
      render();
    } catch (err) {
      error.textContent = String(err);
    } finally {
      create.disabled = false;
    }
  };
}

invoke("ensure_on_screen").catch(console.error);
window.addEventListener("keydown", shortcut, true);
window.addEventListener("mousedown", (e) => {
  if (!(e.target as HTMLElement).closest("#menu")) closeMenu();
});
window.addEventListener("blur", closeMenu);
window.addEventListener("focus", () => {
  markSelectedSeen();
  refreshAllGit().catch(console.error);
});
setInterval(() => refreshAllGit().catch(console.error), 10_000);
new ResizeObserver(() => requestAnimationFrame(fitVisible)).observe($("panes"));

/// The pane slot under a file drag. wry reports GTK widget and AppKit view coordinates, which are CSS pixels despite
/// the event's `PhysicalPosition` type.
function dropSlot(x: number, y: number): HTMLElement | null {
  return document.elementFromPoint(x, y)?.closest<HTMLElement>(".slot[data-pane]") ?? null;
}

function markDropSlot(slot: HTMLElement | null) {
  document.querySelectorAll(".slot.drop-target").forEach((s) => {
    if (s !== slot) s.classList.remove("drop-target");
  });
  slot?.classList.add("drop-target");
}

getCurrentWebview()
  .onDragDropEvent(({ payload }) => {
    if (payload.type === "leave") return markDropSlot(null);
    const slot = dropSlot(payload.position.x, payload.position.y);
    if (payload.type !== "drop") return markDropSlot(slot);
    markDropSlot(null);
    const pane = slot?.dataset.pane;
    const v = pane && views.get(pane);
    if (!pane || !v) return;
    setFocus(pane);
    v.term.paste(dropText(payload.paths));
    v.term.focus();
  })
  .catch(console.error);
for (const el of document.querySelectorAll<HTMLElement>("[data-icon]")) el.prepend(icon(el.dataset.icon as IconName));
setupFilters();
setupSidebarResize();
setupSpawnDialog();
setupSettingsDialog();
invoke<{
  terminal: TerminalSettings;
  theme: ThemeSettings;
  sounds: SoundSettings;
  updates: Partial<UpdateSettings>;
  workspaces?: Partial<WorkspaceSettings>;
  notifications?: { enabled?: boolean };
  tasks?: { enabled?: boolean };
  prs?: { enabled?: boolean | null };
}>("get_settings")
  .then((loaded) => {
    updateSettings = { check: loaded.updates.check ?? null, channel: loaded.updates.channel ?? null };
    settings = loaded.terminal;
    themeSettings = loaded.theme;
    soundSettings = loaded.sounds;
    workspaceSettings = { folder_color: loaded.workspaces?.folder_color ?? "" };
    notificationsEnabled = loaded.notifications?.enabled ?? true;
    tasksEnabled = loaded.tasks?.enabled ?? true;
    prsEnabled = loaded.prs?.enabled ?? true;
    side.render();
    renderSidebar();
    applyThemeNamed(wantedTheme(themeSettings)).catch(console.error);
    return applySettings();
  })
  .catch(console.error);
render();

const events = listen<FtmEvent[]>("ftm-events", ({ payload }) => payload.forEach(onEvent));

function onEvent(payload: FtmEvent) {
  if (payload.event === "workspaces") {
    onWorkspaces(payload.workspaces);
  } else if (payload.event === "folders") {
    folders = payload.folders;
    folderOrder = payload.order ?? [];
    refreshGit(folders.map((f) => f.path).filter((p) => !gitInfo.has(p))).catch(console.error);
    renderSidebar();
  } else if (payload.event === "tasks") {
    onTasks(payload.tasks).catch(console.error);
  } else if (payload.event === "prs") {
    onPrs(payload.prs).catch(console.error);
  } else if (payload.event === "show") {
    viewer.open(payload.workspace, payload.path, { focus: false });
    renderSidebar();
  } else if (payload.event === "update_blocked") {
    const build = payload.version ? `FTM ${payload.version}` : "A new FTM build";
    notice(
      "update",
      `${build} is installed, but ftmd cannot switch to it without closing your sessions (${payload.reason}). Restarting ftmd finishes the update and closes every pane.`,
    );
  } else if (payload.event === "output" && live.has(payload.pane)) {
    const v = view(payload.pane);
    const shown = shownPanes.has(payload.pane);
    const start = performance.now();
    const parsed = (bytes: number) => perf.write(bytes, shown, shown ? performance.now() - start : undefined);
    if (payload.reset) {
      v.term.reset();
      v.kitty.reset();
      v.wheel.reset();
      v.images.reset();
      v.replaying++;
      const data = v.images.feed(decode(payload.data));
      v.term.write(data, () => {
        v.replaying--;
        parsed(data.length);
      });
    } else {
      const data = v.images.feed(decode(payload.data));
      v.term.write(data, () => parsed(data.length));
    }
  }
}

/// Whether the daemon, as of the last (re)connect, is at least as new as the app; an older one may not know how to
/// run a command.
let daemonCurrent = false;

// Each (re)connect of the event stream reports the daemon's version, then replays any update_blocked.
const daemon = listen<{ version: string; app_version: string }>("ftm-daemon", ({ payload }) => {
  daemonCurrent = compareVersions(payload.version, payload.app_version) >= 0;
  notice("subscribe", null);
  notice("update", null);
  notice("version", versionNotice(payload.version, payload.app_version));
});
// The stream keeps retrying in the background; without it the sidebar stays empty, so say why.
const daemonError = listen<string>("ftm-daemon-error", ({ payload }) => {
  console.error("ftmd event stream", payload);
  notice("subscribe", `Could not connect to ftmd: ${payload}\n\nRetrying…`, "error");
});
Promise.all([events, daemon, daemonError])
  .then(() => invoke("subscribe"))
  .catch((err) => console.error("subscribing to ftmd events", err));

interface Release {
  version: string;
  channel: Channel;
  switch: boolean;
  install: { kind: string };
  page: string;
  download: string | null;
  how: string;
  commands: string | null;
  script: string | null;
  prompt: boolean;
}

const releaseName = (r: Release) => `${r.channel === "nightly" ? "FTM Nightly" : "FTM"} ${r.version}`;
const releaseKey = (r: Release) => `${r.channel} ${r.version}`;

const IGNORED_RELEASE = "ftm.dismissedRelease";

function ignoredRelease(): string | null {
  try {
    return localStorage.getItem(IGNORED_RELEASE);
  } catch {
    return null;
  }
}

function ignoreRelease(release: Release) {
  try {
    localStorage.setItem(IGNORED_RELEASE, release.version);
  } catch {}
  notice("release", null);
}

/// The release last brought up this session, so the hourly check doesn't ask again about one that is open, put off
/// or being installed.
let shownRelease: string | null = null;

let lastCheck: UpdateCheck | null = null;
let checking = false;

function renderUpdateStatus() {
  const status = $("update-status");
  $<HTMLButtonElement>("update-now").disabled = checking;
  status.textContent = checking ? "Checking…" : lastCheck ? checkStatus(lastCheck, new Date()) : "";
  status.classList.toggle("error", !checking && lastCheck !== null && "error" in lastCheck);
}

$("update-now").onclick = async () => {
  checking = true;
  renderUpdateStatus();
  try {
    await checkForRelease(true);
  } finally {
    checking = false;
    renderUpdateStatus();
  }
};

/// A manual check (the Updates tab's button) opens the dialog for any release on offer, ignored or already shown.
async function checkForRelease(manual = false) {
  let checked: { current: string; update: Release | null } | null;
  try {
    checked = await invoke("check_update", { manual });
  } catch (err) {
    lastCheck = { at: new Date(), error: String(err) };
    renderUpdateStatus();
    if (!manual) console.error("update check", err);
    return;
  }
  if (checked) {
    lastCheck = { at: new Date(), ...checked };
    renderUpdateStatus();
  }
  const release = checked?.update ?? null;
  if (manual && release) {
    shownRelease = releaseKey(release);
    showRelease(release);
    return;
  }
  if (!release || release.version === ignoredRelease()) {
    shownRelease = null;
    notice("release", null);
    return;
  }
  if (releaseKey(release) === shownRelease) return;
  shownRelease = releaseKey(release);
  if (release.prompt) {
    showRelease(release);
  } else {
    releaseNotice(release);
  }
}

const switchWarning = (release: Release) =>
  release.switch
    ? "Switching channels starts a fresh daemon: open panes and sessions stay with this one and don't carry over."
    : "";

/// The quiet form: a notice that reopens the dialog.
function releaseNotice(release: Release) {
  const name = releaseName(release);
  notice("release", release.switch ? `${name} is available to switch to.` : `${name} is available.`, "info", [
    [release.switch ? "Switch…" : "Update…", () => showRelease(release)],
    ["Ignore", () => ignoreRelease(release)],
  ]);
}

function showRelease(release: Release) {
  const dialog = $<HTMLDialogElement>("release");
  const name = releaseName(release);
  notice("release", null);
  $("release-title").textContent = release.switch ? `Switch to ${name}?` : `${name} is available`;
  $("release-fresh").textContent = switchWarning(release);
  $("release-how").textContent = release.how;
  $("release-commands").textContent = release.commands ?? "";
  const go = $<HTMLButtonElement>("release-go");
  const close = (then?: () => void) => {
    dialog.onclose = null;
    dialog.close();
    then?.();
  };
  const script = release.script;
  if (script) {
    go.textContent = release.switch ? "Switch" : "Update";
    go.onclick = () => close(() => installRelease(release, script));
  } else if (release.download) {
    const url = release.download;
    go.textContent = "Download";
    go.onclick = () => openUrl(url);
  } else {
    go.textContent = "Open release";
    go.onclick = () => openUrl(release.page);
  }
  $("release-page").hidden = !script && !release.download;
  $("release-page").onclick = () => openUrl(release.page);
  $("release-ignore").onclick = () => close(() => ignoreRelease(release));
  $("release-later").onclick = () => close(() => releaseNotice(release));
  // Escape counts as Later.
  dialog.onclose = () => {
    dialog.onclose = null;
    releaseNotice(release);
  };
  if (!dialog.open) dialog.showModal();
  go.focus();
}

function openUrl(url: string) {
  invoke("open_url", { url }).catch((err) => notice("release", `Could not open ${url}: ${err}`, "error"));
}

/// Runs the install in a pane of its own, where the package manager shows its progress and sudo can ask for the
/// password.
async function installRelease(release: Release, script: string) {
  // An ftmd older than this app ignores the command and would open a bare shell.
  if (!daemonCurrent) {
    notice("release", `To install ${releaseName(release)}, run this in a terminal:\n\n${release.commands ?? script}`, "info");
    return;
  }
  try {
    const r = await request({
      op: "spawn",
      kind: "terminal",
      name: `${releaseName(release)} ${release.switch ? "switch" : "update"}`,
      parent: null,
      cwd: home || "/",
      worktree_branch: null,
      base: null,
      copy_changes: false,
      brief: null,
      command: script,
    });
    selected = r.workspace.id;
    render();
  } catch (err) {
    console.error(err);
    notice("release", `Could not start installing ${releaseName(release)}: ${err}`, "error");
  }
}

setTimeout(() => checkForRelease().catch(console.error), 10_000);
setInterval(() => checkForRelease().catch(console.error), 60 * 60 * 1000);
