import assert from "node:assert/strict";
import { test } from "node:test";
import { CurrentLoad } from "../src/loading.ts";

test("only a repeat of the file being loaded is skipped", () => {
  const load = new CurrentLoad();
  let reads = 0;
  const update = (ws: string, path: string) => {
    if (load.is(ws, path)) return;
    load.start(ws, path);
    reads++;
  };
  for (let i = 0; i < 5; i++) update("a", "/plan.md");
  assert.equal(reads, 1);
  update("a", "/other.md");
  update("b", "/other.md");
  assert.equal(reads, 3);
  // Finished, failed or dropped: the next update may load it again.
  load.end();
  update("b", "/other.md");
  assert.equal(reads, 4);
});
