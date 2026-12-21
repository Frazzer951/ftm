import assert from "node:assert/strict";
import { test } from "node:test";
import {
  contains,
  DOCK_HEIGHT_DEFAULT,
  DOCK_HEIGHT_MAX,
  DOCK_HEIGHT_MIN,
  dockTargets,
  freeSpan,
  parseDock,
} from "../src/dock.ts";

test("a saved place comes back, and anything unreadable is the right side", () => {
  assert.deepEqual(parseDock('{"place":"left","height":0.3,"collapsed":true}'), { place: "left", height: 0.3, collapsed: true });
  assert.equal(parseDock('{"place":"tab"}').place, "tab");
  const fallback = { place: "right", height: DOCK_HEIGHT_DEFAULT, collapsed: false };
  for (const bad of [null, "", "{", "null", "7", '{"place":"top","height":"tall","collapsed":1}']) assert.deepEqual(parseDock(bad), fallback);
  assert.equal(parseDock('{"height":9}').height, DOCK_HEIGHT_MAX);
  assert.equal(parseDock('{"height":-1}').height, DOCK_HEIGHT_MIN);
});

const boxes = {
  sidebar: { left: 0, top: 0, width: 264, height: 800 },
  tabs: { left: 264, top: 0, width: 700, height: 40 },
  window: { width: 1280, height: 800 },
};
const at = (current: "right" | "left" | "tab", sideOpen: boolean, x: number, y: number) =>
  dockTargets(boxes, current, sideOpen).find((t) => contains(t.rect, x, y))?.place;

test("a drag lands in the sidebar's lower part, on the tab bar, or at the right edge", () => {
  assert.equal(at("right", true, 100, 600), "left");
  assert.equal(at("right", true, 100, 100), undefined);
  assert.equal(at("right", true, 600, 20), "tab");
  assert.equal(at("left", false, 1200, 400), "right");
  assert.equal(at("left", false, 700, 400), undefined);
});

test("the place the viewer has is not offered, nor the edge while the right side offers its own", () => {
  const places = (current: "right" | "left" | "tab", sideOpen: boolean) => dockTargets(boxes, current, sideOpen).map((t) => t.place);
  assert.deepEqual(places("right", true), ["left", "tab"]);
  assert.deepEqual(places("left", true), ["tab"]);
  assert.deepEqual(places("tab", false), ["left", "right"]);
});

test("a label goes in the tallest part of a target that nothing covers", () => {
  const rect = { left: 0, top: 100, width: 50, height: 200 };
  const bar = (top: number, height = 40) => ({ left: 0, top, width: 50, height });
  assert.deepEqual(freeSpan(rect, []), { top: 0, height: 200 });
  assert.deepEqual(freeSpan(rect, [bar(150)]), { top: 90, height: 110 });
  assert.deepEqual(freeSpan(rect, [bar(260), bar(80)]), { top: 20, height: 140 });
  assert.deepEqual(freeSpan(rect, [{ ...bar(150), left: 60 }, bar(400)]), { top: 0, height: 200 });
  assert.equal(freeSpan(rect, [bar(0, 900)]).height, 0);
});
