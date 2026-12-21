// Where the file viewer sits, kept free of DOM use so it can be checked outside the app.

export type DockPlace = "right" | "left" | "tab";

export interface Dock {
  place: DockPlace;
  /// In the left sidebar: its share of the sidebar's height, and whether it is down to its header.
  height: number;
  collapsed: boolean;
}

export const DOCK_HEIGHT_MIN = 0.15;
export const DOCK_HEIGHT_MAX = 0.8;
export const DOCK_HEIGHT_DEFAULT = 0.45;

export const clampDockHeight = (share: number) => Math.min(Math.max(share, DOCK_HEIGHT_MIN), DOCK_HEIGHT_MAX);

/// The saved dock in `raw` (JSON); anything unreadable is the default, the right side.
export function parseDock(raw: string | null): Dock {
  let saved: Partial<Dock> | null = null;
  try {
    saved = JSON.parse(raw ?? "null");
  } catch {
    // Falls through to the default.
  }
  const height = saved?.height;
  return {
    place: saved?.place === "left" || saved?.place === "tab" ? saved.place : "right",
    height: typeof height === "number" && Number.isFinite(height) ? clampDockHeight(height) : DOCK_HEIGHT_DEFAULT,
    collapsed: saved?.collapsed === true,
  };
}

export interface Rect {
  left: number;
  top: number;
  width: number;
  height: number;
}

export const contains = (r: Rect, x: number, y: number) =>
  x >= r.left && x < r.left + r.width && y >= r.top && y < r.top + r.height;

/// The tallest part of `rect` that `over`, drawn on top of it, leaves uncovered, from its own top: room for a label.
export function freeSpan(rect: Rect, over: Rect[]): { top: number; height: number } {
  const bottom = rect.top + rect.height;
  const covers = over
    .filter((o) => o.left < rect.left + rect.width && o.left + o.width > rect.left && o.top < bottom && o.top + o.height > rect.top)
    .sort((a, b) => a.top - b.top);
  let best = { top: 0, height: 0 };
  let from = rect.top;
  for (const [top, end] of [...covers.map((o) => [o.top, o.top + o.height]), [bottom, bottom]]) {
    if (top - from > best.height) best = { top: from - rect.top, height: top - from };
    from = Math.max(from, end);
  }
  return best;
}

/// How wide the target for the right side is while it is a strip or not there.
const RIGHT_TARGET = 284;
const GAP = 6;

/// Where a dragged viewer can go besides the place it has: the lower part of the sidebar, the tab bar, and the right
/// edge of the window unless the right side is open and offers places of its own.
export function dockTargets(
  boxes: { sidebar: Rect; tabs: Rect; window: { width: number; height: number } },
  current: DockPlace,
  sideOpen: boolean,
): { place: DockPlace; label: string; rect: Rect }[] {
  const { sidebar, tabs, window } = boxes;
  const top = sidebar.height * (1 - DOCK_HEIGHT_DEFAULT);
  const targets: { place: DockPlace; label: string; rect: Rect }[] = [
    {
      place: "left",
      label: "Left sidebar",
      rect: { left: sidebar.left + GAP, top: sidebar.top + top, width: sidebar.width - 2 * GAP, height: sidebar.height - top - GAP },
    },
    {
      place: "tab",
      label: "Tab",
      rect: { left: tabs.left + GAP, top: tabs.top + 2, width: tabs.width - 2 * GAP, height: tabs.height - 4 },
    },
  ];
  if (!sideOpen) {
    const below = tabs.top + tabs.height + GAP;
    targets.push({
      place: "right",
      label: "Right side",
      rect: { left: window.width - RIGHT_TARGET - GAP, top: below, width: RIGHT_TARGET, height: window.height - below - GAP },
    });
  }
  return targets.filter((t) => t.place !== current);
}
