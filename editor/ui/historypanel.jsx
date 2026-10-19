/* History panel — the global, event-sourced timeline.
   Every op across every layer, newest first, tagged by action number + layer. Deleting
   an op rewrites the past: the store drops it from the layer's op log and (Phase 4) the
   bridge replays that layer from there. Reads the live store via useStore. */

import { useState } from "react";
import { useStore } from "./app.jsx";
import { I } from "./icons.jsx";
import { useTranslation } from "react-i18next";
import { layerName, tp } from "./i18n.js";

const CHUNK_COLOR = { terrain: "#5a8fd0", texture: "#6fae74", objects: "#d0a85a", group: "#888" };

// opLabel() (src/js/runtime/layers/Operation.js) builds English rows such as "Raise · 12 dabs" or
// "Generate · Slope (Subtract)"; the words are translated one " · " segment at a time.
function histLabel(label, t) {
  return String(label).split(" · ").map((seg) => {
    let m;
    if ((m = /^(\d+) dabs?$/.exec(seg))) return tp("{count} dab", "{count} dabs", +m[1]);
    if ((m = /^(.+) \((.+)\)$/.exec(seg))) return t(m[1]) + " (" + t(m[2]) + ")";
    return t(seg);
  }).join(" · ");
}

function HistoryPanel({ onClose }) {
  const { t } = useTranslation();
  const snap = useStore();
  const [scope, setScope] = useState("layer"); // "layer" | "all"
  const B = window.ALandEditor;
  const all = (B && B.layers && B.layers.timeline) ? B.layers.timeline() : [];
  const activeId = snap && snap.activeId;
  const activeLayer = (snap && snap.layers || []).find(l => l.id === activeId);
  const rows = scope === "layer" ? all.filter(r => r.layerId === activeId) : all;

  return (
    <div className="scrim" onClick={onClose}>
      <div className="bake-pop history-pop" onClick={(e) => e.stopPropagation()}>
        <div className="bh">
          <div className="ic"><I.History /></div>
          <div className="t">{t("History")}
            <span className="s">
              {scope === "layer" ? (activeLayer ? layerName(activeLayer.name) : "—") : t("all layers")}
              {" · "}{tp("{count} action", "{count} actions", rows.length)}
            </span>
          </div>
          <div className="grow" />
          <div className="hist-scope">
            <button className={scope === "layer" ? "active" : ""} onClick={() => setScope("layer")}>{t("This layer")}</button>
            <button className={scope === "all" ? "active" : ""} onClick={() => setScope("all")}>{t("All")}</button>
          </div>
          <button className="x" onClick={onClose}><I.Close /></button>
        </div>

        <div className="bb">
          {rows.length === 0 && (
            <div className="hist-empty">{t("No actions yet. Paint on a layer to start the timeline.")}</div>
          )}
          <div className="hist-list">
            {rows.map(r => (
              <div key={r.action}
                   className={`hist-row ${r.layerId === activeId ? "on-active" : ""}`}>
                <span className="hist-num">#{r.action}</span>
                <span className="hist-chip" style={{ background: CHUNK_COLOR[r.kind] || "#888" }} />
                <span className="hist-layer">{layerName(r.layerName)}</span>
                <span className="hist-label">{histLabel(r.label, t)}</span>
                <div className="grow" />
                <button className="iconbtn" title={t("Delete this action (replays the layer)")}
                        onClick={() => B.deleteOp(r.action)}><I.Trash /></button>
              </div>
            ))}
          </div>
        </div>

        <div className="bf">
          <span className="hint">{t("Deleting an action rewrites history — the layer replays from that point.")}</span>
          <div className="grow" />
          <button className="btn" onClick={onClose}>{t("Close")}</button>
        </div>
      </div>
    </div>
  );
}

export { HistoryPanel };
