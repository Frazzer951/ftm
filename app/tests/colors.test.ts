import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { test } from "node:test";
import {
  chipBackground,
  chromeColors,
  contrast,
  folderSpawnColor,
  luminance,
  mix,
  pickerColor,
  readable,
  rgb,
  WORKSPACE_COLORS,
  WORKSPACE_PALETTE,
} from "../src/colors.ts";

const near = (actual: number, expected: number, eps = 0.01) =>
  assert.ok(Math.abs(actual - expected) < eps, `${actual} is not close to ${expected}`);

test("hex colors parse and mix", () => {
  assert.deepEqual(rgb("#1e90ff"), [30, 144, 255]);
  assert.equal(mix("#000000", "#ffffff", 0), "#000000");
  assert.equal(mix("#000000", "#ffffff", 1), "#ffffff");
  assert.equal(mix("#000000", "#ffffff", 0.5), "#808080");
  assert.equal(mix("#ff0000", "#0000ff", 0.25), "#bf0040");
});

test("luminance and contrast follow WCAG", () => {
  near(luminance("#000000"), 0);
  near(luminance("#ffffff"), 1);
  near(contrast("#000000", "#ffffff"), 21);
  near(contrast("#ffffff", "#000000"), 21);
  near(contrast("#777777", "#777777"), 1);
  near(contrast("#767676", "#ffffff"), 4.54);
});

test("a readable color is kept, a dim one is moved toward the fallback until it reads", () => {
  assert.equal(readable("#ff0000", "#000000", "#ffffff"), "#ff0000");
  const dim = readable("#202020", "#1a1a1a", "#ffffff");
  assert.notEqual(dim, "#202020");
  assert.ok(contrast(dim, "#1a1a1a") >= 2.5);
  // When even the fallback is too close, the fallback is what is left.
  assert.equal(readable("#101010", "#111111", "#121212"), "#121212");
});

const palette = [
  "#000000", "#cc0000", "#4e9a06", "#c4a000", "#3465a4", "#75507b", "#06989a", "#d3d7cf",
  "#555753", "#ef2929", "#8ae234", "#fce94f", "#729fcf", "#ad7fa8", "#34e2e2", "#eeeeec",
];

test("chrome colors for a dark and a light theme", () => {
  const dark = chromeColors("#1e1e1e", "#d4d4d4", palette);
  assert.equal(dark.dark, true);
  assert.equal(dark.vars["--bg"], "#1e1e1e");
  assert.equal(dark.vars["--text-strong"], "#d4d4d4");
  assert.ok(luminance(dark.vars["--sidebar"]) < luminance("#1e1e1e"));

  const light = chromeColors("#ffffff", "#1e1e1e", palette);
  assert.equal(light.dark, false);
  assert.ok(luminance(light.vars["--sidebar"]) < 1);
});

const TEXT = ["--text", "--text-strong", "--muted", "--link", "--danger", "--warning", "--status-needs-input"];
const MARKS = ["--accent", "--success", "--merged", "--status-starting", "--status-working", "--status-idle", "--status-unseen"];
const ROWS = ["--sidebar", "--hover", "--selected", "--alert"];

function assertReads(name: string, vars: Record<string, string>) {
  for (const on of [...ROWS, "--bg", "--surface"]) {
    for (const text of TEXT) {
      const c = contrast(vars[text], vars[on]);
      assert.ok(c >= 4.5, `${name}: ${text} ${vars[text]} on ${on} ${vars[on]} is ${c.toFixed(2)}`);
    }
    for (const mark of MARKS) {
      const c = contrast(vars[mark], vars[on]);
      assert.ok(c >= 3, `${name}: ${mark} ${vars[mark]} on ${on} ${vars[on]} is ${c.toFixed(2)}`);
    }
  }
}

test("text and status marks read on every row background, even on a dim palette", () => {
  const dim = palette.map(() => "#262626");
  assertReads("dim dark", chromeColors("#1e1e1e", "#d4d4d4", dim).vars);
  assertReads("dim light", chromeColors("#ffffff", "#333333", palette.map(() => "#eeeeee")).vars);
});

test("text and status marks read on every bundled theme", () => {
  const root = new URL("../src-tauri/themes/", import.meta.url);
  const files = ["Supacode Dark", "Supacode Light", ...readdirSync(new URL("upstream/", root)).map((f) => `upstream/${f}`)];
  let checked = 0;
  for (const file of files) {
    const text = readFileSync(new URL(encodeURI(file), root), "utf8");
    const value = (key: string) => text.match(new RegExp(`^${key}\\s*=\\s*#?([0-9a-f]{6})\\s*$`, "im"))?.[1];
    const [bg, fg] = [value("background"), value("foreground")];
    if (!bg || !fg) continue;
    const colors = palette.map((c, i) => {
      const own = value(`palette\\s*=\\s*${i}`);
      return own ? `#${own}` : c;
    });
    assertReads(file, chromeColors(`#${bg}`, `#${fg}`, colors).vars);
    checked++;
  }
  assert.ok(checked >= 10, `only ${checked} themes were readable`);
});

test("workspace colors are the names ftmd accepts, each clearly apart from the others", () => {
  assert.deepEqual(WORKSPACE_COLORS, ["red", "orange", "yellow", "green", "cyan", "blue", "purple", "pink", "gray"]);
  const distance = (a: string, b: string) => Math.hypot(...rgb(a).map((v, i) => v - rgb(b)[i]));
  for (const [i, a] of WORKSPACE_COLORS.entries()) {
    for (const b of WORKSPACE_COLORS.slice(i + 1)) {
      const d = distance(WORKSPACE_PALETTE[a], WORKSPACE_PALETTE[b]);
      assert.ok(d >= 60, `${a} ${WORKSPACE_PALETTE[a]} and ${b} ${WORKSPACE_PALETTE[b]} are only ${d.toFixed(0)} apart`);
    }
  }
});

test("the color picker starts from the workspace's color", () => {
  assert.equal(pickerColor("green"), WORKSPACE_PALETTE.green);
  assert.equal(pickerColor("#A0b1C2"), "#a0b1c2");
  assert.equal(pickerColor(null), WORKSPACE_PALETTE.blue);
  assert.equal(pickerColor(undefined), WORKSPACE_PALETTE.blue);
  assert.equal(pickerColor("teal"), WORKSPACE_PALETTE.blue);
});

test("a folder's own color wins over the setting, and none turns color off", () => {
  assert.equal(folderSpawnColor(undefined, ""), null);
  assert.equal(folderSpawnColor(null, "random"), "random");
  assert.equal(folderSpawnColor("blue", "random"), "blue");
  assert.equal(folderSpawnColor("none", "random"), null);
  assert.equal(folderSpawnColor(undefined, "none"), null);
  assert.equal(folderSpawnColor("#a0b1c2", ""), "#a0b1c2");
});

test("chips draw palette names, hex and random", () => {
  assert.equal(chipBackground("green"), WORKSPACE_PALETTE.green);
  assert.equal(chipBackground("#a0b1c2"), "#a0b1c2");
  assert.match(chipBackground("random"), /^conic-gradient\(/);
});
