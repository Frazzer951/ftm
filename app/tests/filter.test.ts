import assert from "node:assert/strict";
import { test } from "node:test";
import { filterCounts, filterRows } from "../src/filter.ts";

const ws = (id: string, status: string, parent: string | null = null, unseen = false, kind = "agent") => ({
  id,
  kind,
  status,
  parent,
  unseen,
});

const tree = [
  ws("lead", "idle"),
  ws("worker", "working", "lead"),
  ws("asks", "needs_input", "worker"),
  ws("read", "idle", null, true),
  ws("shell", "starting", null, false, "terminal"),
];

test("each workspace counts once, unseen before its status", () => {
  assert.deepEqual(filterCounts(tree), { needs: 1, unread: 1, working: 1 });
  assert.deepEqual(filterCounts([ws("a", "needs_input", null, true)]), { needs: 0, unread: 1, working: 0 });
  assert.deepEqual(filterCounts([]), { needs: 0, unread: 0, working: 0 });
});

test("a match keeps its ancestors, not its siblings or children", () => {
  const needs = filterRows(tree, "needs");
  assert.deepEqual([...needs.hits], ["asks"]);
  assert.deepEqual([...needs.shown].sort(), ["asks", "lead", "worker"]);
  const working = filterRows(tree, "working");
  assert.deepEqual([...working.hits], ["worker"]);
  assert.deepEqual([...working.shown].sort(), ["lead", "worker"]);
});

test("a match whose parent is gone stands alone, and nothing matching shows nothing", () => {
  assert.deepEqual([...filterRows([ws("a", "working", "gone")], "working").shown], ["a"]);
  assert.equal(filterRows([ws("a", "idle")], "working").shown.size, 0);
});

test("parents that form a cycle end the walk", () => {
  const { shown } = filterRows([ws("a", "working", "b"), ws("b", "idle", "a")], "working");
  assert.deepEqual([...shown].sort(), ["a", "b"]);
});

test("a row picked from the list stays, whole and uncounted, with its ancestors", () => {
  const seen = [ws("lead", "idle"), ws("picked", "idle", "lead"), ws("other", "idle", null, true)];
  const { hits, full, shown } = filterRows(seen, "unread", "picked");
  assert.deepEqual([...hits], ["other"]);
  assert.deepEqual([...full].sort(), ["other", "picked"]);
  assert.deepEqual([...shown].sort(), ["lead", "other", "picked"]);
  // One that still matches is not doubled, and one that closed is gone.
  assert.equal(filterRows(seen, "unread", "other").full.size, 1);
  assert.deepEqual([...filterRows(seen, "unread", "closed").shown], ["other"]);
});
