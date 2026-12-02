import assert from "node:assert/strict";
import { test } from "node:test";
import { FINISHED_SHOWN_SECS, needsWork, type Pr, PrAlerts, prGroups, shownPrs } from "../src/prs.ts";

const pr = (number: number, workspace: string, extra: Partial<Pr> = {}): Pr => ({
  repo: "acme/widgets",
  number,
  url: `https://github.com/acme/widgets/pull/${number}`,
  title: `PR ${number}`,
  workspace,
  owner_name: workspace,
  state: "open",
  checks: "pending",
  review: "none",
  tracked_at: number,
  ...extra,
});

test("PRs group by owner in sidebar order, unclaimed last, open before finished", () => {
  const prs = [
    pr(1, "b"),
    pr(2, "a", { state: "merged" }),
    pr(3, "a"),
    pr(4, "gone", { unclaimed: true }),
    pr(5, "closed-ws"),
  ];
  const groups = prGroups(prs, [{ id: "a" }, { id: "b" }]);
  assert.deepEqual(
    groups.map((g) => [g.workspace, g.ws?.id, g.prs.map((p) => p.number)]),
    [
      ["a", "a", [3, 2]],
      ["b", "b", [1]],
      ["closed-ws", undefined, [5]],
      ["", undefined, [4]],
    ],
  );
});

test("finished PRs show for a day after ftmd last saw them", () => {
  const now = 1_000_000;
  const prs = [
    pr(1, "a"),
    pr(2, "a", { state: "merged", polled_at: now - 60 }),
    pr(3, "a", { state: "closed", polled_at: now - FINISHED_SHOWN_SECS - 1 }),
  ];
  assert.deepEqual(
    shownPrs(prs, now).map((p) => p.number),
    [1, 2],
  );
});

test("a PR needs work while it is open with failing checks or changes requested", () => {
  assert.equal(needsWork(pr(1, "a", { checks: "fail" })), true);
  assert.equal(needsWork(pr(1, "a", { review: "changes_requested" })), true);
  assert.equal(needsWork(pr(1, "a", { checks: "pass", review: "approved" })), false);
  assert.equal(needsWork(pr(1, "a", { state: "closed", checks: "fail" })), false);
});

test("merge alerts skip the replay and fire once per merge", () => {
  const alerts = new PrAlerts();
  assert.deepEqual(alerts.update([pr(1, "a", { state: "merged" }), pr(2, "a")]), []);
  assert.deepEqual(alerts.update([pr(1, "a", { state: "merged" }), pr(2, "a")]), []);
  assert.deepEqual(
    alerts.update([pr(1, "a", { state: "merged" }), pr(2, "a", { state: "merged" })]).map((p) => p.number),
    [2],
  );
  assert.deepEqual(alerts.update([pr(2, "a", { state: "merged" })]), []);
  // Tracked again (a new tracked_at) and merged: a new alert.
  assert.deepEqual(alerts.update([pr(2, "a", { state: "merged", tracked_at: 99 })]).map((p) => p.number), [2]);
});
