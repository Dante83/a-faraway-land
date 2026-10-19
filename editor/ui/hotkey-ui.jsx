/* Hotkeys, as the React UI sees them: a subscription hook plus the little pieces that print a
   binding (menu label, tooltip suffix, keycaps). The registry itself is src/hotkeys.js. */

import { useEffect, useState } from "react";
import { tn } from "./i18n.js";

const reg = () => (window.ALandEditor && window.ALandEditor.hotkeys) || null;

// Re-render whenever any binding (or the layout map) changes. Returns the registry (or null in a
// harness without it), so a component can write `const hk = useHotkeys(); hk && hk.label(id)`.
function useHotkeys() {
  const [, bump] = useState(0);
  useEffect(() => {
    const r = reg();
    return r ? r.subscribe(() => bump((n) => n + 1)) : undefined;
  }, []);
  return reg();
}

// "Brush (B)" — a tooltip with the action's key appended when it has one.
function withKey(text, id, hk) {
  const k = hk && id ? hk.label(id) : "";
  return k ? `${text} (${k})` : text;
}

// The caps for one binding, drawn with the docs' <kbd>.
function KeyCaps({ id, empty = "—" }) {
  const hk = useHotkeys();
  const caps = hk ? hk.caps(id) : [];
  if (!caps.length) return <span className="hk-none">{empty}</span>;
  return <span className="hk-caps">{caps.map((c, i) => <kbd key={i}>{c}</kbd>)}</span>;
}

// The registry (src/hotkeys.js) is a classic script with English labels. Its strings are shown through
// t() here; the ones that no UI table already carries are listed so the key extractor sees them.
const HOTKEY_GROUPS_AND_LABELS = [
  tn("View"), tn("Tools"),
  tn("Import Textures…"),
  tn("Show / hide the tool rail"), tn("Show / hide the right panel"), tn("Show / hide the status bar"),
  tn("Show / hide the grid"), tn("Show / hide the axis gizmo"), tn("Show / hide the minimap"),
  tn("Show / hide the brush cursor"), tn("Switch Terrain ⇄ World workspace")
];

// "Tools · Geometry" is built from two words, so it is translated word by word.
function groupLabel(group, t) {
  const m = /^Tools · (.+)$/.exec(group || "");
  return m ? t("Tools") + " · " + t(m[1]) : t(group);
}

export { useHotkeys, withKey, KeyCaps, groupLabel, HOTKEY_GROUPS_AND_LABELS };
