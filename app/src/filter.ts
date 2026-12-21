import { statusDot, type Tracked } from "./finish.ts";

export type FilterKey = "needs" | "unread" | "working";

/// The sidebar header's filters, left to right. `state` is what `statusDot` calls it.
export const FILTERS: { key: FilterKey; state: string; label: string; empty: string }[] = [
  { key: "needs", state: "needs_input", label: "Needs you", empty: "Nothing needs you." },
  { key: "unread", state: "unseen", label: "Unread", empty: "Nothing unread." },
  { key: "working", state: "working", label: "Working", empty: "Nothing is working." },
];

type Row = Pick<Tracked, "id" | "kind" | "status" | "unseen"> & { parent: string | null };

const keyOf = (w: Row): FilterKey | undefined => FILTERS.find((f) => f.state === statusDot(w).state)?.key;

/// How many workspaces each filter matches; a workspace counts for at most one.
export function filterCounts(list: Row[]): Record<FilterKey, number> {
  const counts = { needs: 0, unread: 0, working: 0 };
  for (const w of list) {
    const key = keyOf(w);
    if (key) counts[key]++;
  }
  return counts;
}

/// The workspaces `key` matches, and those the sidebar shows for it: the matches and every ancestor of one.
export function filterRows(list: Row[], key: FilterKey): { hits: Set<string>; shown: Set<string> } {
  const byId = new Map(list.map((w) => [w.id, w]));
  const hits = new Set(list.filter((w) => keyOf(w) === key).map((w) => w.id));
  const shown = new Set(hits);
  for (const id of hits) {
    let parent = byId.get(id)?.parent;
    while (parent && byId.has(parent) && !shown.has(parent)) {
      shown.add(parent);
      parent = byId.get(parent)?.parent;
    }
  }
  return { hits, shown };
}
