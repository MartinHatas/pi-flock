// TG-7: builds the Mini App: the web app (miniapp/dist/web: index.html, app.js, app.css) and the relay as one file
// for Node >= 20 (miniapp/dist/relay.mjs). `npm run build:miniapp` at the repo root, or `node build.mjs` in the Dockerfile.
import { build as esbuild } from "esbuild";
import { createHash } from "node:crypto";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));

/** MA-7: the build's id (the relay's `relay.version`, the app's own): a hash of every source the bundles come from. */
export function buildId() {
  const hash = createHash("sha256");
  for (const dir of ["shared", "relay", "web"]) {
    // MA-R1: web has subdirectories (screens/, ui/): every file in them, never a directory itself.
    for (const name of readdirSync(join(here, dir), { recursive: true, encoding: "utf8" }).sort()) {
      if (statSync(join(here, dir, name)).isDirectory()) continue;
      hash.update(`${dir}/${name}\0`).update(readFileSync(join(here, dir, name)));
    }
  }
  return hash.digest("hex").slice(0, 12);
}

export async function build(outdir = join(here, "dist")) {
  const define = { __FLOCK_BUILD__: JSON.stringify(buildId()) };
  await esbuild({
    define,
    entryPoints: [join(here, "web/app.ts"), join(here, "web/app.css"), join(here, "web/index.html")],
    loader: { ".html": "copy" },
    bundle: true,
    minify: true,
    format: "iife",
    target: ["es2022", "safari15"],
    outdir: join(outdir, "web"),
    logLevel: "warning",
  });
  await esbuild({
    define,
    entryPoints: [join(here, "relay/main.ts")],
    bundle: true,
    platform: "node",
    format: "esm",
    target: "node20",
    outfile: join(outdir, "relay.mjs"),
    logLevel: "warning",
  });
  return outdir;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) console.log(`built ${await build()}`);
