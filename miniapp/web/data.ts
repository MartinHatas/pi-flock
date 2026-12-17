import { type ActionBody, ActionClient, RelayReader } from "./actions.ts";
import { draftsAfterSend } from "./comments.ts";
import { dropFrom, forgetSessions, type Forgotten, type RemoveKind } from "./forget.ts";
import { type GuardTexts } from "./guard.ts";
import { CACHED_BLOCK, conversationNext, conversationPage, conversationRecent, hapticFor, type NeedsCard, type Outgoing, pendingView, unseenReplies } from "./model.ts";
import { afterFailure } from "./open-flow.ts";
import { SeenDwell } from "./seen.ts";
import { afterLoad, atBottom, blockedFor, cacheLater, cacheSoon, deviceCache, drafts, draftSends, health, isCached, launchTracks, loadingSessions, newMessages, noteHeard, openedSessions, pruneTracks, render, sentAt, setLeadToBottom, type Spec, specKey, state, store, summaryOf, telegramActive, top, uuid } from "./state.ts";
import { haptic, tg } from "./tg.ts";
import { showToast } from "./ui/toast.ts";
import { type Artifact, type ConversationArtifact, type ConversationItem, type SessionSummary, type Snapshot } from "../shared/snapshot.ts";

// MA-R1: the relay reads, the actions client, fetched artifacts and the lead conversation's data.
/** A settled action's card stays this long with its outcome, then makes room. */
const SETTLED_SHOW_MS = 6_000;

// ── Data ──
export const headers = () => ({ "x-telegram-init-data": tg?.initData ?? "" });
/** wo-4: reads kind to the relay's limit: deduped, 3 session details at a time, a 429 asked again for up to 10 s. */
const reader = new RelayReader({ headers });
async function api<T>(path: string): Promise<T | "gone"> {
  // rv-51: no answer, a 5xx or no JSON: the relay is unreachable (the banner says so, not "Pi offline").
  const read = await reader.read<T>(path);
  state.network = read.kind !== "unreachable";
  if (read.kind === "ok") return read.data;
  if (read.kind === "gone") return "gone";
  if (read.kind === "denied") {
    state.denied = true;
    throw new Error("denied");
  }
  throw new Error(read.kind === "error" ? `HTTP ${read.status}` : "unreachable");
}

export async function loadList(): Promise<void> {
  try {
    const data = await api<SessionSummary[]>("sessions");
    state.list = { data: data === "gone" ? [] : data };
    if (data !== "gone") for (const row of data) noteHeard(row.sessionId, row);
    if (data !== "gone") cacheLater("list", () => void deviceCache.saveList(state.list.data ?? []));
  } catch {
    state.list = { ...state.list, loading: false, error: "network" };
  }
}

export async function loadSession(id: string): Promise<void> {
  if (!state.sessions.get(id)) state.sessions.set(id, { loading: true });
  loadingSessions.add(id);
  try {
    const data = await api<Snapshot>(`sessions/${encodeURIComponent(id)}`);
    state.sessions.set(id, data === "gone" ? { error: "gone" } : { data });
    if (data !== "gone") noteHeard(id, data);
    if (data !== "gone" && openedSessions.has(id)) cacheLater(`s:${id}`, () => {
      const latest = state.sessions.get(id)?.data;
      if (latest && !state.sessions.get(id)?.cachedAt) void deviceCache.saveSession(id, latest);
    });
  } catch {
    // rv-61: what shows now stays (a snapshot the cache brought meanwhile too), marked: its own banner says why.
    state.sessions.set(id, afterFailure(state.sessions.get(id)));
  } finally {
    loadingSessions.delete(id);
  }
}

// ── MA-19: removing inactive sessions by hand (forget.ts) ──
/** What is being removed: a session's id, or "*" for Clear offline (a second tap waits for the first). */
export const removing = new Set<string>();
/** Gone from this app and this device: its state, a cache write still to come, its cache entry (snapshot, list row). */
async function dropSessions(ids: readonly string[]): Promise<void> {
  for (const id of ids) {
    clearTimeout(cacheSoon.get(`s:${id}`));
    cacheSoon.delete(`s:${id}`);
  }
  dropFrom(state, ids);
  await deviceCache.forget(ids);
}
/** One session (`id`) or every offline one: on the relay (it re-checks: 409 when back online), or `local` (this device only). */
export async function removeSessions(kind: RemoveKind, id?: string): Promise<Forgotten> {
  const key = id ?? "*";
  if (removing.has(key)) return { kind: "failed" };
  removing.add(key);
  render();
  try {
    return await forgetSessions({ kind, ...(id === undefined ? {} : { id }) }, { fetch: (url, init) => fetch(url, init), headers, drop: dropSessions });
  } finally {
    removing.delete(key);
    render();
  }
}

// ── MA-1: the lead conversation ──
export const conversationKey = (sessionId: string, before?: number) => specKey(sessionId, { what: "conversation", child: "", ...(before ? { eventAt: before } : {}) });
/** Asks Pi for the conversation: the latest page, or the one before `before` (Load earlier, a gap, a whole reply). */
export function fetchConversation(sessionId: string, before?: number): void {
  const key = conversationKey(sessionId, before);
  if (actions.tracked.has(key)) return;
  store.retry(key);
  void actions.send(key, sessionId, fetchBody({ what: "conversation", child: "", ...(before ? { eventAt: before } : {}) }), "conversation");
}
/** rv-52: a tap asks for a fetch again (actions.ts askAgain); true: nothing holds its key, send a new one. */
export async function askAgain(key: string): Promise<boolean> {
  const plan = await actions.askAgain(key);
  if (plan !== "busy") store.retry(key);
  render();
  return plan === "free";
}
/** rv-45 4: what the conversation still needs: its first page, else the next page of a gap (from its cursor). */
export function syncConversation(sessionId: string): void {
  const known = state.conversation.get(sessionId);
  if (!known) return fetchConversation(sessionId);
  const next = conversationNext(known);
  if (next) fetchConversation(sessionId, next.before);
}
/** A fetched page (asked `before`) joins what we have; a gap pages on back until it meets what we had. */
function addConversation(sessionId: string, page: ConversationArtifact, before: number | undefined): void {
  const first = !state.conversation.has(sessionId);
  const next = conversationPage(state.conversation.get(sessionId), page, before);
  state.conversation.set(sessionId, next);
  // The first page, in the open segment: the newest messages in view.
  if (first && leadOpen(sessionId)) setLeadToBottom(true);
  if (conversationNext(next)) setTimeout(() => syncConversation(sessionId), 0);
}
const newestLead = (items: readonly ConversationItem[] | undefined) => (items ?? []).reduce((max, item) => (item.role === "lead" ? Math.max(max, item.at) : max), 0);
const leadOpen = (sessionId: string) => {
  const route = top();
  return route.view === "session" && route.id === sessionId && route.seg === "lead";
};
/** Seen in the open Lead segment: no badge, and new replies count from the newest. */
export function leadSeenNow(sessionId: string, recent: readonly ConversationItem[] | undefined): void {
  state.leadSeen.set(sessionId, Math.max(state.leadSeen.get(sessionId) ?? 0, newestLead(recent)));
  state.unseen.delete(sessionId);
}
/**
 * A snapshot came in: its recent turns join the conversation (a gap pages back for what was missed); a new reply in
 * the open Lead segment is appended with a soft haptic, else it is counted, by key, on the segment's badge.
 */
export function leadNews(sessionId: string, recent: readonly ConversationItem[] | undefined): void {
  if (!recent?.length) return;
  const known = state.conversation.get(sessionId);
  const merged = conversationRecent(known, recent);
  if (merged.state) {
    // Anything new (mine too) in the open segment: followed into view at the bottom; scrolled up, it stays put.
    if (merged.state.items.length > known!.items.length && leadOpen(sessionId) && atBottom()) setLeadToBottom(true);
    state.conversation.set(sessionId, merged.state);
    if (conversationNext(merged.state)) syncConversation(sessionId);
  }
  const seen = state.leadSeen.get(sessionId);
  if (seen === undefined) return void state.leadSeen.set(sessionId, newestLead(recent));
  if (leadOpen(sessionId)) {
    if (newestLead(recent) > seen) {
      haptic("soft");
      // Followed at the bottom; scrolled up: "↓ New messages" instead of a jump.
      const fresh = recent.filter((item) => item.role === "lead" && item.at > seen).length;
      if (newMessages.arrived(sessionId, fresh, atBottom()) === "follow") setLeadToBottom(true);
    }
    return leadSeenNow(sessionId, recent);
  }
  state.unseen.set(sessionId, unseenReplies(state.unseen.get(sessionId) ?? new Set(), recent, seen));
}

const debounced = new Map<string, ReturnType<typeof setTimeout>>();
export const soon = (key: string, run: () => void, ms = 250) => {
  clearTimeout(debounced.get(key));
  debounced.set(key, setTimeout(run, ms));
};

/**
 * The app's actions (actions.ts): kept by the card or bar they belong to, with their id and body. A change: haptics, a
 * render, and once settled, the session fetched and the card let go a little later (an unknown outcome stays).
 */
export const actions = new ActionClient({
  headers,
  uuid,
  // rv-61: one choke point: nothing is sent for a session shown from the cache (actions, fetches, Retry).
  blocked: (sessionId) => (isCached(sessionId) ? CACHED_BLOCK : undefined),
  onBlocked: (_key, why) => showToast(why),
  onNetwork: (ok) => void (state.network = ok),
  onChange: (key, before, now) => {
    // rv-53: a launch request's completion is kept here, whatever screen is up (the action goes 6 s after it settles).
    launchTracks.result(key, now.status);
    // MA-16: a prune's action id (its receipt names it).
    pruneTracks.result(key, now.id);
    // MA-7: the last action's round-trip, from its first send to done (Pi ran it and said so).
    if (now.status === "sending" && !sentAt.has(now.id)) sentAt.set(now.id, Date.now());
    if (now.status === "done" && before !== "done" && sentAt.has(now.id)) {
      health.lastRoundTrip = { ms: Date.now() - sentAt.get(now.id)!, said: now.said };
      sentAt.delete(now.id);
    }
    // MA-2: a diff-comments send: its drafts go only once it is done (else they stay, with its reason).
    // rv-46: only the comments that order carried, as they were; edits and new ones made meanwhile stay.
    const sent = draftSends.get(key);
    if (sent && now.id === sent.id && now.status !== before && now.status === "done") {
      draftSends.delete(key);
      const current = drafts.get(sent.key);
      const left = draftsAfterSend(current, sent.comments, now.status);
      if (left !== current) drafts.set(sent.key, left);
    }
    // M3: a fetch's progress belongs to its view; once done, its artifact is fetched from the relay.
    if (key.startsWith("fetch:")) {
      if (now.status === "done" && before !== "done") void loadArtifact(key, now.id, now.sessionId, now.message ?? "", (now.body as { what: Spec["what"] }).what, (now.body as { eventAt?: number }).eventAt);
      else if (now.status === "rejected" || now.status === "error") haptic("error");
      return render();
    }
    const feel = before === undefined ? undefined : hapticFor(before, now.status);
    if (feel) haptic(feel);
    const view = pendingView(now);
    if (view.settled && now.status !== "failed") {
      soon(`s:${now.sessionId}`, () => void loadSession(now.sessionId).then(afterLoad), 150);
      if (!view.retry && now.status !== "unknown") {
        setTimeout(() => {
          const still = actions.tracked.get(key);
          if (still?.id === now.id && pendingView(still).settled && !pendingView(still).retry) {
            actions.drop(key);
            render();
          }
        }, SETTLED_SHOW_MS);
      }
    }
    render();
  },
});
/** `texts` (MA-7): what its guard asked, kept with it so Retry asks the same. */
export const act = (key: string, sessionId: string, body: ActionBody, said: string, card?: NeedsCard, texts?: GuardTexts) => actions.send(key, sessionId, body, said, card, texts);
/** MA-13: a child shown for 1.5 s is marked seen (seen.ts), as the TUI's dashboard does. */
export const seenDwell = new SeenDwell({
  send: (sessionId, child) => void act(`${sessionId}:seen:${child}`, sessionId, { kind: "seen", child }, `seen ${child}`),
  // rv-58: checked right before the POST: still active in Telegram, visible, and the session able to act.
  may: (sessionId) => telegramActive() && document.visibilityState === "visible" && !blockedFor(sessionId),
});

/** A fetch's body: MA-1's conversation has no child (`eventAt`: the items before it). */
const fetchBody = (spec: Spec): ActionBody => (spec.what === "conversation" ? { kind: "fetch", what: "conversation", ...(spec.eventAt ? { eventAt: spec.eventAt } : {}) }
  : spec.what === "pane" ? { kind: "fetch", what: "pane", child: spec.child } : { kind: "fetch", ...spec, what: spec.what });

/** The fetch is done: its artifact from the relay; a failed download is an error (Try again), a 404 asks Pi again once. */
async function loadArtifact(key: string, actionId: string, sessionId: string, artifactId: string, what: Spec["what"], before?: number): Promise<void> {
  await store.download(key, what, () => api<Artifact>(`sessions/${encodeURIComponent(sessionId)}/artifacts/${encodeURIComponent(artifactId)}`));
  const page = what === "conversation" ? store.get(key, "conversation") as ConversationArtifact | undefined : undefined;
  if (page) addConversation(sessionId, page, before);
  // Settled either way: a new fetch (refetch, Try again) starts from a fresh action. rv-52: only this fetch's own entry.
  actions.release(key, actionId);
  render();
}

/** The artifact if fetched (and still fresh); else a fetch starts (once), and its progress shows. */
export function artifactFor<T extends Artifact>(sessionId: string, spec: Spec): { artifact?: T; key: string } {
  const key = specKey(sessionId, spec);
  const artifact = store.get(key, spec.what) as T | undefined;
  if (artifact) return { artifact, key };
  // rv-56: a pane only when a tap asked for it (store.take), never because the view redrew.
  // rv-61: never from cached data (the client refuses anyway; a pane's tap isn't used up meanwhile).
  if (!actions.tracked.has(key) && !store.error(key) && !isCached(sessionId) && summaryOf(sessionId)?.online && state.network && store.take(key, spec.what)) {
    // Not from inside a render: right after it.
    setTimeout(() => {
      if (!actions.tracked.has(key) && !store.error(key)) void actions.send(key, sessionId, fetchBody(spec), spec.what);
    }, 0);
  }
  return { key };
}

/** A steer or new turn from the app (the compose sheet, a quick action). */
export function sendSteer(sessionId: string, key: string, text: string, said: string): void {
  void act(key, sessionId, { kind: "steer", text }, said);
  // rv-45: at once as a grey bubble, tied to its action; the stored message replaces it.
  const id = actions.tracked.get(key)?.id;
  if (id) state.outbox.set(sessionId, [...(state.outbox.get(sessionId) ?? []).filter((sent) => outgoing(sent).status !== "failed" && outgoing(sent).status !== "rejected"), { id, key, text, status: "sending", at: Date.now() }]);
  setLeadToBottom(true);
}

/** An outbox entry with its action's state: the tracked one, or sent once its action was let go. */
export function outgoing(sent: Outgoing & { key: string }): Outgoing {
  const tracked = actions.tracked.get(sent.key);
  if (tracked?.id === sent.id) return { ...sent, status: tracked.status, ...(tracked.message ? { message: tracked.message } : {}) };
  return { ...sent, status: ["rejected", "error", "expired", "failed", "unknown"].includes(sent.status) ? sent.status : "done" };
}
