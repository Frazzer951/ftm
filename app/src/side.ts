import { icon, iconButton, type IconName } from "./icons.ts";
import {
  activate,
  combineAll,
  dropZones,
  type Group,
  type Layout,
  migrateLayout,
  type PanelId,
  parseLayout,
  placePanel,
  resizeSplit,
  reveal,
  setCollapsed,
  splitGroup,
  visibleGroups,
  type Zone,
  zoneAt,
} from "./panels.ts";
import { tabTarget } from "./tabs.ts";

/// A menu entry: its label, what it does, and optionally a color swatch before the label or a check mark after it.
export type MenuItem = [string, () => void, { swatch?: string; checked?: boolean }?];

export interface SidePanel {
  id: PanelId;
  name: string;
  icon: IconName;
  /// The panel's contents. Never moved in the DOM, which would reload a frame and drop focus.
  el: HTMLElement;
  /// Whether the panel exists right now; one that does not keeps its place.
  available(): boolean;
  /// The header's title and tooltip.
  title(): { text: string; tooltip: string };
  /// The number beside the title, or null for a panel that counts nothing.
  count(): { n: number; urgent: boolean; tooltip: string } | null;
  /// Marks the panel as having something new.
  unread(): boolean;
  close?(): void;
  menu(): MenuItem[];
  /// Told on every render whether the contents are on screen.
  shown(visible: boolean): void;
}

const LAYOUT_KEY = "ftm.side";
const WIDTH_KEY = "ftm.viewerWidth";
const WIDTH_DEFAULT = 480;
const WIDTH_MIN = 240;
/// The least height a drag leaves an open panel.
const PANEL_MIN = 60;

const stored = (key: string): string | null => {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
};

const store = (key: string, value: string | null) => {
  try {
    if (value === null) localStorage.removeItem(key);
    else localStorage.setItem(key, value);
  } catch {
    // Storage is a convenience; losing it only loses the layout.
  }
};

function div(className: string, ...children: (Node | string)[]): HTMLDivElement {
  const el = document.createElement("div");
  el.className = className;
  el.append(...children);
  return el;
}

/// The window's right side: Tasks, PRs and the file viewer as panels that stack, collapse to their headers or share a
/// header as tabs, the same for every workspace. Hidden, it is a strip with an icon and count per panel. The contents
/// stay where they are in the DOM; `order` and flex put them under their headers, which are rebuilt on change.
export class Side {
  private layout: Layout;
  private drawn = "";
  private readonly strip = div("side-strip");
  private readonly overlay = div("side-drop");
  private heads: HTMLElement[] = [];
  /// A press or drag in a header is under way: rebuilding the header would drop its click or its pointer capture.
  private held = false;
  private drag: { id: PanelId; name: string; x: number; y: number; moved: boolean; zones: Zone[]; zone?: Zone } | null = null;
  private swallowClick = false;
  /// The reply box that had the keyboard when its panel left the screen.
  private parked: { id: PanelId; task: string; start: number; end: number } | null = null;

  constructor(
    private readonly root: HTMLElement,
    private readonly panels: SidePanel[],
    private readonly shortcut: string,
    private readonly showMenu: (x: number, y: number, items: MenuItem[]) => void,
  ) {
    this.layout = parseLayout(stored(LAYOUT_KEY)) ?? migrateLayout(stored("ftm.tasksCollapsed"), stored("ftm.viewer"));
    for (const p of panels) p.el.classList.add("side-body");
    const resize = div("resize");
    resize.title = "Drag to resize, double-click to reset";
    this.setupResize(resize);
    this.overlay.hidden = true;
    root.replaceChildren(resize, this.strip, ...panels.map((p) => p.el), this.overlay);
    const release = () => {
      if (!this.held || this.drag?.moved) return;
      this.held = false;
      this.drag = null;
      // After the click the release brings.
      setTimeout(() => this.render());
    };
    window.addEventListener("pointerup", release);
    window.addEventListener("pointercancel", release);
    window.addEventListener("blur", release);
    window.addEventListener("keydown", (e) => {
      if (e.key !== "Escape" || !this.drag?.moved) return;
      e.preventDefault();
      e.stopPropagation();
      this.endDrag(false);
    }, true);
  }

  /// Hides or shows the whole side.
  toggle() {
    this.set({ ...this.layout, hidden: !this.layout.hidden });
  }

  /// See `reveal` in panels.ts.
  reveal(id: PanelId, quiet = false) {
    this.set(reveal(this.layout, id, quiet, this.available));
  }

  private available = (id: PanelId) => !!this.panel(id)?.available();
  private panel = (id: PanelId) => this.panels.find((p) => p.id === id) as SidePanel;

  private set(layout: Layout) {
    this.layout = layout;
    store(LAYOUT_KEY, JSON.stringify(layout));
    this.render();
  }

  render() {
    const groups = visibleGroups(this.layout, this.available);
    const hidden = this.layout.hidden;
    this.root.hidden = !groups.length;
    this.root.classList.toggle("strip-only", hidden);
    const shown = new Map(hidden ? [] : groups.flatMap((g, i) => (g.collapsed ? [] : [[g.active, i] as const])));
    this.parkFocus(shown);
    for (const p of this.panels) {
      const at = shown.get(p.id);
      p.el.hidden = at === undefined;
      if (at === undefined) continue;
      p.el.style.order = `${at * 2 + 1}`;
      p.el.style.flex = `${groups[at].size} 1 0`;
    }
    this.renderHeads(groups, hidden);
    for (const p of this.panels) p.shown(shown.has(p.id));
    this.restoreFocus(shown);
  }

  private renderHeads(groups: Group[], hidden: boolean) {
    if (this.held) return;
    const facts = (id: PanelId) => {
      const p = this.panel(id);
      return [id, p.title(), p.count(), p.unread()];
    };
    const key = JSON.stringify([hidden, groups.map((g) => [g.active, g.collapsed, g.tabs.map(facts)])]);
    if (key === this.drawn) return;
    this.drawn = key;
    const active = document.activeElement;
    const act = active instanceof HTMLElement && this.root.contains(active) ? active.dataset.act : undefined;
    for (const head of this.heads) head.remove();
    this.heads = hidden ? [] : groups.map((g, i) => this.head(groups, g, i));
    this.root.append(...this.heads);
    this.strip.replaceChildren(...(hidden ? groups.flatMap((g) => g.tabs).map((id) => this.stripButton(id)) : []));
    if (act) this.root.querySelector<HTMLElement>(`[data-act="${act}"]`)?.focus();
  }

  private countMark(p: SidePanel): HTMLElement[] {
    const count = p.count();
    if (count) {
      const mark = document.createElement("span");
      mark.className = "side-count";
      mark.classList.toggle("urgent", count.urgent);
      mark.textContent = `${count.n}`;
      mark.title = count.tooltip;
      return [mark];
    }
    if (!p.unread()) return [];
    const mark = document.createElement("span");
    mark.className = "side-new";
    mark.title = "Not looked at yet";
    return [mark];
  }

  private stripButton(id: PanelId): HTMLElement {
    const p = this.panel(id);
    const count = p.count();
    const b = document.createElement("button");
    b.type = "button";
    b.dataset.act = `strip-${id}`;
    b.title = `Show ${p.title().tooltip}`;
    b.setAttribute("aria-label", `Show ${p.name}${count ? `: ${count.n}` : ""}`);
    b.append(icon(p.icon, 15), ...this.countMark(p));
    b.onclick = () => this.reveal(id);
    return b;
  }

  private button(name: IconName, label: string, act: string, run: () => void): HTMLButtonElement {
    const b = iconButton(name, label);
    b.dataset.act = act;
    b.onclick = run;
    return b;
  }

  private head(groups: Group[], group: Group, at: number): HTMLElement {
    const id = group.active;
    const p = this.panel(id);
    const head = document.createElement("header");
    head.className = "side-head";
    head.classList.toggle("tabbed", group.tabs.length > 1);
    head.classList.toggle("first", at === 0);
    head.style.order = `${at * 2}`;
    head.dataset.panel = id;
    const upper = groups.slice(0, at).reverse().find((g) => !g.collapsed);
    const lower = groups.slice(at).find((g) => !g.collapsed);
    if (upper && lower) head.append(this.splitter(upper.active, lower.active));

    if (group.tabs.length > 1) {
      head.append(this.tabList(group));
    } else {
      const { text, tooltip } = p.title();
      const title = document.createElement("span");
      title.className = "title";
      title.textContent = text;
      title.title = tooltip;
      head.append(icon(p.icon), title, ...this.countMark(p));
      this.startDrag(head, id);
      head.ondblclick = (e) => {
        if (!(e.target as HTMLElement).closest("button, .split-handle")) this.set(setCollapsed(this.layout, id, !group.collapsed));
      };
    }
    const actions = div("actions");
    if (p.close) actions.append(this.button("close", `Close ${p.title().text}`, `close-${id}`, () => p.close?.()));
    actions.append(
      this.button(
        group.collapsed ? "chevron-right" : "chevron-down",
        group.collapsed ? "Expand" : "Collapse",
        `collapse-${id}`,
        () => this.set(setCollapsed(this.layout, id, !group.collapsed)),
      ),
    );
    if (group.tabs.length > 1) {
      actions.append(this.button("stack", "Stack these panels", "stack", () => this.set(splitGroup(this.layout, id))));
    } else if (at === 0 && groups.length > 1) {
      actions.append(this.button("combine", "Combine as tabs", "combine", () => this.set(combineAll(this.layout, this.available))));
    }
    const more = this.button("more", `${p.name} menu`, `menu-${id}`, () => {
      const r = more.getBoundingClientRect();
      this.showMenu(r.left, r.bottom, this.menu(groups, group, at));
    });
    actions.append(more);
    if (at === 0) actions.append(this.button("hide-right", `Hide the right side (${this.shortcut})`, "hide", () => this.toggle()));
    head.append(actions);
    return head;
  }

  /// Everything dragging does, and what the panel itself offers.
  private menu(groups: Group[], group: Group, at: number): MenuItem[] {
    const id = group.active;
    const place = (label: string, to: Parameters<typeof placePanel>[2]): MenuItem => [
      label,
      () => this.set(placePanel(this.layout, id, to)),
    ];
    const items: MenuItem[] = [
      [group.collapsed ? "Expand" : "Collapse", () => this.set(setCollapsed(this.layout, id, !group.collapsed))],
    ];
    if (group.tabs.length > 1) {
      items.push(["Stack these panels", () => this.set(splitGroup(this.layout, id))]);
      const rest = group.tabs.find((t) => t !== id) as PanelId;
      items.push(place("Stack above these tabs", { before: rest }), place("Stack below these tabs", { after: rest }));
    } else {
      if (at > 0) items.push(place("Move up", { before: groups[at - 1].active }));
      if (at < groups.length - 1) items.push(place("Move down", { after: groups[at + 1].active }));
    }
    for (const g of groups) if (g !== group) items.push(place(`Combine with ${this.names(g.tabs)} as tabs`, { tabs: g.active }));
    return [...this.panel(id).menu(), ...items];
  }

  private names = (ids: PanelId[]) => ids.map((id) => this.panel(id).name).join(" and ");

  private tabList(group: Group): HTMLElement {
    const list = div("side-tabs");
    list.setAttribute("role", "tablist");
    group.tabs.forEach((id, i) => {
      const p = this.panel(id);
      const { text, tooltip } = p.title();
      const tab = document.createElement("button");
      tab.type = "button";
      tab.className = "side-tab";
      tab.dataset.act = `tab-${id}`;
      tab.title = tooltip;
      tab.setAttribute("role", "tab");
      tab.setAttribute("aria-selected", String(id === group.active));
      tab.tabIndex = id === group.active ? 0 : -1;
      const label = document.createElement("span");
      label.className = "title";
      label.textContent = text;
      tab.append(icon(p.icon), label, ...this.countMark(p));
      const pick = () => this.set(setCollapsed(activate(this.layout, id), id, false));
      tab.onclick = () => {
        if (!this.swallowClick) pick();
      };
      tab.onkeydown = (e) => {
        const to = tabTarget(e.key, i, group.tabs.map(() => true));
        if (to === null) return;
        e.preventDefault();
        this.set(activate(this.layout, group.tabs[to]));
        this.root.querySelector<HTMLElement>(`[data-act="tab-${group.tabs[to]}"]`)?.focus();
      };
      this.startDrag(tab, id);
      list.append(tab);
    });
    return list;
  }

  /// Dragging the line above a header shares out the height of the nearest open panels on either side of it.
  private splitter(upper: PanelId, lower: PanelId): HTMLElement {
    const handle = div("split-handle");
    handle.title = "Drag to resize, double-click to even out";
    const height = (id: PanelId) => this.panel(id).el.getBoundingClientRect().height;
    let drag: { y: number; above: number; total: number } | null = null;
    handle.onpointerdown = (e) => {
      if (e.button !== 0) return;
      e.preventDefault();
      e.stopPropagation();
      drag = { y: e.clientY, above: height(upper), total: height(upper) + height(lower) };
      handle.setPointerCapture(e.pointerId);
      this.held = true;
      document.body.classList.add("splitting-side");
    };
    handle.onpointermove = (e) => {
      if (!drag || drag.total <= 0) return;
      const share = (drag.above + e.clientY - drag.y) / drag.total;
      this.set(resizeSplit(this.layout, upper, lower, share, PANEL_MIN / drag.total));
    };
    const end = () => {
      drag = null;
      document.body.classList.remove("splitting-side");
    };
    handle.onpointerup = end;
    handle.onpointercancel = end;
    handle.ondblclick = (e) => {
      e.stopPropagation();
      this.set(resizeSplit(this.layout, upper, lower, 0.5, 0));
    };
    return handle;
  }

  /// Lets `handle` drag panel `id` to another place on the side. Pointer events rather than HTML5 drag and drop, which
  /// Tauri's native file-drop handler intercepts.
  private startDrag(handle: HTMLElement, id: PanelId) {
    handle.addEventListener("mousedown", (e) => {
      // Keeps the keyboard in a reply box while its panel is dragged.
      if (!(e.target as HTMLElement).closest(".actions")) e.preventDefault();
    });
    handle.onpointerdown = (e) => {
      this.held = true;
      if (e.button !== 0 || (e.target as HTMLElement).closest(".actions")) return;
      this.drag = { id, name: this.panel(id).name, x: e.clientX, y: e.clientY, moved: false, zones: [] };
    };
    handle.onpointermove = (e) => {
      const drag = this.drag;
      if (!drag || drag.id !== id) return;
      if (!drag.moved) {
        if (e.buttons === 0 || Math.hypot(e.clientX - drag.x, e.clientY - drag.y) < 4) return;
        drag.zones = this.zones(id);
        if (!drag.zones.length) return;
        drag.moved = true;
        handle.setPointerCapture(e.pointerId);
        document.body.classList.add("dragging-panel");
        this.overlay.hidden = false;
      }
      const box = this.root.getBoundingClientRect();
      const inside = e.clientX >= box.left && e.clientX < box.right;
      drag.zone = inside ? zoneAt(drag.zones, e.clientY - box.top) : undefined;
      this.drawZones(drag, e.clientX - box.left, e.clientY - box.top);
    };
    handle.onpointerup = () => {
      if (this.drag?.moved) this.endDrag(true);
    };
    handle.onpointercancel = () => {
      if (this.drag?.moved) this.endDrag(false);
    };
  }

  private zones(id: PanelId): Zone[] {
    const top = this.root.getBoundingClientRect().top;
    const others = visibleGroups(this.layout, this.available).flatMap((g, i) => {
      const rest = g.tabs.filter((t) => t !== id);
      if (!rest.length) return [];
      const r = this.heads[i].getBoundingClientRect();
      return [{ id: rest[0], name: this.names(rest), top: r.top - top, bottom: r.bottom - top }];
    });
    return dropZones(others, this.root.clientHeight);
  }

  private drawZones(drag: { name: string; zones: Zone[]; zone?: Zone }, x: number, y: number) {
    if (this.overlay.childElementCount !== drag.zones.length + 1) {
      // Later zones lie under earlier ones.
      this.overlay.replaceChildren(
        ...[...drag.zones].reverse().map((z) => {
          const el = div("drop-zone", z.label);
          el.style.top = `${z.top}px`;
          el.style.height = `${z.bottom - z.top}px`;
          return el;
        }),
        div("drag-ghost", drag.name),
      );
    }
    const at = drag.zone ? drag.zones.length - 1 - drag.zones.indexOf(drag.zone) : -1;
    for (const [i, el] of [...this.overlay.children].entries()) el.classList.toggle("over", i === at);
    const ghost = this.overlay.lastElementChild as HTMLElement;
    ghost.style.transform = `translate(${x + 10}px, ${y + 10}px)`;
  }

  private endDrag(dropped: boolean) {
    const drag = this.drag;
    this.drag = null;
    this.held = false;
    document.body.classList.remove("dragging-panel");
    this.overlay.hidden = true;
    this.overlay.replaceChildren();
    // The release still brings a click to the tab that was dragged.
    this.swallowClick = true;
    setTimeout(() => (this.swallowClick = false));
    if (dropped && drag?.zone) this.set(placePanel(this.layout, drag.id, drag.zone.place));
    else this.render();
  }

  private parkFocus(shown: Map<PanelId, number>) {
    const active = document.activeElement;
    if (!(active instanceof HTMLTextAreaElement) || !active.dataset.task) return;
    const panel = this.panels.find((p) => p.el.contains(active));
    if (!panel || shown.has(panel.id)) return;
    this.parked = { id: panel.id, task: active.dataset.task, start: active.selectionStart, end: active.selectionEnd };
  }

  private restoreFocus(shown: Map<PanelId, number>) {
    const parked = this.parked;
    if (!parked || !shown.has(parked.id)) return;
    this.parked = null;
    const box = this.panel(parked.id).el.querySelector<HTMLTextAreaElement>(`textarea[data-task="${parked.task}"]`);
    box?.focus();
    box?.setSelectionRange(parked.start, parked.end);
  }

  private setupResize(handle: HTMLElement) {
    const set = (w: number) => document.documentElement.style.setProperty("--viewer-width", `${w}px`);
    const clamp = (w: number) => Math.round(Math.min(Math.max(w, WIDTH_MIN), window.innerWidth * 0.7));
    const saved = Number(stored(WIDTH_KEY));
    if (saved) set(clamp(saved));
    const save = (w: number) => store(WIDTH_KEY, w === WIDTH_DEFAULT ? null : String(w));
    let drag: { x: number; width: number; last: number } | null = null;
    handle.onpointerdown = (e) => {
      if (e.button !== 0) return;
      const width = this.root.getBoundingClientRect().width;
      drag = { x: e.clientX, width, last: width };
      handle.setPointerCapture(e.pointerId);
      // The frame under the pointer would otherwise take the moves.
      document.body.classList.add("resizing-side");
      e.preventDefault();
    };
    handle.onpointermove = (e) => {
      if (!drag) return;
      drag.last = clamp(drag.width - (e.clientX - drag.x));
      set(drag.last);
    };
    const end = () => {
      if (!drag) return;
      save(drag.last);
      drag = null;
      document.body.classList.remove("resizing-side");
    };
    handle.onpointerup = end;
    handle.onpointercancel = end;
    handle.ondblclick = () => {
      set(WIDTH_DEFAULT);
      save(WIDTH_DEFAULT);
    };
  }
}
