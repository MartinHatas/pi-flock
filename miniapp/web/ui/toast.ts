
// MA-R1: the toast, its own live region over the page and any sheet.
let toastTimer: ReturnType<typeof setTimeout> | undefined;
/** MA-6: its own live region after the sheet (outside the page, which goes inert under a sheet), drawn at once, over it. */
const toastEl = document.getElementById("toast") as HTMLElement;
export function showToast(text: string): void {
  toastEl.textContent = text;
  toastEl.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    toastEl.hidden = true;
    toastEl.textContent = "";
  }, 4_000);
}
