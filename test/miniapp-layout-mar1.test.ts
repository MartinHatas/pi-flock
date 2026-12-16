// MA-R1: the Mini App's web code split into a shell (app.ts), its shared state (state.ts), ui/* and screens/*: modules
// stay small, the screens import no shell and no cycle, and nothing but the shell runs at import time (its boot order).
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { buildSync, transformSync } from "esbuild";
import { dirname, join, normalize } from "node:path";
import { fileURLToPath } from "node:url";
import { webFiles, webModule, webModules } from "./miniapp-web-source.ts";

/** rv-66: the files allowed over 600 lines, by name: unchanged from main; splitting model.ts and CSS is out of MA-R1 scope. */
const LONG_OK = ["model.ts", "app.css"];

/** Every file of miniapp/web (its subdirectories too, not .ts only), relative to it. */
const allWebFiles = () => readdirSync(new URL("../miniapp/web/", import.meta.url), { recursive: true, encoding: "utf8" })
  .filter((name) => statSync(new URL(`../miniapp/web/${name}`, import.meta.url)).isFile()).sort();
const lineCount = (name: string) => readFileSync(new URL(`../miniapp/web/${name}`, import.meta.url), "utf8").split("\n").length;

/**
 * rv-66: what the modules may read of Telegram and storage while they are imported, before the shell's first statement:
 * exactly what main read before its first statement (app.ts:610 setInterval), in its order: deepLink (main app.ts:80) the
 * start param, state.denied (93) initData, deviceCache (150) the DeviceStorage support, the handle and the user id.
 * Anything main read later (a store built from CloudStorage and localStorage, …) is an init the shell calls at its old place.
 */
const IMPORT_READS = ["tg.initDataUnsafe", "tg.initData", "tg.isVersionAtLeast", "tg.DeviceStorage", "tg.initDataUnsafe"];

/** Imports every module but the shell (bundled, run in a fake page) and returns what was read of Telegram and storage. */
function importReads(): string[] {
  const web = fileURLToPath(new URL("../miniapp/web/", import.meta.url));
  const { outputFiles } = buildSync({
    stdin: { contents: webModules().filter((name) => name !== "app.ts").map((name) => `import ${JSON.stringify(`./${name}`)};`).join("\n"), resolveDir: web, loader: "ts" },
    bundle: true, write: false, format: "iife", target: "es2022", logLevel: "silent",
  });
  const reads: string[] = [];
  const element = (): unknown => new Proxy(() => element(), { get: (_, prop) => (prop === Symbol.toPrimitive ? () => "" : element()), apply: () => element() });
  const kv = { getItem: () => undefined, setItem: () => undefined, removeItem: () => undefined, getItems: () => undefined };
  const webApp = new Proxy({ initData: "", initDataUnsafe: { user: { id: 42 } }, platform: "ios", isVersionAtLeast: () => true, CloudStorage: kv, DeviceStorage: kv }, {
    get: (target, prop) => (reads.push(`tg.${String(prop)}`), target[prop as keyof typeof target]),
  });
  const window: Record<string, unknown> = {
    Telegram: { WebApp: webApp },
    get localStorage() {
      reads.push("localStorage");
      return { getItem: () => null, setItem: () => undefined, removeItem: () => undefined, key: () => null, length: 0 };
    },
  };
  const page = { window, document: element(), location: { search: "", href: "https://app.test/" }, matchMedia: () => ({ matches: false }), queueMicrotask, setTimeout, clearTimeout, setInterval, clearInterval, Date, Intl, URLSearchParams, console };
  window.window = window;
  Object.assign(window, page);
  runInNewContext(outputFiles[0].text, page);
  return reads;
}

/** Each web module's imports of other web modules (resolved, relative to miniapp/web). */
function importGraph(): Map<string, string[]> {
  return new Map(webFiles().map((file) => [file, [...webModule(file).matchAll(/^import [^;]*? from "(\.{1,2}\/[^"]+)";$/gm)]
    .map((match) => normalize(join(dirname(file), match[1])))
    .filter((target) => !target.startsWith(".."))]));
}

/** A cycle in the graph (restricted to `nodes`), as its path, or undefined. */
function cycle(graph: Map<string, string[]>, nodes: string[]): string[] | undefined {
  const state = new Map<string, "open" | "done">();
  const walk = (node: string, path: string[]): string[] | undefined => {
    if (state.get(node) === "done") return undefined;
    if (state.get(node) === "open") return [...path.slice(path.indexOf(node)), node];
    state.set(node, "open");
    for (const next of graph.get(node) ?? []) {
      if (!nodes.includes(next)) continue;
      const found = walk(next, [...path, node]);
      if (found) return found;
    }
    state.set(node, "done");
    return undefined;
  };
  for (const node of nodes) {
    const found = walk(node, []);
    if (found) return found;
  }
  return undefined;
}

/** A reassignment of `name` (`=`, `++`, `??=`, …), not a read, a comparison or a property's. */
const writeOf = (name: string) => new RegExp(`(^|[^\\w$.])${name}\\s*(=(?!=)|\\+\\+|--|\\?\\?=|\\+=|-=)`, "m");

/**
 * The top-level statements of a module that are not declarations: as esbuild prints it, a statement starts at column 0
 * and what is inside one is indented (template literals lowered, so no string spans lines).
 */
function topLevelEffects(source: string): string[] {
  const { code } = transformSync(source, { loader: "ts", format: "esm", target: "es2022", supported: { "template-literal": false } });
  return code.split("\n").filter((line) => line && !/^[\s})\]]/.test(line)
    && !/^(import |export (const|let|function|async function|class|\{)|const |let |var |function |async function |class )/.test(line));
}

describe("MA-R1: the web modules", () => {
  it("no file in miniapp/web is over 600 lines but the named ones (unchanged from main, out of MA-R1 scope)", () => {
    const files = allWebFiles();
    assert.deepEqual(files.filter((file) => !LONG_OK.includes(file) && lineCount(file) > 600), []);
    assert.ok(["screens/session.ts", "ui/sheets.ts", "app.css", "index.html"].every((file) => files.includes(file)), "every file is read, the subdirectories too");
    // An exemption is one that is needed: each named file is over the limit (else it comes off the list).
    for (const file of LONG_OK) assert.ok(lineCount(file) > 600, file);
  });

  it("importing the modules reads of Telegram and storage only what main read before its first statement", () => {
    assert.deepEqual(importReads(), IMPORT_READS);
  });

  it("no import cycle among the screens; none in the whole module set either", () => {
    const graph = importGraph();
    const screens = webFiles().filter((file) => file.startsWith("screens/"));
    assert.ok(screens.length >= 9, screens.join());
    assert.equal(cycle(graph, screens), undefined);
    assert.equal(cycle(graph, webFiles()), undefined);
    // The walk finds one where there is one.
    assert.deepEqual(cycle(new Map([["a", ["b"]], ["b", ["c"]], ["c", ["a"]]]), ["a", "b", "c"]), ["a", "b", "c", "a"]);
  });

  it("only the shell imports the screens (besides screens), and nothing imports the shell", () => {
    const graph = importGraph();
    for (const [file, targets] of graph) {
      assert.ok(!targets.includes("app.ts"), `${file} imports the shell`);
      if (file !== "app.ts" && !file.startsWith("screens/")) assert.deepEqual(targets.filter((target) => target.startsWith("screens/")), [], `${file} imports a screen`);
    }
  });

  it("a module-level let is reassigned only in the module that declares it (the others call its setter)", () => {
    const modules = webModules();
    const lets = modules.flatMap((file) => [...webModule(file).matchAll(/^(?:export )?let ([A-Za-z_$][\w$]*)/gm)].map((match) => [file, match[1]] as const));
    for (const name of ["cardFocus", "leadToBottom", "farFromTop", "flashKey", "tgActive", "sheet", "holdCancel", "search", "pollTimer", "reconnectTimer", "toastTimer", "chipStore", "drafts", "filterStore"]) {
      assert.equal(lets.filter(([, let_]) => let_ === name).length, 1, `${name}: one declaration`);
    }
    for (const [owner, name] of lets) {
      for (const file of modules.filter((other) => other !== owner)) assert.doesNotMatch(webModule(file), writeOf(name), `${name} (${owner}) reassigned in ${file}`);
    }
    assert.ok(lets.length >= 20, String(lets.length));
    // The check sees a write (not a read, a comparison or a property).
    for (const text of ["  cardFocus = undefined;", "if (x) cardFocus = y;", "  reconnects++;", "  streamDownSince ??= 1;"]) assert.match(text, writeOf(text.includes("cardFocus") ? "cardFocus" : text.includes("reconnects") ? "reconnects" : "streamDownSince"), text);
    for (const text of ["if (cardFocus === y)", "health.cardFocus = 1;", "setCardFocus(undefined);", "const cardFocusX = 1;"]) assert.doesNotMatch(text, writeOf("cardFocus"), text);
  });

  it("no top-level side effects beyond declarations, but in the shell (its boot, in the old order)", () => {
    for (const file of webModules().filter((name) => name !== "app.ts")) assert.deepEqual(topLevelEffects(webModule(file)), [], file);
    // The check sees one: a listener, a call, an IIFE at the top level.
    const seen = topLevelEffects('const a = 1;\nroot.addEventListener("click", () => {\n  go(`a\\nb`);\n});\nvoid (() => 1)();\nexport function f() {\n  g();\n}\n');
    assert.deepEqual(seen.map((line) => line.split("(")[0]), ["root.addEventListener", "void /* @__PURE__ */ "], seen.join("\n"));
    // The shell runs the screens' inits, in the order their listeners and timers were registered before the split.
    const shell = webModule("app.ts");
    const order = ["registerShell(", "setInterval(() => void actions.reconcile(", "initChips();", "chipStore.load();", "initGuard();", "initFix();", "initFilters();", "initSearch();", "initLaunch();", "initBudget();", "initQuiet();",
      "tg?.MainButton?.onClick(", "tg?.SecondaryButton?.onClick(", "initSheet();", "initDrafts();", 'root.addEventListener("click", onActivate);', 'sheetRoot.addEventListener("click", onActivate);',
      'root.addEventListener("pointerdown"', "applyTheme();", 'window.addEventListener("scroll"', 'tg?.onEvent?.("activated"', "tg?.BackButton?.onClick(back);", "render(true);", "void reconnect();"];
    const at = order.map((marker) => shell.indexOf(`\n${marker}`) >= 0 ? shell.indexOf(`\n${marker}`) : shell.indexOf(`\n  ${marker}`));
    assert.ok(at.every((index) => index >= 0), order.filter((_, i) => at[i] < 0).join());
    assert.deepEqual([...at].sort((a, b) => a - b), at, "in order");
  });
});
