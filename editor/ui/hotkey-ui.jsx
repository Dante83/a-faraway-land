/* Hotkeys, as the React UI sees them: a subscription hook plus the little pieces that print a
   binding (menu label, tooltip suffix, keycaps). The registry itself is src/hotkeys.js. */

import { useEffect, useState } from "react";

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

export { useHotkeys, withKey, KeyCaps };
