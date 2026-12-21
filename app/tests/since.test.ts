import assert from "node:assert/strict";
import { test } from "node:test";
import { elapsed, parseSince } from "../src/since.ts";

test("elapsed time shows one unit", () => {
  const at = (seconds: number) => elapsed(0, seconds * 1000);
  assert.deepEqual([0, 59, 60, 3599, 3600, 86399, 86400, 864000].map(at), ["now", "now", "1m", "59m", "1h", "23h", "1d", "10d"]);
  assert.equal(elapsed(5000, 0), "now");
});

test("ftmd's times parse, and a missing or broken one is null", () => {
  assert.equal(parseSince("1970-01-01T00:01:00Z"), 60_000);
  for (const bad of [undefined, null, "", "soon"]) assert.equal(parseSince(bad), null);
});
