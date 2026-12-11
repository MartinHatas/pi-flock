// rv-24: emoji never change the panel's layout. Widths 30–200 × heights 10–40, 1/2/3/4/5 children (quack-fixtures.ts).
import { layoutSweep } from "./quack-fixtures.ts";
import { afterEach, beforeEach, describe, it } from "node:test";
import { setEmoji } from "../pi-extension/subagents/flair.ts";
import { runningSubagents } from "../pi-extension/subagents/state.ts";

beforeEach(() => setEmoji(true));
afterEach(() => {
  setEmoji(false);
  runningSubagents.clear();
});

describe("rv-24: the layout sweep, widths 30–200 × heights 10–40", () => {
  for (const n of [1, 2, 3, 4, 5]) it(`${n} children: the emoji panel's layout is plain's, or it is drawn plain`, () => layoutSweep(n));
});
