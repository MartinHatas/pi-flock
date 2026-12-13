import { createRelay } from "./server.ts";

/**
 * TG-7: the relay's entry point. Env: FLOCK_RELAY_SECRET_SHA256, FLOCK_BOT_ID, FLOCK_ALLOWED_USER_ID; optional PORT
 * (8080), HOST (0.0.0.0), FLOCK_WEB_DIR. Plain HTTP: Traefik terminates TLS. docs/miniapp.md.
 */

const env = process.env;
let relay: ReturnType<typeof createRelay>;
try {
  relay = createRelay({
    secretSha256: env.FLOCK_RELAY_SECRET_SHA256 ?? "",
    botId: env.FLOCK_BOT_ID ?? "",
    allowedUserId: Number(env.FLOCK_ALLOWED_USER_ID),
    ...(env.FLOCK_WEB_DIR ? { webDir: env.FLOCK_WEB_DIR } : {}),
  });
} catch (error) {
  // The messages name the variable, never its value.
  console.error(`flock relay: ${(error as Error).message}`);
  process.exit(1);
}
const port = Number(env.PORT ?? 8080);
relay.server.listen(port, env.HOST ?? "0.0.0.0", () => console.log(`flock relay listening on :${port}`));
for (const signal of ["SIGTERM", "SIGINT"] as const) process.on(signal, () => void relay.close().then(() => process.exit(0)));
