import { contains, freeSpan, type Rect } from "./dock.ts";

export interface DropTarget {
  label: string;
  /// In the window's coordinates. Where targets overlap, the earlier one wins.
  rect: Rect;
  drop(): void;
}

export interface Draggable {
  name(): string;
  targets(): DropTarget[];
  /// The drag is over, dropped or not.
  done(): void;
}

/// Dragging panels between their places, with an outline over each place one can land. Pointer events rather than
/// HTML5 drag and drop, which Tauri's native file-drop handler intercepts.
export class PanelDrag {
  private readonly overlay = document.createElement("div");
  private press: { from: Draggable; x: number; y: number } | null = null;
  private drag: { from: Draggable; targets: DropTarget[]; over?: DropTarget } | null = null;
  /// Set between a drop and the click its release brings, so dropping a tab does not also select it.
  swallowClick = false;

  constructor() {
    this.overlay.id = "panel-drop";
    this.overlay.hidden = true;
    document.body.append(this.overlay);
    window.addEventListener(
      "keydown",
      (e) => {
        if (e.key !== "Escape" || !this.drag) return;
        e.preventDefault();
        e.stopPropagation();
        this.end(false);
      },
      true,
    );
    // An interrupted drag brings no release to its handle: the window lost focus, or a redraw replaced the handle, whose
    // lost capture is then reported on the document. After a drop there is no drag left to cancel.
    const interrupted = () => {
      if (this.drag) this.end(false);
    };
    window.addEventListener("blur", interrupted);
    document.addEventListener("lostpointercapture", interrupted);
  }

  get active(): boolean {
    return this.drag !== null;
  }

  /// Lets `handle` drag `from`, except by the buttons in an `.actions` group.
  attach(handle: HTMLElement, from: Draggable) {
    const onAction = (e: Event) => !!(e.target as HTMLElement).closest(".actions");
    handle.addEventListener("mousedown", (e) => {
      // Keeps the keyboard in a reply box while its panel is dragged.
      if (!onAction(e)) e.preventDefault();
    });
    handle.addEventListener("pointerdown", (e) => {
      this.press = e.button === 0 && !onAction(e) ? { from, x: e.clientX, y: e.clientY } : null;
    });
    handle.addEventListener("pointermove", (e) => {
      if (!this.drag && !this.begin(handle, from, e)) return;
      this.move(e.clientX, e.clientY);
    });
    handle.addEventListener("pointerup", () => {
      this.press = null;
      if (this.drag) this.end(true);
    });
    handle.addEventListener("pointercancel", () => {
      this.press = null;
      if (this.drag) this.end(false);
    });
  }

  private begin(handle: HTMLElement, from: Draggable, e: PointerEvent): boolean {
    const press = this.press;
    if (press?.from !== from || e.buttons === 0 || Math.hypot(e.clientX - press.x, e.clientY - press.y) < 4) return false;
    const targets = from.targets();
    if (!targets.length) return false;
    this.drag = { from, targets };
    handle.setPointerCapture(e.pointerId);
    // The frame under the pointer would otherwise take the moves.
    document.body.classList.add("dragging-panel");
    const ghost = document.createElement("div");
    ghost.className = "drag-ghost";
    ghost.textContent = from.name();
    // Later targets lie under earlier ones.
    const zones = [...targets].reverse().map((t, i) => {
      const zone = document.createElement("div");
      zone.className = "drop-zone";
      const label = document.createElement("span");
      label.textContent = t.label;
      const span = freeSpan(t.rect, targets.slice(0, targets.length - 1 - i).map((o) => o.rect));
      label.style.top = `${span.top}px`;
      label.style.height = `${span.height}px`;
      zone.append(label);
      for (const side of ["left", "top", "width", "height"] as const) zone.style[side] = `${t.rect[side]}px`;
      return zone;
    });
    this.overlay.replaceChildren(...zones, ghost);
    this.overlay.hidden = false;
    return true;
  }

  private move(x: number, y: number) {
    const drag = this.drag;
    if (!drag) return;
    drag.over = drag.targets.find((t) => contains(t.rect, x, y));
    const at = drag.over ? drag.targets.length - 1 - drag.targets.indexOf(drag.over) : -1;
    for (const [i, el] of [...this.overlay.children].entries()) el.classList.toggle("over", i === at);
    const ghost = this.overlay.lastElementChild as HTMLElement;
    const left = Math.min(x + 10, window.innerWidth - ghost.offsetWidth - 4);
    ghost.style.transform = `translate(${left}px, ${y + 10}px)`;
  }

  private end(dropped: boolean) {
    const drag = this.drag;
    this.drag = null;
    this.press = null;
    document.body.classList.remove("dragging-panel");
    this.overlay.hidden = true;
    this.overlay.replaceChildren();
    this.swallowClick = true;
    setTimeout(() => (this.swallowClick = false));
    drag?.from.done();
    if (dropped) drag?.over?.drop();
  }
}
