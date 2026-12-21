import { clampDockHeight, type Dock, DOCK_HEIGHT_DEFAULT, type DockPlace, dockTargets, parseDock } from "./dock.ts";
import type { Draggable, DropTarget, PanelDrag } from "./drag.ts";
import { icon, iconButton } from "./icons.ts";
import type { MenuItem, Side } from "./side.ts";
import type { Viewer } from "./viewer.ts";

const DOCK_KEY = "ftm.viewerDock";

export interface DockHost {
  side(): Side;
  /// The viewer's title and tooltip, and its menu.
  title(): { text: string; tooltip: string };
  menu(): MenuItem[];
  showMenu(x: number, y: number, items: MenuItem[]): void;
  /// As a tab: whether it is in front of the terminals, and putting it there or back.
  tabInFront(): boolean;
  bringTab(front: boolean): void;
  /// The viewer changed place, or is or is not on screen now.
  changed(): void;
}

/// Where the file viewer sits: a panel on the right side, a panel under the sidebar's lists, or a tab beside the
/// terminal tabs. One place for every workspace. Its element moves in the DOM only when the place changes, since a
/// frame reloads when it moves.
export class ViewerDock {
  private dock: Dock;
  private readonly title = document.createElement("span");
  private readonly fold: HTMLButtonElement;

  constructor(
    private readonly viewer: Viewer,
    private readonly els: { sidebar: HTMLElement; left: HTMLElement; tabs: HTMLElement; tab: HTMLElement; side: HTMLElement },
    private readonly drag: PanelDrag,
    private readonly host: DockHost,
  ) {
    let saved: string | null = null;
    try {
      saved = localStorage.getItem(DOCK_KEY);
    } catch {
      // The default place.
    }
    this.dock = parseDock(saved);

    const head = document.createElement("header");
    head.className = "side-head";
    this.title.className = "title";
    const close = iconButton("close", "Close the file");
    close.onclick = () => this.viewer.close();
    this.fold = iconButton("chevron-down", "Collapse");
    this.fold.onclick = () => this.set({ collapsed: !this.dock.collapsed });
    const more = iconButton("more", "File menu");
    more.onclick = () => this.openMenu(more);
    const actions = document.createElement("div");
    actions.className = "actions";
    actions.append(close, this.fold, more);
    head.append(this.splitter(), icon("file"), this.title, actions);
    this.makeDraggable(head);
    this.els.left.append(head);
    this.settle();
  }

  get place(): DockPlace {
    return this.dock.place;
  }

  moveTo(place: DockPlace) {
    if (place === this.dock.place) return;
    if (this.dock.place === "tab") this.host.bringTab(false);
    this.dock = { ...this.dock, place, collapsed: false };
    this.save();
    this.settle();
    if (place === "tab") this.host.bringTab(true);
    if (place === "right") this.host.side().reveal("file");
    this.host.changed();
  }

  /// Puts the viewer on screen. `quiet` when the file arrived on its own: as a tab it then stays behind the terminals.
  reveal(quiet: boolean) {
    if (this.dock.place === "right") this.host.side().reveal("file", quiet);
    else if (this.dock.place === "left") this.set({ collapsed: false });
    else if (!quiet) this.host.bringTab(true);
  }

  /// Draws the viewer in the sidebar or as a tab; the right side draws its own.
  render() {
    const { place, collapsed, height } = this.dock;
    const has = this.viewer.path() !== null;
    this.els.left.hidden = place !== "left" || !has;
    this.els.left.style.height = collapsed ? "" : `${height * 100}%`;
    const front = place === "tab" && has && this.host.tabInFront();
    this.els.tab.hidden = !front;
    if (place === "right") return;
    const { text, tooltip } = this.host.title();
    if (this.title.textContent !== text) this.title.textContent = text;
    this.title.title = tooltip;
    const label = collapsed ? "Expand" : "Collapse";
    if (this.fold.title !== label) {
      this.fold.title = label;
      this.fold.setAttribute("aria-label", label);
      this.fold.replaceChildren(icon(collapsed ? "chevron-right" : "chevron-down"));
    }
    const visible = has && (place === "left" ? !collapsed : front);
    this.viewer.body.hidden = !visible;
    this.viewer.update(visible);
  }

  /// "Move to" entries for the places the viewer is not in.
  moves(): MenuItem[] {
    const labels: [DockPlace, string][] = [
      ["left", "Move to the left sidebar"],
      ["tab", "Move to a tab"],
      ["right", "Move to the right side"],
    ];
    return labels.filter(([p]) => p !== this.dock.place).map(([p, label]) => [label, () => this.moveTo(p)]);
  }

  openMenu(from: HTMLElement) {
    const r = from.getBoundingClientRect();
    this.host.showMenu(r.left, r.bottom, this.host.menu());
  }

  /// Lets `handle`, the viewer's header or tab outside the right side, drag it.
  makeDraggable(handle: HTMLElement, done: () => void = () => {}) {
    const from: Draggable = {
      name: () => this.host.title().text,
      targets: () => [...this.targets(), ...this.host.side().targets("file")],
      done,
    };
    this.drag.attach(handle, from);
  }

  /// Places outside the right side's stack, for a drag that starts anywhere.
  targets(): DropTarget[] {
    const boxes = {
      sidebar: this.els.sidebar.getBoundingClientRect(),
      tabs: this.els.tabs.getBoundingClientRect(),
      window: { width: window.innerWidth, height: window.innerHeight },
    };
    return dockTargets(boxes, this.dock.place, this.host.side().open).map(({ place, label, rect }) => ({
      label,
      rect,
      drop: () => this.moveTo(place),
    }));
  }

  private settle() {
    const { side, left, tab } = this.els;
    this.viewer.relocate(this.dock.place === "right" ? side : this.dock.place === "left" ? left : tab);
  }

  private set(change: Partial<Dock>) {
    this.dock = { ...this.dock, ...change };
    this.save();
    this.render();
  }

  private save() {
    try {
      localStorage.setItem(DOCK_KEY, JSON.stringify(this.dock));
    } catch {
      // Only the place is lost.
    }
  }

  private splitter(): HTMLElement {
    const handle = document.createElement("div");
    handle.className = "split-handle actions";
    handle.title = "Drag to resize, double-click to reset";
    let grabbed: { y: number; height: number } | null = null;
    handle.onpointerdown = (e) => {
      if (e.button !== 0 || this.dock.collapsed) return;
      e.preventDefault();
      grabbed = { y: e.clientY, height: this.els.left.offsetHeight };
      handle.setPointerCapture(e.pointerId);
      document.body.classList.add("splitting-side");
    };
    handle.onpointermove = (e) => {
      if (!grabbed) return;
      const height = (grabbed.height + grabbed.y - e.clientY) / this.els.sidebar.clientHeight;
      this.set({ height: clampDockHeight(height) });
    };
    const end = () => {
      grabbed = null;
      document.body.classList.remove("splitting-side");
    };
    handle.onpointerup = end;
    handle.onpointercancel = end;
    handle.ondblclick = () => this.set({ height: DOCK_HEIGHT_DEFAULT });
    return handle;
  }
}
