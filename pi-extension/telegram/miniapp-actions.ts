import { settingAllowed, type ActionResultStatus, type Artifact, type FetchSpec, type QueuedAction, type Snapshot } from "../../miniapp/shared/snapshot.ts";
import { inert, type RemoteActions, type RemoteAnswer } from "./consumer.ts";
import { notifyChangeProblem, notifyTarget, type NotifyChange } from "../../miniapp/shared/notify.ts";
import { audited, type AuditInput, type AuditSet } from "./remote-audit.ts";

/**
 * TG-7 M2: a Mini App action, run through the same RemoteActions as the topic's buttons and text (TG-5): the first
 * answer wins (TUI, Telegram or the app), an item settled already says how, and the user's text is made inert first.
 * Only the paired user's actions run, and only while this session still publishes under its pairing.
 */

export type ActionHost = {
  remote: RemoteActions;
  /** The user this session's pairing was made with; the relay's verified user id must be it. */
  pairedUserId: () => number | undefined;
  /** Still publishing under that pairing (TG-5's fence): nothing runs otherwise. */
  live: () => boolean;
  /** An open item's choice labels, as asked (not the snapshot's redacted copy), by its ref. */
  choices: (ref: string) => string[] | undefined;
  /** How an item ended, when it is no longer open (`✓ answered in TUI: v2`). */
  settled: (ref: string) => string | undefined;
  /** A child's question answered here: its Telegram message is settled too (as TG-5 does for its own answers). */
  answered?: (ref: string, resolution: string) => void;
  /** M3: builds what a `fetch` asks for (miniapp-artifacts.ts), checked against Pi's own data; none: fetch is refused. */
  artifact?: (spec: FetchSpec, signal?: AbortSignal) => Promise<{ artifact: Artifact } | { error: string }>;
  /** MA-6: a `fetch` (a read): one line in telegram.log, never an audit event. */
  read?: (kind: string, target: string | undefined, result: string) => void;
};
/** M3 `artifact`: what to upload (the pusher answers `done` with its id once the relay has it). */
/** MA-9 `after`: to run once the result is posted and the snapshot pushed (a setting that stops the pusher). */
export type ActionOutcome = { status: ActionResultStatus; message: string; artifact?: Artifact; after?: () => void; final?: (snapshot: Snapshot) => Snapshot };

/** One line, never cut here: the relay's door redacts it first (redactForRelay), and only then is it cut. */
const oneLine = (text: string) => text.replace(/\s+/g, " ").trim();
/** rv-43: Telegram's own message edit for a child question (not the relay's) is cut to its length. */
const short = (text: string) => oneLine(text).slice(0, 300);
const VIA = "Mini App" as const;
const GATE_WORD = { review: "review", skip: "skip", lead: "lead decides" } as const;

/**
 * MA-6: runs it (run below) through audited() (rv-50): every kind but `fetch` (a read: telegram.log) is exactly one
 * audit entry with its user, its action, what it was about and how it went (gone or past Pi's deadline: `expired`).
 * `refused` (rv-50): Pi's own deadline or a stopped session decided it before it could run: on the record, not run.
 */
export function runAction(action: QueuedAction, host: ActionHost, signal?: AbortSignal, refused?: ActionOutcome): ActionOutcome | Promise<ActionOutcome> {
  if (action.kind === "fetch") {
    const outcome = refused ?? run(action, host, signal);
    const what = `${action.what}${action.what === "conversation" ? "" : ` ${action.child}`}`;
    void Promise.resolve(outcome).then((done) => host.read?.("fetch", what, refused && /^expired\b/.test(refused.message) ? "expired" : done.status)).catch(() => {});
    return outcome;
  }
  return audited(host.remote.audit?.bind(host.remote), { surface: "miniapp", userId: action.userId, ...about(action) }, (note, set) => {
    const settle = (outcome: ActionOutcome) => {
      note(outcome.status === "rejected" && (outcome.message === NO_LONGER || /^expired\b/.test(outcome.message)) ? "expired" : outcome.status, outcome.message);
      return outcome;
    };
    // MA-10: a goal op runs the handler's async path; the rest are sync.
    const outcome = refused ?? run(action, host, signal, set);
    return outcome instanceof Promise ? outcome.then(settle) : settle(outcome);
  });
}

/** What an action is, for its audit entry (an answer's choice label is set while it runs, before delivery). */
function about(action: Exclude<QueuedAction, { kind: "fetch" }>): Omit<AuditInput, "surface" | "userId" | "result"> {
  const child = (ref: string) => (ref.includes("/") && !ref.startsWith("lead/") ? { target: ref.slice(0, ref.lastIndexOf("/")) } : {});
  switch (action.kind) {
    case "steer": return { action: "steer", text: action.text };
    case "order": return { action: "order", target: action.child, text: action.text };
    case "stop": return { action: "stop" };
    case "close": return { action: "close", target: action.child };
    case "setting": return { action: "setting", target: `${action.name}=${action.value}` };
    // MA-12: as a setting: `notify events=off`, `notify quiet=22:00-07:30 Europe/Prague`, `notify quiet=off`.
    case "notify": return { action: "setting", target: notifyTarget(changeOf(action)) };
    // MA-13: the child, or `all`.
    case "seen": return { action: "seen", target: action.all ? "all" : action.child };
    // MA-16 rv-62: how many were asked; once done, how many were removed and skipped.
    case "prune-request": return { action: "prune", target: `${action.keys.length} asked` };
    // MA-14: as a setting: `budget daily=20 weekly=none`.
    case "budget": return { action: "setting", target: `budget ${(["daily", "weekly"] as const).filter((period) => action[period] !== undefined).map((period) => `${period}=${action[period] ?? "none"}`).join(" ")}` };
    // MA-10: the op, and the check by its number (1-based, as /fl goal shows it).
    case "goal": return { action: "goal", target: action.check !== undefined ? `${action.op} #${action.check + 1}` : action.op };
    // MA-8: the profile (and, once resolved, the dir's basename); never the task.
    case "launch-request": return { action: "launch-request", target: action.profile };
    case "approve": return { action: action.yes ? "approve" : "decline", ref: action.ref };
    case "gate": return { action: action.decision === "lead" ? "lead-decides" : action.decision, ref: action.ref };
    case "answer": return { action: "answer", ref: action.ref, ...child(action.ref), ...(action.text ? { text: action.text } : {}) };
  }
}

function run(action: QueuedAction, host: ActionHost, signal?: AbortSignal, set?: AuditSet): ActionOutcome | Promise<ActionOutcome> {
  if (action.userId !== host.pairedUserId()) return { status: "rejected", message: "not the paired Telegram user" };
  if (!host.live()) return { status: "rejected", message: "this session no longer publishes to Telegram" };
  try {
    switch (action.kind) {
      case "fetch":
        return fetchArtifact(action, host, signal);
      case "steer":
        // MA-1: `via`, so the Lead segment shows it as sent from the app.
        host.remote.steer(inert(action.text.trim()), VIA);
        return { status: "done", message: "✓ sent to the lead" };
      case "order": {
        const problem = host.remote.order(action.child, inert(action.text.trim()), VIA);
        return problem ? { status: "rejected", message: problem } : { status: "done", message: `✓ order sent to ${action.child}` };
      }
      case "stop":
        // rv-50: an idle lead: `already`, with why.
        return host.remote.stop();
      case "goal": {
        if (!host.remote.goalAction) return { status: "rejected", message: "this Pi can't change the goal from the app" };
        // Async (the handler's own); a throw there is an error, never a lost action.
        return host.remote.goalAction({ op: action.op, rev: action.rev, ...(action.check !== undefined ? { check: action.check, checkText: action.checkText ?? "" } : {}) }).then(({ status, message }) => ({ status, message }), (error) => ({ status: "error" as const, message: oneLine((error as Error).message) }));
      }
      case "setting": {
        // MA-9: the allowlist here too (never trust the relay); then `/fl`'s own setter.
        if (!settingAllowed(action.name, action.value)) return { status: "rejected", message: `${action.name}=${action.value} isn't a setting the app may change` };
        if (!host.remote.setting) return { status: "rejected", message: "this Pi can't change settings from the app" };
        const { status, message, after, final } = host.remote.setting(action.name, action.value);
        return { status, message, ...(after ? { after } : {}), ...(final ? { final } : {}) };
      }
      case "prune-request": {
        // MA-16 rv-62: Pi's own checked prune of exactly the confirmed worktrees; the receipt goes with the snapshot.
        if (!host.remote.prune) return { status: "rejected", message: "this Pi can't prune worktrees from the app" };
        return host.remote.prune(action.keys, action.id).then((result) => {
          if (result.error !== undefined) return { status: "rejected" as const, message: result.error };
          const { removed, skipped } = result.receipt;
          set?.({ target: `removed ${removed.length}, skipped ${skipped.length}` });
          const kept = skipped.length ? ` · skipped ${skipped.length}: ${skipped.map((item) => `${item.name || "a worktree"} (${item.reason})`).join("; ")}` : "";
          return removed.length
            ? { status: "done" as const, message: `✓ pruned ${removed.length} worktree${removed.length === 1 ? "" : "s"}${kept}`.slice(0, 480) }
            : { status: "rejected" as const, message: `nothing pruned${kept}`.slice(0, 480) };
        }, (error) => ({ status: "error" as const, message: oneLine((error as Error).message) }));
      }
      case "budget": {
        if (!host.remote.budget) return { status: "rejected", message: "this Pi can't change the budget from the app" };
        const { status, message } = host.remote.budget({ ...(action.daily !== undefined ? { daily: action.daily } : {}), ...(action.weekly !== undefined ? { weekly: action.weekly } : {}) });
        return { status, message };
      }
      case "seen": {
        if (!host.remote.seen) return { status: "rejected", message: "this Pi can't mark seen from the app" };
        const { status, message } = host.remote.seen(action.all ? { all: true } : { child: action.child });
        return { status, message };
      }
      case "notify": {
        // MA-12: the values checked here too (never trust the relay): approval and gate never off, a real time zone.
        const change = changeOf(action);
        const problem = notifyChangeProblem(change);
        if (problem) return { status: "rejected", message: problem };
        if (!host.remote.notify) return { status: "rejected", message: "this Pi can't change notifications from the app" };
        const { status, message } = host.remote.notify(change);
        return { status, message };
      }
      case "launch-request": {
        // MA-8: through the lead: a message it decides on (its policy, its approval dialog); never a launch from here.
        if (!host.remote.launchRequest) return { status: "rejected", message: "this Pi can't take launch requests from the app" };
        const sent = host.remote.launchRequest({ profile: action.profile, cwdKey: action.cwdKey, worktree: action.worktree, ...(action.name ? { name: action.name } : {}), task: inert(action.task) });
        if (sent.error !== undefined) return { status: "rejected", message: sent.error };
        set?.({ target: `${action.profile} in ${sent.label}` });
        return { status: "done", message: "✓ sent to the lead: it decides and launches" };
      }
      case "close": {
        // MA-5: refused with why (busy, a review running); a close that fails on the laptop is an error (thrown).
        const problem = host.remote.close ? host.remote.close(action.child) : "this Pi can't close children from the app";
        return problem ? { status: "rejected", message: problem } : { status: "done", message: `✓ closing ${action.child}` };
      }
      case "approve":
        return answer(host, action.ref, { kind: "approval", yes: action.yes, via: VIA }, action.yes ? "yes" : "no");
      case "gate":
        return answer(host, action.ref, { kind: "gate", action: action.decision, via: VIA }, GATE_WORD[action.decision]);
      case "answer": {
        const lead = action.ref.startsWith("lead/");
        if (action.choice !== undefined) {
          const label = host.choices(action.ref)?.[action.choice];
          if (label === undefined) return gone(host, action.ref);
          // rv-50: resolved before delivery (which takes the question, its choices with it): the excerpt keeps it.
          set?.({ text: label });
          return answer(host, action.ref, lead ? { kind: "lead", text: label, index: action.choice, via: VIA } : { kind: "question", text: label, via: VIA }, label);
        }
        const text = inert((action.text ?? "").trim());
        return answer(host, action.ref, lead ? { kind: "lead", text, via: VIA } : { kind: "question", text, via: VIA }, text);
      }
    }
  } catch (error) {
    return { status: "error", message: oneLine((error as Error).message) };
  }
}

/** MA-12: the change alone (no id, kind or relay fields). */
const changeOf = (action: Extract<QueuedAction, { kind: "notify" }>): NotifyChange => ("quiet" in action ? { quiet: action.quiet } : { type: action.type, mode: action.mode });

/** M3: an artifact, checked and built by the host; a build that fails says why (`checkout is gone: …`). */
async function fetchArtifact(action: Extract<QueuedAction, { kind: "fetch" }>, host: ActionHost, signal?: AbortSignal): Promise<ActionOutcome> {
  if (!host.artifact) return { status: "rejected", message: "this Pi can't build artifacts" };
  const { what, child, commit, eventAt } = action;
  try {
    const spec = (what === "conversation" ? { what, ...(eventAt ? { eventAt } : {}) } : { what, child, ...(commit ? { commit } : {}), ...(eventAt ? { eventAt } : {}) }) as FetchSpec;
    const built = await host.artifact(spec, signal);
    // Off, a reload or a revoke while it was built: nothing goes.
    if (signal?.aborted || !host.live()) return { status: "rejected", message: "this session stopped publishing to Telegram" };
    return "error" in built ? { status: "rejected", message: built.error } : { status: "done", message: "", artifact: built.artifact };
  } catch (error) {
    return { status: "error", message: oneLine((error as Error).message) };
  }
}

function answer(host: ActionHost, ref: string, value: RemoteAnswer, said: string): ActionOutcome {
  const result = host.remote.answer(ref, value);
  if (result === "done" || result === "sent") {
    const text = result === "sent" ? `sent to its pane: ${oneLine(said)}` : `✓ ${oneLine(said)}`;
    if (value.kind === "question") host.answered?.(ref, result === "sent" ? `⏳ sent to its pane: ${short(said)}` : `✓ answered in the Mini App: ${short(said)}`);
    return { status: "done", message: text };
  }
  if (result === "already") return already(host, ref);
  return gone(host, ref);
}

const already = (host: ActionHost, ref: string): ActionOutcome => {
  const how = host.settled(ref);
  return { status: "already", message: `already answered${how ? `: ${how.replace(/^[✓✗]\s*/, "")}` : ""}` };
};
/** Not open any more: settled (say how), else no longer waiting at all. */
const NO_LONGER = "no longer waiting";
const gone = (host: ActionHost, ref: string): ActionOutcome => (host.settled(ref) ? already(host, ref) : { status: "rejected", message: NO_LONGER });
