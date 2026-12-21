// The right side's layout, kept free of DOM use so it can be checked outside the app: a stack of groups, each one
// panel or several as tabs.

export type PanelId = "tasks" | "prs" | "file";
export const PANELS: readonly PanelId[] = ["file", "tasks", "prs"];

export interface Group {
  tabs: PanelId[];
  active: PanelId;
  collapsed: boolean;
  /// Share of the height among the open groups.
  size: number;
}

export interface Layout {
  groups: Group[];
  /// The whole side is down to its strip.
  hidden: boolean;
}

const single = (id: PanelId): Group => ({ tabs: [id], active: id, collapsed: false, size: id === "file" ? 2 : 1 });

export const defaultLayout = (hidden = true): Layout => ({ groups: PANELS.map(single), hidden });

const isPanel = (id: unknown): id is PanelId => (PANELS as readonly unknown[]).includes(id);

/// The saved layout in `raw` (JSON) with every panel in it exactly once, or null when there is none to read.
export function parseLayout(raw: string | null): Layout | null {
  let saved: { groups?: unknown; hidden?: unknown } | null;
  try {
    saved = JSON.parse(raw ?? "null");
  } catch {
    return null;
  }
  if (!saved || !Array.isArray(saved.groups)) return null;
  const placed = new Set<PanelId>();
  const groups: Group[] = [];
  for (const g of saved.groups as Partial<Group>[]) {
    const tabs = (Array.isArray(g?.tabs) ? g.tabs : []).filter((id) => isPanel(id) && !placed.has(id) && !!placed.add(id));
    if (!tabs.length) continue;
    groups.push({
      tabs,
      active: g.active && tabs.includes(g.active) ? g.active : tabs[0],
      collapsed: g.collapsed === true,
      size: typeof g.size === "number" && g.size > 0 && Number.isFinite(g.size) ? g.size : 1,
    });
  }
  for (const id of PANELS) if (!placed.has(id)) groups.push(single(id));
  return { groups, hidden: saved.hidden === true };
}

/// The first layout for someone coming from the single viewer panel: open if that panel was open, for the lists
/// (`ftm.tasksCollapsed`) or for any workspace's file (`ftm.viewer`).
export function migrateLayout(tasksCollapsed: string | null, viewer: string | null): Layout {
  let fileOpen = false;
  try {
    const entries = Object.values(JSON.parse(viewer ?? "{}") as Record<string, { path?: unknown; collapsed?: unknown } | null>);
    fileOpen = entries.some((e) => typeof e?.path === "string" && e.collapsed === false);
  } catch {
    // A corrupt entry says nothing about the panel.
  }
  return defaultLayout(tasksCollapsed !== "false" && !fileOpen);
}

/// The groups to draw while only `available` panels exist: the rest are left out, and a group whose active tab is
/// missing shows its first one.
export function visibleGroups(layout: Layout, available: (id: PanelId) => boolean): Group[] {
  return layout.groups.flatMap((g) => {
    const tabs = g.tabs.filter(available);
    return tabs.length ? [{ ...g, tabs, active: tabs.includes(g.active) ? g.active : tabs[0] }] : [];
  });
}

const groupOf = (layout: Layout, id: PanelId) => layout.groups.findIndex((g) => g.tabs.includes(id));

const edit = (layout: Layout, id: PanelId, change: Partial<Group>): Layout => ({
  ...layout,
  groups: layout.groups.map((g) => (g.tabs.includes(id) ? { ...g, ...change } : g)),
});

export const setCollapsed = (layout: Layout, id: PanelId, collapsed: boolean) => edit(layout, id, { collapsed });
export const activate = (layout: Layout, id: PanelId) => edit(layout, id, { active: id });

/// Brings `id` on screen. `quiet` is for a panel that wants attention by itself: it never takes the place of another
/// tab that is on screen.
export function reveal(layout: Layout, id: PanelId, quiet: boolean, available: (id: PanelId) => boolean): Layout {
  const group = visibleGroups(layout, available).find((g) => g.tabs.includes(id));
  if (quiet && group && !layout.hidden && !group.collapsed && group.active !== id) return layout;
  return { ...edit(layout, id, { active: id, collapsed: false }), hidden: false };
}

/// Where a panel goes: into a group of its own right before or after the one holding another panel, or in with that
/// one as a tab.
export type Place = { before: PanelId } | { after: PanelId } | { tabs: PanelId };

export function placePanel(layout: Layout, id: PanelId, place: Place): Layout {
  const target = "before" in place ? place.before : "after" in place ? place.after : place.tabs;
  if (target === id) return layout;
  const from = layout.groups[groupOf(layout, id)];
  const groups = layout.groups.flatMap((g) => {
    if (g !== from) return [g];
    const tabs = g.tabs.filter((t) => t !== id);
    return tabs.length ? [{ ...g, tabs, active: g.active === id ? tabs[0] : g.active }] : [];
  });
  const at = groups.findIndex((g) => g.tabs.includes(target));
  if ("tabs" in place) {
    groups[at] = { ...groups[at], tabs: [...groups[at].tabs, id], active: id, collapsed: false };
  } else {
    const own: Group = { ...(from.tabs.length === 1 ? from : single(id)), collapsed: false };
    groups.splice("before" in place ? at : at + 1, 0, own);
  }
  return { ...layout, groups };
}

/// Every available panel as tabs of one group, showing the first group's active one.
export function combineAll(layout: Layout, available: (id: PanelId) => boolean): Layout {
  const [first, ...rest] = visibleGroups(layout, available);
  if (!first) return layout;
  const moved = rest.flatMap((g) => g.tabs).reduce((l, id) => placePanel(l, id, { tabs: first.active }), layout);
  return activate(moved, first.active);
}

/// The tabs of `id`'s group as a stack, in tab order.
export function splitGroup(layout: Layout, id: PanelId): Layout {
  return {
    ...layout,
    groups: layout.groups.flatMap((g) => (g.tabs.includes(id) ? g.tabs.map(single) : [g])),
  };
}

/// Moves the line between two open groups to give the upper one `share` of their height, keeping at least `min` of it for each.
export function resizeSplit(layout: Layout, upper: PanelId, lower: PanelId, share: number, min: number): Layout {
  const [a, b] = [layout.groups[groupOf(layout, upper)], layout.groups[groupOf(layout, lower)]];
  const total = a.size + b.size;
  const low = Math.min(min, 0.5);
  const part = Math.min(Math.max(share, low), 1 - low);
  return edit(edit(layout, upper, { size: total * part }), lower, { size: total * (1 - part) });
}

export interface Zone {
  top: number;
  bottom: number;
  place: Place;
  label: string;
}

/// Height of the strip along the side's top edge that combines panels as tabs.
export const TAB_EDGE = 44;

/// Where a dragged panel can land among `others` (the groups on screen without it, top to bottom, each with its
/// header's extent) on a side `height` tall. The top edge and every header combine as tabs; the rest is split evenly
/// into the places in the stack. Earlier zones win.
export function dropZones(others: { id: PanelId; name: string; top: number; bottom: number }[], height: number): Zone[] {
  if (!others.length) return [];
  const [first] = others;
  const zones: Zone[] = [{ top: 0, bottom: TAB_EDGE, place: { tabs: first.id }, label: `Combine with ${first.name} as tabs` }];
  if (others.length > 1) {
    for (const o of others) {
      if (o.top >= TAB_EDGE) {
        zones.push({ top: o.top, bottom: o.bottom, place: { tabs: o.id }, label: `Combine with ${o.name} as tabs` });
      }
    }
  }
  const band = (height - TAB_EDGE) / (others.length + 1);
  for (let i = 0; i <= others.length; i++) {
    const last = i === others.length;
    zones.push({
      top: TAB_EDGE + band * i,
      bottom: TAB_EDGE + band * (i + 1),
      place: last ? { after: others[i - 1].id } : { before: others[i].id },
      label: i === 0 ? "Stack on top" : last ? "Stack below" : `Stack above ${others[i].name}`,
    });
  }
  return zones;
}

export const zoneAt = <Z extends { top: number; bottom: number }>(zones: Z[], y: number): Z | undefined =>
  zones.find((z) => y >= z.top && y < z.bottom);
