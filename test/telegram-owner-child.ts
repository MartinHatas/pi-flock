// TG-2 rv-26: a poller in its own process, so a test can suspend it (SIGSTOP) mid-poll like a frozen lead session.
// argv: <baseUrl> <dir> <sessionId> <timing JSON>. Prints "owner" once it holds the lock, "poll" as each getUpdates starts,
// "lost" once it no longer holds it.
import { createBotClient } from "../pi-extension/telegram/client.ts";
import { Poller } from "../pi-extension/telegram/poller.ts";
import { FAKE_TOKEN } from "./telegram-fake.ts";

const [baseUrl, dir, sessionId, timing] = process.argv.slice(2);
const client = createBotClient({ baseUrl, token: FAKE_TOKEN });
const traced = {
  call: (method: string, params?: object, options?: object) => {
    if (method === "getUpdates") process.stdout.write("poll\n");
    return client.call(method, params, options);
  },
};
const poller = new Poller({ client: traced, sessionId, dir, timing: JSON.parse(timing) }).start();
const owned = setInterval(() => {
  if (!poller.isOwner) return;
  process.stdout.write("owner\n");
  clearInterval(owned);
  const lost = setInterval(() => {
    if (poller.isOwner) return;
    process.stdout.write("lost\n");
    clearInterval(lost);
  }, 10);
}, 10);
process.on("SIGTERM", () => void poller.stop().then(() => process.exit(0)));
