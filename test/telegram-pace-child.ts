// TG-9: a lead process reserving chat slots, for the multi-process pacer test. argv: <dir> <count> <startAt epoch ms>.
// Waits until startAt (so the processes burst together), reserves `count` slots, prints them as one JSON array.
import { reserveSlot } from "../pi-extension/telegram/pace.ts";

const [dir, count, startAt] = process.argv.slice(2);
while (Date.now() < Number(startAt));
const slots: unknown[] = [];
for (let i = 0; i < Number(count); i++) slots.push(await reserveSlot(dir));
process.stdout.write(`${JSON.stringify(slots)}\n`);
