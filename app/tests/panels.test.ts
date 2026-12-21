import assert from "node:assert/strict";
import { test } from "node:test";
import {
  activate,
  combineAll,
  defaultLayout,
  dropZones,
  type Layout,
  migrateLayout,
  type PanelId,
  parseLayout,
  placePanel,
  resizeSplit,
  reveal,
  setCollapsed,
  splitGroup,
  TAB_EDGE,
  visibleGroups,
} from "../src/panels.ts";

const all = () => true;
const lists = (id: PanelId) => id !== "file";
/// Groups in order: `+` joins tabs, `*` marks a shared group's active one, `-` a collapsed group.
const shape = (l: Layout) =>
  l.groups
    .map((g) => g.tabs.map((t) => t + (g.tabs.length > 1 && t === g.active ? "*" : "")).join("+") + (g.collapsed ? "-" : ""))
    .join(" ");

test("panels stack above and below each other", () => {
  const start = defaultLayout();
  assert.equal(shape(start), "file tasks prs");
  assert.equal(shape(placePanel(start, "prs", { before: "tasks" })), "file prs tasks");
  assert.equal(shape(placePanel(start, "file", { after: "prs" })), "tasks prs file");
  assert.equal(shape(placePanel(start, "tasks", { before: "tasks" })), "file tasks prs");
});

test("panels combine as tabs, showing the one that moved, and drag out again", () => {
  const tabs = placePanel(defaultLayout(), "prs", { tabs: "tasks" });
  assert.equal(shape(tabs), "file tasks+prs*");
  assert.equal(shape(placePanel(tabs, "prs", { before: "tasks" })), "file prs tasks");
  assert.equal(shape(placePanel(tabs, "tasks", { after: "prs" })), "file prs tasks");
  assert.equal(shape(splitGroup(tabs, "tasks")), "file tasks prs");
});

test("moving a collapsed panel opens it, and keeps its share of the height", () => {
  const sized = resizeSplit(setCollapsed(defaultLayout(), "tasks", true), "tasks", "prs", 0.75, 0);
  const moved = placePanel(sized, "tasks", { after: "prs" });
  assert.equal(shape(moved), "file prs tasks");
  assert.equal(moved.groups[2].size, 1.5);
});

test("combining everything leaves out a panel that is not there", () => {
  assert.equal(shape(combineAll(defaultLayout(), all)), "file*+tasks+prs");
  assert.equal(shape(combineAll(defaultLayout(), lists)), "file tasks*+prs");
  assert.equal(shape(combineAll(defaultLayout(), () => false)), "file tasks prs");
});

test("a missing panel is not drawn, and its group shows another tab without forgetting the choice", () => {
  const tabs = activate(combineAll(defaultLayout(), all), "file");
  const [group] = visibleGroups(tabs, lists);
  assert.deepEqual([group.tabs, group.active], [["tasks", "prs"], "tasks"]);
  assert.equal(visibleGroups(tabs, all)[0].active, "file");
  assert.deepEqual(visibleGroups(defaultLayout(), () => false), []);
});

test("revealing opens the side, the group and the tab", () => {
  const closed = setCollapsed(combineAll(defaultLayout(true), all), "file", true);
  for (const quiet of [false, true]) {
    const open = reveal(closed, "prs", quiet, all);
    assert.deepEqual([open.hidden, shape(open)], [false, "file+tasks+prs*"]);
  }
});

test("a quiet reveal never replaces a tab that is on screen", () => {
  const reading = { ...activate(combineAll(defaultLayout(), all), "tasks"), hidden: false };
  assert.equal(reveal(reading, "file", true, all), reading);
  assert.equal(shape(reveal(reading, "file", false, all)), "file*+tasks+prs");
  // On its own in the stack it covers nothing.
  const stacked = setCollapsed(defaultLayout(false), "file", true);
  assert.equal(shape(reveal(stacked, "file", true, all)), "file tasks prs");
});

test("a split keeps the rest of the stack's shares and a minimum for both sides", () => {
  const sizes = (l: Layout) => l.groups.map((g) => g.size);
  assert.deepEqual(sizes(resizeSplit(defaultLayout(), "file", "tasks", 0.5, 0.1)), [1.5, 1.5, 1]);
  assert.deepEqual(sizes(resizeSplit(defaultLayout(), "tasks", "prs", -3, 0.25)), [2, 0.5, 1.5]);
  // A side too short for both minimums is shared evenly.
  assert.deepEqual(sizes(resizeSplit(defaultLayout(), "tasks", "prs", 0.9, 0.8)), [2, 1, 1]);
});

test("a saved layout comes back, repaired where it is broken", () => {
  const l = setCollapsed(combineAll(defaultLayout(false), lists), "prs", true);
  assert.deepEqual(parseLayout(JSON.stringify(l)), l);
  const repaired = parseLayout('{"groups":[{"tabs":["prs","prs","maps"],"active":"maps","size":-1},null,{"tabs":[]}]}');
  assert.equal(repaired && shape(repaired), "prs file tasks");
  assert.deepEqual([repaired?.groups[0].size, repaired?.hidden], [1, false]);
  for (const bad of [null, "", "{", "null", "3", '{"groups":3}']) assert.equal(parseLayout(bad), null);
});

test("coming from the single panel, the side is open if that was", () => {
  const entry = (path: string | null, collapsed: boolean) => JSON.stringify({ w: { path, collapsed, recent: [] } });
  assert.equal(migrateLayout(null, null).hidden, true);
  assert.equal(migrateLayout("true", entry("/a.md", true)).hidden, true);
  assert.equal(migrateLayout("true", entry(null, false)).hidden, true);
  assert.equal(migrateLayout("true", entry("/a.md", false)).hidden, false);
  assert.equal(migrateLayout("false", null).hidden, false);
  for (const bad of ["{", "null", "[null]"]) assert.equal(migrateLayout(null, bad).hidden, true);
});

test("with one other panel, a drag lands above, below, or on the top edge as tabs", () => {
  const zones = dropZones([{ id: "prs", name: "PRs", top: 400, bottom: 440 }], 844);
  const at = (y: number) => zones.find((z) => y >= z.top && y < z.bottom)?.place;
  assert.deepEqual(at(0), { tabs: "prs" });
  assert.deepEqual(at(TAB_EDGE), { before: "prs" });
  assert.deepEqual(at(420), { before: "prs" });
  assert.deepEqual(at(500), { after: "prs" });
  assert.equal(at(844), undefined);
  assert.deepEqual(dropZones([], 800), []);
});

test("with two others, a drag also lands between them or on a header", () => {
  const others = [
    { id: "file", name: "File", top: 0, bottom: 40 },
    { id: "tasks", name: "Tasks", top: 300, bottom: 340 },
  ] as const;
  const zones = dropZones([...others], 944);
  const at = (y: number) => zones.find((z) => y >= z.top && y < z.bottom)?.place;
  assert.deepEqual(at(10), { tabs: "file" });
  assert.deepEqual(at(100), { before: "file" });
  assert.deepEqual(at(320), { tabs: "tasks" });
  assert.deepEqual(at(400), { before: "tasks" });
  assert.deepEqual(at(900), { after: "tasks" });
});
