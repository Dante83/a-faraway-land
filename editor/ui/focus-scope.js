/* Keyboard focus containment. Tab used to walk straight out of a dialog (or the start page) into
   the editor underneath it, landing on controls the user could not see. While a dialog is up, Tab
   and Shift+Tab now cycle inside the topmost one; a dialog opened by a click gets focus on first Tab.
   One document-level handler, so every modal is covered without each one opting in. */

const FOCUSABLE = [
  "a[href]", "button", "input", "select", "textarea", "summary", "[contenteditable='true']", "[tabindex]",
].join(",");

// The topmost dialog: the last .scrim in the DOM, else the boot gate (start page / wizard).
function topLayer() {
  const scrims = document.querySelectorAll(".scrim");
  if (scrims.length) return scrims[scrims.length - 1];
  return document.querySelector(".boot-gate");
}

function tabbable(root) {
  const out = [];
  root.querySelectorAll(FOCUSABLE).forEach((el) => {
    if (el.disabled || el.tabIndex < 0 || el.type === "hidden") return;
    if (el.closest("[inert],[hidden]")) return;
    if (el.getClientRects().length === 0) return;                       // display:none somewhere above
    if (getComputedStyle(el).visibility === "hidden") return;
    out.push(el);
  });
  return out;
}

function onKeyDown(e) {
  if (e.key !== "Tab" || e.ctrlKey || e.metaKey || e.altKey || e.defaultPrevented) return;
  const layer = topLayer();
  if (!layer) return;
  const items = tabbable(layer);
  if (!items.length) { e.preventDefault(); return; }
  const first = items[0], last = items[items.length - 1];
  const a = document.activeElement;
  if (!a || !layer.contains(a)) { e.preventDefault(); (e.shiftKey ? last : first).focus(); return; }
  if (e.shiftKey && a === first) { e.preventDefault(); last.focus(); }
  else if (!e.shiftKey && a === last) { e.preventDefault(); first.focus(); }
}

window.addEventListener("keydown", onKeyDown, true);

/* Arrow-key browsing for pickers. A container marked `data-pickgrid` (and tabIndex 0, so a click on a
   tile leaves it focused) holds items marked `data-pick="on"` (the current one) or `data-pick="off"`.
   ←/→ step through the items in order; ↑/↓ move to the nearest item in the row above/below, or step
   when everything sits on one row. The new item is click()ed, so the picker's own onClick does the
   selecting and nothing here needs to know what a material or a model is. */
function pickNeighbour(items, cur, key) {
  if (key === "ArrowLeft") return items[cur - 1];
  if (key === "ArrowRight") return items[cur + 1];
  const rects = items.map((el) => el.getBoundingClientRect());
  const down = key === "ArrowDown";
  const r = rects[cur];
  const cx = r.left + r.width / 2;
  let best = null, bestRow = null, bestDx = 0;
  rects.forEach((q, i) => {
    const dy = q.top - r.top;
    if (down ? dy <= 2 : dy >= -2) return;                       // not in the direction asked
    // Nearest row first, then the closest column within it.
    if (bestRow === null || Math.abs(dy) < Math.abs(bestRow) - 2) { bestRow = dy; best = null; }
    if (Math.abs(dy - bestRow) > 2) return;
    const dx = Math.abs(q.left + q.width / 2 - cx);
    if (best === null || dx < bestDx) { best = i; bestDx = dx; }
  });
  if (best !== null) return items[best];
  const oneRow = rects.every((q) => Math.abs(q.top - r.top) <= 2);
  return oneRow ? items[cur + (down ? 1 : -1)] : undefined;
}

function onPickKey(e) {
  if (!e.key.startsWith("Arrow") || e.ctrlKey || e.metaKey || e.altKey || e.shiftKey || e.defaultPrevented) return;
  const t = e.target;
  if (!t || !t.closest) return;
  const tag = t.tagName;
  if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || t.isContentEditable) return;
  const grid = t.closest("[data-pickgrid]");
  if (!grid) return;
  const items = Array.from(grid.querySelectorAll("[data-pick]")).filter((el) => el.getClientRects().length);
  if (!items.length) return;
  e.preventDefault();
  e.stopPropagation();                  // keep A-Frame's arrow-key fly controls out of it
  const cur = items.findIndex((el) => el.dataset.pick === "on");
  const next = cur < 0 ? items[e.key === "ArrowLeft" || e.key === "ArrowUp" ? items.length - 1 : 0]
                       : pickNeighbour(items, cur, e.key);
  if (!next) return;
  next.click();
  next.scrollIntoView({ block: "nearest", inline: "nearest" });
}

// Capture phase on window so the camera controls never see these keys while a picker holds focus.
window.addEventListener("keydown", onPickKey, true);
