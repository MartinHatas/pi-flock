import { loadSession } from "../data.ts";
import { needsLive } from "../open-flow.ts";
import { highlight, SearchIndex } from "../search.ts";
import { afterLoad, go, isCached, landFocus, loadingSessions, render, setCardFocus, state } from "../state.ts";
import { tg } from "../tg.ts";
import { h, root } from "../ui/dom.ts";

// MA-R1: the search dialog (MA-17); the index and its matching are search.ts (DOM-free).
// ── MA-17: search (search.ts) and filters (filters.ts), in the app only ──
const searchIndex = new SearchIndex();
const searchRoot = document.getElementById("search")!;
/** The search dialog while open: its query, what opened it (focus goes back), the debounce. */
export let search: { query: string; opener?: HTMLElement; timer?: ReturnType<typeof setTimeout> } | undefined;
const searchRows = () => (state.list.data ?? []).map((summary) => ({ summary, snapshot: state.sessions.get(summary.sessionId)?.data, cached: isCached(summary.sessionId) }));
function openSearch(opener?: HTMLElement): void {
  search = { query: "", ...(opener ? { opener } : {}) };
  searchRoot.replaceChildren(h("div", { class: "sheet-backdrop search-backdrop", "data-act": "search-close" },
    h("section", { class: "sheet search", role: "dialog", "aria-modal": "true", "aria-labelledby": "search-title" },
      h("div", { class: "search-head" },
        h("h2", { id: "search-title", class: "sheet-title" }, "Search"),
        h("button", { class: "link", "data-act": "search-close", "aria-label": "Close search" }, "Done")),
      h("input", { id: "search-input", class: "field", type: "search", placeholder: "Sessions, children, questions, the Feed…", autocomplete: "off", "aria-controls": "search-results", "aria-describedby": "search-count" }),
      h("p", { id: "search-count", class: "hint search-count", role: "status", "aria-live": "polite" }, "Type to search what the app has loaded."),
      h("div", { id: "search-results", class: "search-results" }))));
  searchRoot.hidden = false;
  document.body.classList.add("sheet-open");
  // MA-4's modal rule: the page behind is out of reach until it closes.
  root.inert = true;
  tg?.BackButton?.show();
  searchRoot.querySelector<HTMLInputElement>("#search-input")!.focus();
  // What the list names but the app hasn't loaded yet (the same reads as opening each): searched once it is in.
  const missing = (state.list.data ?? []).map((row) => row.sessionId).filter((id) => needsLive(state.sessions.get(id), loadingSessions.has(id), false));
  if (missing.length) void Promise.all(missing.map(loadSession)).then(() => {
    afterLoad();
    showSearch();
  });
}
export function closeSearch(): void {
  if (!search) return;
  clearTimeout(search.timer);
  const opener = search.opener;
  search = undefined;
  searchRoot.hidden = true;
  searchRoot.replaceChildren();
  document.body.classList.remove("sheet-open");
  root.inert = false;
  render();
  opener?.focus({ preventScroll: true });
}
/** The results for the query now (the index brought up to date first: only changed sessions are indexed again). */
function showSearch(): void {
  if (!search) return;
  searchIndex.update(searchRows());
  const groups = searchIndex.query(search.query);
  const total = groups.reduce((sum, group) => sum + group.total, 0);
  searchRoot.querySelector("#search-count")!.textContent = !search.query.trim() ? "Type to search what the app has loaded." : total ? `${total} result${total === 1 ? "" : "s"}` : "No results";
  const marked = (text: string) => highlight(text, search!.query).map((part) => (part.hit ? h("mark", {}, part.text) : part.text));
  searchRoot.querySelector("#search-results")!.replaceChildren(...groups.map((group) => h("section", { class: "search-group", "aria-label": group.label },
    h("h3", { class: "search-group-title" }, `${group.label}${group.total > group.results.length ? ` · ${group.results.length} of ${group.total}` : ""}`),
    h("ul", { role: "list" }, group.results.map((result) => h("li", {},
      h("button", { class: "search-result", "data-act": "search-go", "data-result": result.key, "data-group": group.kind },
        h("span", { class: "search-title" }, marked(result.title)),
        h("span", { class: "hint search-sub" }, result.sub ? [marked(result.sub), " · "] : null, result.session, result.cached ? " · cached" : ""))))))));
}
function searchGo(key: string): void {
  const result = searchIndex.query(search?.query ?? "", Infinity).flatMap((group) => group.results).find((item) => item.key === key);
  closeSearch();
  if (!result) return;
  // MA-3's focus: a needs-you card is found, scrolled to and flashed once its session is live.
  if (result.target.focus) setCardFocus(result.target.focus);
  go(result.target.route);
  if (result.target.focus) landFocus();
}
/** MA-R1: the dialog's listeners (the shell calls it in the boot order). */
export function initSearch(): void {
  searchRoot.addEventListener("input", (event) => {
    if (!search || (event.target as HTMLElement).id !== "search-input") return;
    search.query = (event.target as HTMLInputElement).value;
    clearTimeout(search.timer);
    search.timer = setTimeout(showSearch, 150);
  });
  searchRoot.addEventListener("keydown", (event) => {
    if (!search) return;
    if (event.key === "Escape") return closeSearch();
    const items = [...searchRoot.querySelectorAll<HTMLElement>("#search-input, .search-result")];
    const at = items.indexOf(document.activeElement as HTMLElement);
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      items[Math.max(0, Math.min(items.length - 1, at + (event.key === "ArrowDown" ? 1 : -1)))]?.focus();
    } else if (event.key === "Enter" && at === 0) {
      event.preventDefault();
      clearTimeout(search.timer);
      showSearch();
      searchRoot.querySelector<HTMLElement>(".search-result")?.click();
    }
  });
  searchRoot.addEventListener("click", (event) => {
    const el = (event.target as HTMLElement).closest<HTMLElement>("[data-act]");
    if (!el || !searchRoot.contains(el)) return;
    if (el.dataset.act === "search-close" && (el === event.target || !el.classList.contains("search-backdrop"))) return closeSearch();
    if (el.dataset.act === "search-go") searchGo(el.dataset.result!);
  });
}

export const searchHandlers: Record<string, (el: HTMLElement) => void | Promise<void>> = {
  "open-search": (el) => openSearch(el),
};
