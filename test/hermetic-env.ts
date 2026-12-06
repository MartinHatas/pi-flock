// Imported before the extension so module-level env/cwd reads never see the developer's Pi setup.
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

const savedEnv = Object.fromEntries(Object.entries(process.env).filter(([key]) => key.startsWith("PI_")));
const savedCwd = process.cwd();
const root = mkdtempSync(join(tmpdir(), "subagents-hermetic-"));

for (const key of Object.keys(savedEnv)) delete process.env[key];
process.env.PI_CODING_AGENT_DIR = join(root, "agent");
process.chdir(root);

process.on("exit", () => {
  process.chdir(savedCwd);
  delete process.env.PI_CODING_AGENT_DIR;
  Object.assign(process.env, savedEnv);
  rmSync(root, { recursive: true, force: true });
});
