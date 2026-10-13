/* History panel — the global, event-sourced timeline.
   Every op across every layer, newest first, tagged by action number + layer. Deleting
   an op rewrites the past: the store drops it from the layer's op log and (Phase 4) the
   bridge replays that layer from there. Reads the live store via useStore. */

import { useState } from "react";
import { useStore } from "./app.jsx";
import { I } from "./icons.jsx";

const CHUNK_COLOR = { terrain: "#5a8fd0", texture: "#6fae74", objects: "#d0a85a", group: "#888" };

function HistoryPanel({ onClose }) {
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
          <div className="t">History
            <span className="s">
              {scope === "layer" ? (activeLayer ? activeLayer.name : "—") : "all layers"}
              {" · "}{rows.length} action{rows.length === 1 ? "" : "s"}
            </span>
          </div>
          <div className="grow" />
          <div className="hist-scope">
            <button className={scope === "layer" ? "active" : ""} onClick={() => setScope("layer")}>This layer</button>
            <button className={scope === "all" ? "active" : ""} onClick={() => setScope("all")}>All</button>
          </div>
          <button className="x" onClick={onClose}><I.Close /></button>
        </div>

        <div className="bb">
          {rows.length === 0 && (
            <div className="hist-empty">No actions yet. Paint on a layer to start the timeline.</div>
          )}
          <div className="hist-list">
            {rows.map(r => (
              <div key={r.action}
                   className={`hist-row ${r.layerId === activeId ? "on-active" : ""}`}>
                <span className="hist-num">#{r.action}</span>
                <span className="hist-chip" style={{ background: CHUNK_COLOR[r.kind] || "#888" }} />
                <span className="hist-layer">{r.layerName}</span>
                <span className="hist-label">{r.label}</span>
                <div className="grow" />
                <button className="iconbtn" title="Delete this action (replays the layer)"
                        onClick={() => B.deleteOp(r.action)}><I.Trash /></button>
              </div>
            ))}
          </div>
        </div>

        <div className="bf">
          <span className="hint">Deleting an action rewrites history — the layer replays from that point.</span>
          <div className="grow" />
          <button className="btn" onClick={onClose}>Close</button>
        </div>
      </div>
    </div>
  );
}

export { HistoryPanel };
