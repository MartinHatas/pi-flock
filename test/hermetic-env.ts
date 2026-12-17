// Imported before the extension so module-level env/cwd reads never see the developer's Pi setup.
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

const savedEnv = Object.fromEntries(Object.entries(process.env).filter(([key]) => key.startsWith("PI_")));
const savedCwd = process.cwd();
const root = mkdtempSync(join(tmpdir(), "subagents-hermetic-"));

for (const key of Object.keys(savedEnv)) delete process.env[key];
// Never mark the developer's real tmux pane (e.g. the lead label on session_start).
delete process.env.TMUX_PANE;
process.env.PI_CODING_AGENT_DIR = join(root, "agent");
// Never the developer's config.json: a missing file, so Pi's defaults and config.json.example apply.
process.env.PI_FLOCK_CONFIG = join(root, "config.json");
process.chdir(root);

process.on("exit", () => {
  process.chdir(savedCwd);
  delete process.env.PI_CODING_AGENT_DIR;
  delete process.env.PI_FLOCK_CONFIG;
  Object.assign(process.env, savedEnv);
  rmSync(root, { recursive: true, force: true });
});
