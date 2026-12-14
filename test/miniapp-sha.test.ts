// TG-7 rv-44 8: a report's short commit is kept whole (resolved in the child's checkout), so the Mini App's diff
// allowlist never takes a prefix for another commit.
import { until } from "./helpers.ts";
import { setup } from "./review-cap-fixtures.ts";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { execFileSync } from "node:child_process";
import { flockEvents } from "../pi-extension/subagents/events.ts";

describe("report commits kept whole (rv-44)", () => {
  it("a report naming a short sha records the full one on its event", async () => {
    const t = setup("auto");
    const full = execFileSync("git", ["-C", t.cwd, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
    const sha = t.deliver(full.slice(0, 7));
    await until(() => flockEvents().some((event) => event.kind === "report" && event.child === "api"), "the report event");
    const event = flockEvents().findLast((item) => item.kind === "report" && item.child === "api")!;
    assert.equal(sha.length, 7);
    assert.equal(event.commit, full, "the whole sha");
  });
});
