/* Right panel — Layers (store-driven). Reads window.ALandEditor.layers via useStore
   (defined in app.jsx) and drives every control through real store actions.

   Root chunk groups (Terrain/Texture/Objects) are structural: fixed icon, locked name,
   not deletable. Subgroups nest under a chunk. Blend modes apply to terrain only. */

import React, { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { useStore } from "./app.jsx";
import { I } from "./icons.jsx";
import { layerName, t as T, tn, tp } from "./i18n.js";
import { InfoTip, Seg, Slider } from "./leftrail.jsx";
import { MaskSlot, MaskStackRows, maskPropSections, masksRootSelected, selectedMaskId, useMaskLib } from "./masks.jsx";
import { RoadFixButton } from "./modals.jsx";
import { MM_PLACE, MiniMap, bedRegionImage, mmDots, mmTextureCoverage, reliefImage } from "./viewport.jsx";

const BLEND_LABEL = {
  add: tn("Add"), replace: tn("Replace"), raise: tn("Raise only"), lower: tn("Lower only"),
};
const CHUNK_ICON = { terrain: "Geometry", texture: "Paint", objects: "Objects", sound: "Sound", bed: "AreaEmit", water: "Water", paths: "Paths", lighting: "Lighting", navmesh: "Navmesh" };

// Live per-layer thumbnail: renders what the layer actually holds, the same way the PREVIEW
// pane does — terrain relief, texture coverage, or object-density dots. Reuses the bridge
// samplers + reliefImage() from viewport.jsx. Terrain: the base layer shows the pristine
// heightmap, a sculpt layer shows its delta (so the two read differently), a folder shows
// the composited relief. All samplers read LIVE director caches, so edits show within a
// redraw tick. Redraws on store mutations (rev) AND on a light interval so streaming tiles
// and freshly-painted edits both converge (plain sculpts don't bump the store).
const THUMB_N = 40;

function LayerThumb({ layer }) {
  const ref = useRef(null);
  const snap = useStore();
  const layers = (snap && snap.layers) || [];
  const rev = snap && snap.rev;
  const byId = {}; layers.forEach(l => { byId[l.id] = l; });
  const chunkOf = (l) => { let n = l, g = 0; while (n && g++ < 64) { if (n.chunk) return n.chunk; n = n.parentId ? byId[n.parentId] : null; } return null; };
  const chunk = layer.kind === "group" ? chunkOf(layer) : layer.kind;
  // Terrain display mode: folder → composited, base layer → pristine, sculpt → its delta.
  const tmode = layer.kind === "group" ? "absolute" : (layer.isBase ? "base" : "delta");

  useEffect(() => {
    const B = window.ALandEditor, cv = ref.current;
    if (!B || !cv) return;
    if (cv.width !== THUMB_N) { cv.width = THUMB_N; cv.height = THUMB_N; }
    const ctx = cv.getContext("2d");
    const ids = (layer.kind === "group" && B.contentLayerIds) ? B.contentLayerIds(layer.id, chunk) : [layer.id];

    let alive = true, timer = 0;
    const draw = () => {
      if (!alive) return;
      if (chunk === "texture") {
        const cov = mmTextureCoverage(B, ids, THUMB_N);
        if (cov) {
          const img = ctx.createImageData(THUMB_N, THUMB_N);
          for (let k = 0; k < THUMB_N * THUMB_N; k++) { const v = 22 + cov[k] * 226, o = k * 4; img.data[o] = v; img.data[o + 1] = v; img.data[o + 2] = v; img.data[o + 3] = 255; }
          ctx.putImageData(img, 0, 0);
        }
      } else if (MM_PLACE[chunk]) {
        // Placement DENSITY only — instance dots on a dark field (no relief). Every placement
        // kind (objects, emitters, water bits, path nodes, lights), not just objects: the
        // others used to fall through to the terrain branch and draw the global sculpt delta.
        const size = B.getWorldSize && B.getWorldSize();
        ctx.fillStyle = "#16202c"; ctx.fillRect(0, 0, THUMB_N, THUMB_N);
        mmDots(ctx, B, ids, THUMB_N, size, "rgba(230, 238, 242, 0.95)", 1.4);
      } else if (layer.kind === "bed") {
        // A bed layer's content IS its painted region, drawn in the layer's own colour —
        // the same hue the minimap and the viewport overlay use.
        ctx.fillStyle = "#16202c"; ctx.fillRect(0, 0, THUMB_N, THUMB_N);
        const regions = B.sampleBedRegions && B.sampleBedRegions(THUMB_N);
        if (regions && regions.length) {
          const img = bedRegionImage(ctx, regions, THUMB_N, layer.id);
          const base = ctx.getImageData(0, 0, THUMB_N, THUMB_N);
          for (let k = 0; k < THUMB_N * THUMB_N; k++) {
            const o = k * 4, a = img.data[o + 3] / 255;
            if (a <= 0) continue;
            base.data[o] = base.data[o] * (1 - a) + img.data[o] * a;
            base.data[o + 1] = base.data[o + 1] * (1 - a) + img.data[o + 1] * a;
            base.data[o + 2] = base.data[o + 2] * (1 - a) + img.data[o + 2] * a;
          }
          ctx.putImageData(base, 0, 0);
        }
      } else {
        const grid = B.sampleTerrainIsolation && B.sampleTerrainIsolation(ids, THUMB_N, tmode);
        if (grid) ctx.putImageData(reliefImage(ctx, grid, THUMB_N), 0, 0);
      }
    };
    draw();
    timer = setInterval(draw, 700);   // converge as tiles stream + reflect live edits
    return () => { alive = false; clearInterval(timer); };
  }, [rev, layer.id, chunk, tmode]);

  return <canvas ref={ref} className="thumb" />;
}

// " · ◐ <mask name>" when a layer links a mask.
function maskTag(layer) {
  const B = window.ALandEditor;
  const r = layer.maskRef;
  if (!r || r.enabled === false) return "";
  const m = B && B.masks && B.masks.get(r.id);
  return m ? ` · ◐ ${m.name}` : "";
}

function layerSubtitle(layer) {
  const op = Math.round((layer.opacity != null ? layer.opacity : 1) * 100);
  if (layer.kind === "terrain") {
    return `${T("Terrain")} · ${T(BLEND_LABEL[layer.blend] || "Add")} · ${op}%${maskTag(layer)}`;
  }
  if (layer.kind === "texture") {
    const mat = (layer.texture && layer.texture.materialId) || T("no material");
    const src = layer.isBase ? " · " + T("base") : (layer.texture && layer.texture.fill ? " · " + T("auto") : "");
    return `${mat} · ${op}%${src}${maskTag(layer)}`;
  }
  if (layer.kind === "objects") {
    const n = (layer.objects && layer.objects.instances && layer.objects.instances.length) || 0;
    return (n ? `${T("Scatter")} · ${n}` : T("Scatter")) + maskTag(layer);
  }
  // A bed layer plays a PLAYLIST, so the subtitle names it and answers "what will I hear
  // here?" — how many tracks and whether they play together or in turn. An unassigned bed
  // says so plainly: a painted region that plays nothing is silent with nothing to explain it.
  if (layer.kind === "bed") {
    const B = window.ALandEditor;
    const entry = (B && B.ambience && B.ambience.forLayer) ? B.ambience.forLayer(layer) : null;
    if (!entry) return `${T("no playlist")} · ${op}%`;
    if (entry.url !== undefined) return `${entry.name} · ${T("stream")} · ${op}%`;   // a stream has a url, a playlist has tracks
    const n = entry.tracks.length;
    const mode = entry.mode === "through" ? (entry.order === "shuffle" ? T("shuffle") : T("in order")) : T("together");
    // A time-limited playlist says when, right in the list: a Night-only bed that is silent
    // at noon is working, and nothing else on screen would tell you so.
    const tod = (entry.condition && entry.condition.timeOfDay) || [];
    const when = tod.length ? ` · ${tod.map((x) => T(x)).join("/")}` : "";
    return `${entry.name} · ${tp("{count} track", "{count} tracks", n)} · ${mode}${when} · ${op}%`;
  }
  // Next-wave chunks share a placement payload (instances/paths); show the count or the kind.
  if (layer.sound || layer.water || layer.paths || layer.lighting || layer.navmesh) {
    const pl = layer[layer.kind] || {};
    const n = (pl.instances && pl.instances.length) || 0;
    const NOUN = T({ sound: tn("Emitters"), water: tn("Bodies"), paths: tn("Routes"), lighting: tn("Lights"), navmesh: tn("Walkability") }[layer.kind] || layer.kind);
    return n ? `${NOUN} · ${n}` : NOUN;
  }
  return layer.kind;
}

// Inline-editable name: single click while the row is ACTIVE (or Enter on the field)
// edits; Enter/blur commits, Esc cancels. Locked names (root chunks) render as plain text.
function EditableName({ value, suffix, active, locked, onCommit, isLayer }) {
  const { t } = useTranslation();
  const [editing, setEditing] = useState(false);
  // A layer still wearing the app's default name shows it translated; typing a name makes it the user's own.
  const shown = isLayer ? layerName(value) : value;
  const [draft, setDraft] = useState(shown);
  const commit = (d) => { const v = d.trim(); onCommit(!v || v === shown ? value : v); setEditing(false); };
  // A built-in chunk root ("Water", "Lighting"…) is not renameable, so its name is ours to translate.
  if (locked) return <span className="name-text locked">{isLayer ? layerName(value) : value}{suffix || ""}</span>;
  if (editing) {
    return (
      <input className="name-edit" autoFocus value={draft}
             onClick={(e) => e.stopPropagation()}
             onChange={(e) => setDraft(e.target.value)}
             onBlur={() => commit(draft)}
             onKeyDown={(e) => {
               if (e.key === "Enter") commit(draft);
               else if (e.key === "Escape") { setDraft(shown); setEditing(false); }
             }} />
    );
  }
  return (
    <span className="name-text"
          title={t("Click to rename")}
          onClick={(e) => { if (active) { e.stopPropagation(); setDraft(shown); setEditing(true); } }}
          onDoubleClick={(e) => { e.stopPropagation(); setDraft(shown); setEditing(true); }}>
      {shown}{suffix || ""}
    </span>
  );
}

// Per-type UI config for the procedural mask. The range types (height/slope/curvature)
// share a min/max-band layout; aspect is special (a facing direction + spread), since
// direction is circular and a plain min/max band reads badly.
//   toUI/fromUI map stored units ↔ slider integers; feather shares the value unit.
const MASK_UI = {
  height:    { unit: "%",  lo: 0,    hi: 100, step: 1, toUI: v => Math.round(v * 100), fromUI: v => +v / 100,
               flo: 0, fhi: 30, ftoUI: v => Math.round(v * 100), ffromUI: v => +v / 100, lab: [tn("Min height"), tn("Max height")] },
  slope:     { unit: "°",  lo: 0,    hi: 90,  step: 1, toUI: v => Math.round(v),       fromUI: v => +v,
               flo: 0, fhi: 30, ftoUI: v => Math.round(v),       ffromUI: v => +v,       lab: [tn("Min slope"), tn("Max slope")] },
  curvature: { unit: "",   lo: -100, hi: 100, step: 5, toUI: v => Math.round(v * 100), fromUI: v => +v / 100,
               flo: 0, fhi: 50, ftoUI: v => Math.round(v * 100), ffromUI: v => +v / 100, lab: [tn("Concave ◡"), tn("Convex ◠")] },
  // insolation/wind band over a 0..1 exposure scalar (like height, shown as %).
  insolation:{ unit: "%",  lo: 0,    hi: 100, step: 1, toUI: v => Math.round(v * 100), fromUI: v => +v / 100,
               flo: 0, fhi: 40, ftoUI: v => Math.round(v * 100), ffromUI: v => +v / 100, lab: [tn("Min sun"), tn("Max sun")] },
  wind:      { unit: "%",  lo: 0,    hi: 100, step: 1, toUI: v => Math.round(v * 100), fromUI: v => +v / 100,
               flo: 0, fhi: 40, ftoUI: v => Math.round(v * 100), ffromUI: v => +v / 100, lab: [tn("Min exposure"), tn("Max exposure")] },
  // shoreline: min = inland reach, max = offshore reach (meters around the waterline);
  // water: depth band below the waterline (meters). Both need the project's sea level
  // (Project Properties) — without one they mask everything OUT.
  shoreline: { unit: "m",  lo: 0,    hi: 400, step: 1, toUI: v => Math.round(v),       fromUI: v => +v,
               flo: 0, fhi: 100, ftoUI: v => Math.round(v),      ffromUI: v => +v,      lab: [tn("Inland reach"), tn("Offshore reach")] },
  water:     { unit: "m",  lo: 0,    hi: 500, step: 1, toUI: v => Math.round(v),       fromUI: v => +v,
               flo: 0, fhi: 50,  ftoUI: v => Math.round(v),      ffromUI: v => +v,      lab: [tn("Min depth"), tn("Max depth")] },
};

// 8-point compass label for an azimuth (0 = N, clockwise).
function compass(az) {
  const dirs = ["N", "NE", "E", "SE", "S", "SW", "W", "NW"];
  return dirs[Math.round((((az % 360) + 360) % 360) / 45) % 8];
}

// Insolation's sun is set by PLACE + DATE + season range (the bake), NOT a hand-aimed angle —
// the field integrates real sun positions across a Gaussian window of days, with cast shadows,
// into minutes of direct sun. This row is the whole control surface: it states the place/date
// the live field was baked for, and offers Rebake (re-run against the CURRENT terrain) and
// Settings… (open the bake modal to change lat/long/date/spread). It's also a function of the
// terrain, so it goes stale on sculpt/erode — Rebake (and any full Bake & Export) refreshes it.
function InsolationBakeRow() {
  const { t } = useTranslation();
  const B = window.ALandEditor;
  const [busy, setBusy] = useState(false);
  const [prog, setProg] = useState(0);
  const fld = (B && B.getInsolationField()) || null;
  const baked = !!fld;
  const rebake = () => {
    if (!B || !B.generateInsolationField || busy) return;
    setBusy(true); setProg(0);
    B.generateInsolationField(B.getInsolationRecipe() || {}, (f) => setProg(f || 0))
      .then(() => setBusy(false))
      .catch((e) => { setBusy(false); console.error("[a-faraway-land editor] insolation rebake:", e); });
  };
  const openSettings = () => window.dispatchEvent(new CustomEvent("aland:open-insolation"));
  const hemi = (v) => (v >= 0 ? `${v}°N` : `${-v}°S`);
  let info;
  if (baked) {
    const date = (fld.centerISO || "").slice(0, 10);
    const spr = fld.spreadDays != null ? ` ±${fld.spreadDays}d` : "";
    const mins = fld.refMinutes ? t("  ·  up to {min} min/day daylight", { min: Math.round(fld.refMinutes) }) : "";
    info = t("☀ Real sun · {place} · {date}", { place: `${hemi(fld.lat)}, ${fld.lon}°`, date: `${date}${spr}${mins}` });
  } else {
    info = t("Not baked — the sun is set by place & date (Settings…), not a fixed angle. Bake to compute exposure.");
  }
  return (
    <div style={{ marginTop: 6, display: "flex", flexDirection: "column", gap: 4 }}>
      <div style={{ fontSize: 11, color: "var(--text-faint)", lineHeight: 1.4 }}>{info}</div>
      <div style={{ display: "flex", gap: 6 }}>
        <button className="btn" style={{ fontSize: 12, flex: 1 }} onClick={rebake} disabled={busy}>
          {busy ? t("Baking… {pct}%", { pct: Math.round(prog * 100) }) : (baked ? t("Rebake") : t("Bake"))}
        </button>
        <button className="btn" style={{ fontSize: 12 }} onClick={openSettings} disabled={busy}>{t("Settings…")}</button>
      </div>
    </div>
  );
}

// Solve Water — the global hydrology bake (WaterSolve engine via ALandEditor). Water is
// a WORLD bit, not a per-layer recompute: intents (sea level, lake bits, sources, sinks)
// live on the water layers; this row derives the actual water from them + the current
// terrain. Shown whenever the active chunk is Water. Sea level is the project's
// (Project Properties; none = no ocean); results park on the bridge (B.getWaterSolve) for the viewport
// preview and the Bake & Export tile stack.
function WaterSolveRow() {
  const { t } = useTranslation();
  const B = window.ALandEditor;
  const [busy, setBusy] = useState(false);
  const [prog, setProg] = useState(0);
  const [showSettings, setShowSettings] = useState(false);
  const [, bump] = useState(0);
  const S = (B && B.getWaterSolve()) || null;
  const intents = (B && B.waterIntentCount) ? B.waterIntentCount() : 0;
  // Sticky solve settings (localStorage via the bridge). Interactive solves default to
  // 2048 for iteration speed; Compile Land re-solves at the SAME resolution (refreshWaterForBake),
  // so the carve loop's walls meet the grid they were built for. Raise it here for a native bake.
  const cfg = (B && B.waterSettings) ? B.waterSettings() : {};
  const P = cfg.params || {};
  // Small worlds cap the solve at 0.25 m a cell (B.waterSolveResolution): show what it really uses.
  const resCap = (B && B.waterSolveResolution) ? B.waterSolveResolution(1 << 16) : 4096;
  const saveCfg = (patch, paramPatch) => {
    if (!B || !B.saveWaterSettings) return;
    const next = { ...cfg, ...patch, params: { ...P, ...(paramPatch || {}) } };
    B.saveWaterSettings(next); bump(x => x + 1);
  };
  const solve = () => {
    if (!B || !B.generateWaterSolve || busy) return;
    setBusy(true); setProg(0);
    B.generateWaterSolve({ resolution: cfg.resolution || 2048, interactive: true }, (f) => setProg(f || 0))
      .then(() => { setBusy(false); bump(x => x + 1); })
      .catch((e) => { setBusy(false); console.error("[a-faraway-land editor] water solve:", e); });
  };
  const togglePreview = () => {
    if (!B || !B.setWaterPreview) return;
    B.setWaterPreview(!(B.ui && B.ui.waterPreview));
    bump(x => x + 1);
  };
  let info;
  if (S && S.stats) {
    const falls = S.waterfalls ? S.waterfalls.length : 0;
    info = [t("💧 {count} bodies", { count: S.bodies.length }), t("{count} river cells", { count: S.stats.riverCells }), tp("{count} waterfall", "{count} waterfalls", falls)].join(" · ");
  } else {
    info = intents
      ? tp("{count} intent placed — Solve to derive extent, flow and falls.", "{count} intents placed — Solve to derive extent, flow and falls.", intents)
      : t("Place lake / source / sink intents (sea level is in Project Properties), then Solve. Gravity does the rest.");
  }
  // Round 3: runoff quietly rains rivers everywhere — when it's on, SAY so up front
  // ("why are there rivers without a lake" was this, working as designed).
  if (P.rainRunoffPerKm2 > 0) info += " · " + t("⚠ ambient runoff ON ({value} m³/s·km² — set 0 in ⚙ for authored-only water)", { value: P.rainRunoffPerKm2 });
  return (
    <div style={{ margin: "6px 8px", display: "flex", flexDirection: "column", gap: 4 }}>
      <div style={{ fontSize: 11, color: "var(--text-faint)", lineHeight: 1.4 }}>{info}</div>
      <div style={{ display: "flex", gap: 6, alignItems: "center" }}>
        <button className="btn" style={{ fontSize: 12, flex: 1 }} onClick={solve} disabled={busy}>
          {busy ? t("Solving… {pct}%", { pct: Math.round(prog * 100) }) : (S ? t("Re-solve Water") : t("Solve Water"))}
        </button>
        <label style={{ fontSize: 11, display: "flex", alignItems: "center", gap: 4, cursor: "pointer" }}
               title={t("Show the solved water surface in the viewport")}>
          <input type="checkbox" checked={!!(B && B.ui && B.ui.waterPreview)} onChange={togglePreview} />
          {t("Preview")}
        </label>
        <button className="btn" style={{ fontSize: 12 }} onClick={() => setShowSettings(s => !s)}
                title={t("Solve settings")}>⚙</button>
      </div>
      {showSettings && (
        <div style={{ display: "flex", flexDirection: "column", gap: 6, padding: "6px 2px 2px" }}>
          <label style={{ fontSize: 11, display: "flex", justifyContent: "space-between", alignItems: "center", gap: 6 }}>
            {t("Solve resolution")}
            <select className="dd sm" value={Math.min(cfg.resolution || 2048, resCap)}
                    title={resCap < 4096 ? t("This world is small: the solve never runs finer than {cell} m a cell, so {res} is the most it uses.", { cell: 0.25, res: resCap }) : undefined}
                    onChange={(e) => saveCfg({ resolution: +e.target.value })}>
              {resCap < 1024 && <option value={resCap}>{resCap}</option>}
              <option value={1024} disabled={1024 > resCap}>{t("Fast · 1024")}</option>
              <option value={2048} disabled={2048 > resCap}>{t("Balanced · 2048")}</option>
              <option value={4096} disabled={4096 > resCap}>{t("Native · 4096")}</option>
            </select>
          </label>
          <Slider label="River width" unit="×√Q m"
                  value={P.widthK != null ? P.widthK : 4} min={1} max={12}
                  onChange={(v) => saveCfg({}, { widthK: v })} />
          <Slider label="Meander" unit="%"
                  value={Math.round((P.routeWander != null ? P.routeWander : 0.5) * 100)} min={0} max={100}
                  onChange={(v) => saveCfg({}, { routeWander: v / 100 })} />
          <Slider label="Ambient runoff (rain)" unit=" m³/s·km²"
                  value={P.rainRunoffPerKm2 != null ? Math.round(P.rainRunoffPerKm2) : 0} min={0} max={5}
                  onChange={(v) => saveCfg({}, { rainRunoffPerKm2: v })} />
          <Slider label="River absorb" unit="%/km"
                  value={Math.round((P.riverAbsorbPerKm != null ? P.riverAbsorbPerKm : 0.02) * 100)} min={0} max={20}
                  onChange={(v) => saveCfg({}, { riverAbsorbPerKm: v / 100 })} />
          <label style={{ fontSize: 11, display: "flex", alignItems: "center", gap: 4, cursor: "pointer" }}
                 title={t("Rivers pooling in unclaimed depressions fill them to their spill")}>
            <input type="checkbox" checked={P.autoLakes !== false}
                   onChange={(e) => saveCfg({}, { autoLakes: e.target.checked })} />
            {t("Auto-lakes in depressions")}
          </label>
          <div style={{ fontSize: 10, color: "var(--text-faint)" }}>
            {t("River width = width factor · √(m³/s). Meander lets channels wander off pure steepest-descent so parallel streams can merge. Ambient runoff rains rivers out of EVERY km² of terrain even with no sources placed (0 = only authored water). Compile Land re-solves at the resolution of your last solve.")}
          </div>
        </div>
      )}
    </div>
  );
}

// Bake Lighting — the (round-2) GI/probe bake, the lighting analogue of Solve Water. Static
// lights + GI sources feed a path-traced probe grid (SH-L2) and per-tile terrain AO/sky-vis
// tiles (contract reserved in core/schema.js map.json.lighting). Shown whenever the active
// chunk is Lighting. The solver is B.generateLightingBake; Preview only lights up once a
// bake exists.
// Quality dial. The bake runs in a worker, so these cost WALL time, not jank — and the row
// reports what the last one actually took, so the choice is made on evidence, not on the
// blurb. Times below are measured on a 4096 m world with one bright area light; they scale
// with how much of the map your lights actually reach.
const LIGHT_QUALITY = [
  ["draft", tn("Draft"), tn("Seconds. Coarse terrain (8 m), few rays — for placing and aiming lights.")],
  ["medium", tn("Medium"), tn("~40s. 4 m terrain, balanced rays. The default.")],
  ["high", tn("High"), tn("~2–3 min. 2 m terrain, 2× rays — cleaner bounce, softer penumbrae.")],
  ["ultra", tn("Ultra"), tn("~5 min. Full ray budget: 3 bounces, 96 hemisphere rays, 128 shadow samples.")],
];

function LightingBakeRow() {
  const { t } = useTranslation();
  const B = window.ALandEditor;
  const [busy, setBusy] = useState(false);
  const [prog, setProg] = useState(0);
  const [, bump] = useState(0);
  const ready = !!(B && B.generateLightingBake);           // round-2 solver present?
  const baked = (B && B.getLightingBake()) || null;
  const counts = (B && B.lightingBakeCounts) ? B.lightingBakeCounts() : null;   // {statics, gi, probes}
  const quality = (B && B.ui && B.ui.lightingBakeQuality) || "medium";
  const setQuality = (q) => {
    if (!B) return;
    // Through the bridge, which also persists it to the .aland — Compile Land reads this.
    B.setLightingBakeQuality(q);
    bump((x) => x + 1);
  };
  const bake = () => {
    if (!B || !B.generateLightingBake || busy) return;
    setBusy(true); setProg(0);
    B.generateLightingBake({ quality }, (f) => setProg(f || 0))
      .then(() => { setBusy(false); bump((x) => x + 1); })
      .catch((e) => { setBusy(false); console.error("[a-faraway-land editor] lighting bake:", e); });
  };
  const togglePreview = () => {
    if (!B || !B.setLightingBakePreview) return;
    B.setLightingBakePreview(!(B.ui && B.ui.lightingBakePreview));
    bump((x) => x + 1);
  };
  let info;
  if (baked && baked.stats) {
    const s = baked.stats;
    const took = s.ms ? t(" in {sec}s", { sec: (s.ms / 1000).toFixed(1) }) : "";
    const qLabel = s.quality ? t((LIGHT_QUALITY.find((q) => q[0] === s.quality) || [])[1] || s.quality) : "";
    info = t("💡 {probes} probes · {statics} static lights · {gi} GI sources baked", { probes: s.probes, statics: s.statics, gi: s.gi }) +
           (s.quality ? ` · ${qLabel}${took}` : took);
  } else if (counts) {
    info = t("{statics} + {gi} ready to bake into {probes} probes.", { statics: tp("{count} static light", "{count} static lights", counts.statics), gi: tp("{count} GI source", "{count} GI sources", counts.gi), probes: counts.probes });
  } else {
    info = t("Bakes static lights + GI sources into a probe grid and terrain AO/sky-vis tiles. Dynamic lights stay real-time.");
  }
  return (
    <div style={{ margin: "6px 8px", display: "flex", flexDirection: "column", gap: 4 }}>
      <div style={{ fontSize: 11, color: "var(--text-faint)", lineHeight: 1.4 }}>{info}</div>
      <div style={{ display: "flex", gap: 6, alignItems: "center" }}>
        <span style={{ fontSize: 11, color: "var(--text-faint)" }}>{t("Quality")}</span>
        <InfoTip>{LIGHT_QUALITY.map(([id, label, hint]) => <div key={id}><b>{t(label)}</b> — {t(hint)}</div>)}</InfoTip>
      </div>
      <div className="seg" style={{ opacity: (busy || !ready) ? 0.5 : 1, pointerEvents: (busy || !ready) ? "none" : "auto" }}>
        {LIGHT_QUALITY.map(([id, label, hint]) => (
          <div key={id} title={t(hint)} className={`opt ${quality === id ? "active" : ""}`} onClick={() => setQuality(id)}>{t(label)}</div>
        ))}
      </div>
      <div style={{ display: "flex", gap: 6, alignItems: "center" }}>
        <button className="btn" style={{ fontSize: 12, flex: 1 }} onClick={bake} disabled={busy || !ready}
                title={ready ? t("Fill every probe in the scene and bake AO/sky-visibility tiles") : t("Round-2 feature — the probe/AO bake isn't built yet")}>
          {busy ? t("Baking… {pct}%", { pct: Math.round(prog * 100) }) : (baked ? t("Re-bake Lighting") : t("Bake Lighting"))}
        </button>
        <label style={{ fontSize: 11, display: "flex", alignItems: "center", gap: 4, cursor: ready ? "pointer" : "not-allowed", opacity: ready ? 1 : 0.5 }}
               title={t("Show the baked indirect lighting in the viewport")}>
          <input type="checkbox" disabled={!ready} checked={!!(B && B.ui && B.ui.lightingBakePreview)} onChange={togglePreview} />
          {t("Preview")}
        </label>
      </div>
    </div>
  );
}

// Paths chunk: do the roads sit on their ground? A compiled build draws each road from its solve
// and the ground from the filed carves; carves filed under older rules stay filed until the road
// is edited, and the build's roads then sink and crumple while the editor (which drapes the
// ribbon over live ground) looks fine. So this checks what the BUILD will show
// (B.roadFitAudit, lod-0 ground vs solve.y + offset) whenever the Paths chunk is opened, and
// offers the same Re-carve → verify → Save & compile button as the Compile dialog.
function RoadFitRow({ onAction }) {
  const { t } = useTranslation();
  const B = window.ALandEditor;
  const [rows, setRows] = useState(null);
  const [checking, setChecking] = useState(false);
  const check = () => {
    if (!B || !B.roadFitAudit) return;
    setChecking(true);
    B.roadFitAudit({ quiet: true })
      .then((r) => { setRows(r || []); setChecking(false); })
      .catch((e) => { setChecking(false); console.error("[a-faraway-land editor] road fit check:", e); });
  };
  useEffect(check, []);
  // …and once more when the project has finished loading. A check made while it loads can read
  // the ground before the boot fold has replayed the sculpt strokes, and its verdict ("misses
  // its ground by 1.44 m") then stood until someone pressed Check.
  useEffect(() => {
    if (!B || !B.subscribeBoot) return undefined;
    let done = false;
    return B.subscribeBoot((st) => {
      const rc = st && st.steps && st.steps.find((x) => x.key === "recompute");
      if (!done && rc && rc.status === "done") { done = true; check(); }
    });
  }, []);
  if (!B || !B.roadFitAudit) return null;
  const cm = (m) => (Math.abs(m) < 1 ? Math.round(m * 100) + " cm" : m.toFixed(2) + " m");
  const stale = rows ? rows.filter((r) => r.stale) : [];
  let info;
  if (checking && !rows) info = t("Checking the roads against their ground…");
  else if (!rows || !rows.length) info = t("No roads to check.");
  else if (rows.some((r) => r.provisional))
    info = t("The terrain is still loading, so the roads can't be checked yet — press Check in a moment.");
  else if (!stale.length) {
    const worst = rows.reduce((w, r) => Math.max(w, Math.abs(r.worstM)), 0);
    info = tp("✓ {count} road sits on its ground (worst {worst}).", "✓ {count} roads sit on their ground (worst {worst}).", rows.length, { worst: cm(worst) });
  } else {
    const list = stale.map((r) => t("{route} by up to {amount}", { route: r.route, amount: cm(r.worstM) })).join("; ");
    info = tp("⚠ {stale} of {total} road misses its ground — it will sink or crumple in a compiled build: {list}.", "⚠ {stale} of {total} roads miss their ground — they will sink or crumple in a compiled build: {list}.", stale.length, { stale: stale.length, total: rows.length, list });
  }
  return (
    <div style={{ margin: "6px 8px", display: "flex", flexDirection: "column", gap: 4 }}>
      <div style={{ display: "flex", gap: 6, alignItems: "flex-start" }}>
        <div style={{ flex: 1, fontSize: 11, lineHeight: 1.4,
                      color: stale.length ? "var(--warn, #d9a441)" : "var(--text-faint)" }}>{info}</div>
        <button className="btn" style={{ fontSize: 11 }} onClick={check} disabled={checking}
                title={t("Re-check every road against the ground a compiled build will ship")}>
          {checking ? "…" : t("Check")}
        </button>
      </div>
      {RoadFixButton && (
        <RoadFixButton compact compileLabel={t("Save & compile")}
                             onDone={(r) => setRows(r.rows)}
                             onCompile={() => onAction && onAction("openCompile")} />
      )}
    </div>
  );
}

// Bake Navmesh — the avatar-world traction field (slope × material movement × water ×
// painted walk/block/sink × routes × solid objects → NavmeshBake). Shown for the Navmesh
// chunk: bake + stale chip, overlay toggles (traction heatmap / slide arrows), and the
// DEBUG CAPSULE — a massy body driven only through the public contract (WASD, Shift run,
// T sit; sitting on a slope sleds). Recovery in the demo is the emergent slide itself —
// no safe-spot/respawn buttons; those stay queries in the API for avatars to choose.
// The body is editable: presets, or type a mass/height and the rest of the shape derives.
function NavmeshBakeRow() {
  const { t } = useTranslation();
  const B = window.ALandEditor;
  const [busy, setBusy] = useState(false);
  const [prog, setProg] = useState(0);
  const [, bump] = useState(0);
  const rerender = () => bump((x) => x + 1);
  const baked = (B && B.getNavmeshBake()) || null;
  const stale = !!(B && B.navmeshBakeStale && B.navmeshBakeStale());
  const nd = B && B.navDebug;
  const bake = () => {
    if (!B || !B.generateNavmeshBake || busy) return;
    setBusy(true); setProg(0);
    B.generateNavmeshBake({}, (f) => setProg(f || 0))
      .then(() => { setBusy(false); rerender(); })
      .catch((e) => { setBusy(false); console.error("[a-faraway-land editor] navmesh bake:", e); });
  };
  const toggle = (which, cur) => { if (B && B.setNavOverlay) B.setNavOverlay(which, !cur); rerender(); };
  let info;
  if (baked && baked.result && baked.result.stats) {
    const s = baked.result.stats;
    info = [
      t("🥾 {pct}% walkable", { pct: Math.round(s.walkableFrac * 100) }) + (s.noGripFrac > 0.005 ? " " + t("({pct}% no-grip)", { pct: Math.round(s.noGripFrac * 100) }) : ""),
      t("{pct}% swim", { pct: Math.round(s.swimFrac * 100) }),
      t("{pct}% blocked", { pct: Math.round(s.blockedFrac * 100) }),
      tp("{count} spawn", "{count} spawns", baked.result.spawns.length),
    ].join(" · ") + (stale ? " · " + t("⚠ stale (world changed)") : "");
  } else {
    info = t("Bakes where a body can walk, wade, swim, slide and sink — the terrain side of the avatar contract. Steep isn't blocked; it slides.");
  }
  return (
    <div style={{ margin: "6px 8px", display: "flex", flexDirection: "column", gap: 4 }}>
      <div style={{ fontSize: 11, color: stale ? "var(--warn, #d9a441)" : "var(--text-faint)", lineHeight: 1.4 }}>{info}</div>
      <div style={{ display: "flex", gap: 6, alignItems: "center" }}>
        <button className="btn" style={{ fontSize: 12, flex: 1 }} onClick={bake} disabled={busy}
                title={t("Derive the traction field from the live terrain, materials, water, paint and routes")}>
          {busy ? t("Baking… {pct}%", { pct: Math.round(prog * 100) }) : (baked ? t("Re-bake Navmesh") : t("Bake Navmesh"))}
        </button>
      </div>
      <div style={{ display: "flex", flexWrap: "wrap", gap: 4 }}>
        <button type="button" className={`btn sm ${!!(B && B.ui && B.ui.navHeatmap) ? "on" : ""}`} style={{ flex: "1 1 auto", justifyContent: "center" }}
                title={t("Drape the traction field over the terrain (green walk → red slide, blue water, black blocked, violet bog)")} disabled={!baked} onClick={() => toggle("heatmap", B.ui.navHeatmap)}>{t("Heatmap")}</button>
        <button type="button" className={`btn sm ${!!(B && B.ui && B.ui.navArrows) ? "on" : ""}`} style={{ flex: "1 1 auto", justifyContent: "center" }}
                title={t("Arrows where a body slides, pointing downhill, longer = faster")} disabled={!baked} onClick={() => toggle("arrows", B.ui.navArrows)}>{t("Slide arrows")}</button>
        <button type="button" className={`btn sm ${!!(B && B.ui && B.ui.navSurfaces) ? "on" : ""}`} style={{ flex: "1 1 auto", justifyContent: "center" }}
                title={t("Walkable object surfaces (roofs, decks) + their edges: green lip = climbable drop, red = a real fall")} disabled={!baked} onClick={() => toggle("surfaces", B.ui.navSurfaces)}>{t("Surfaces")}</button>
      </div>
      <div style={{ borderTop: "1px solid var(--border)", paddingTop: 6, display: "flex", flexDirection: "column", gap: 4 }}>
        <div style={{ display: "flex", gap: 6, alignItems: "center" }}>
          <span style={{ fontSize: 11, color: "var(--text-faint)" }}>{t("Body")}</span>
          <select className="dd sm" style={{ flex: 1 }}
                  value={nd ? nd.profileName : "reference"}
                  onChange={(e) => { if (nd) nd.setProfile(e.target.value); rerender(); }}>
            {nd && Object.keys(nd.profiles).map((k) => (
              <option key={k} value={k}>{t(nd.profiles[k].label)}</option>
            ))}
          </select>
        </div>
        <Slider label="Mass" unit=" kg" min={5} max={400} step={1}
                value={nd ? Math.round(nd.profiles[nd.profileName].massKg) : 75}
                onChange={(v) => { if (nd) { nd.setBody(v, nd.profiles[nd.profileName].heightM); rerender(); } }} />
        <Slider label="Height" unit=" m" min={0.6} max={2.6} step={0.05}
                value={nd ? +nd.profiles[nd.profileName].heightM.toFixed(2) : 1.75}
                onChange={(v) => { if (nd) { nd.setBody(nd.profiles[nd.profileName].massKg, v); rerender(); } }} />
        <button className="btn" style={{ fontSize: 12 }}
                onClick={() => { if (nd) { nd.running ? nd.stop() : nd.start(); rerender(); } }}
                title={t("Drop a test body at the spawn and drive it: WASD move (camera-relative), Shift run, T sit (sit on a hill to sled)")}>
          {nd && nd.running ? t("Stop capsule") : t("Start capsule")}
        </button>
        {nd && nd.running && nd.state && (
          <div style={{ display: "flex", gap: 8, alignItems: "center", fontSize: 10, color: "var(--text-faint)" }}>
            <span>{t(nd.state.mode)} · {t("WASD · Shift run · T sit")}</span>
            <button type="button" className={`btn sm ${nd.followCam ? "on" : ""}`} style={{ marginLeft: "auto" }}
                    title={t("Trail the body over-the-shoulder; picking any tool drops back to free camera")}
                    onClick={() => { nd.followCam = !nd.followCam; rerender(); }}>{t("Follow cam")}</button>
          </div>
        )}
      </div>
    </div>
  );
}

// Sun shadows — the horizon map. Deliberately a SEPARATE bake from the lighting one
// above: it has no lights in it. It measures the skyline the terrain casts against
// itself, so one bake shadows every sun position that will ever exist and the time of
// day is then free. That also means it never needs re-baking when lights change — only
// when the LAND does.
//
// A BUILD DOES NOT DOWNLOAD THIS FIELD. It used to ship as a 55.6 MB atlas PNG; the
// client recomputes the identical thing from height tiles in ~1.5 s instead
// (runtime/terrain/HorizonRuntime.js). Which is why this row has a source toggle: the
// atlas a build computes is a different array of numbers from the one baked here, and
// the Softness slider should be tuned against the one that ships.
// The fictional sun: drag it from one horizon to the other. NOT an ephemeris (the insolation
// bake has one of those, because "how much sun does this hillside get in a year" is a question
// about a real place) — this is a lighting knob, so it's a clean great-circle arc and the
// colour is derived from airmass extinction (core/sun-cycle.js). Moving it re-aims the scene's
// directional light, which is the same vector terrain.frag reads for the horizon shadow — so
// the shadows swing with it live, at zero cost and with no re-bake. That is the payoff of the
// horizon map, and this slider is the thing that makes it visible.
// Defined OUT here, not inside SunRow: a component declared inside a render is a brand-new
// component type every render, so React unmounts and rebuilds the <input> — which drops the
// mouse capture halfway through a drag. The sun slider is dragged, so this matters.
function SunSlider({ label, min, max, step, value, fmt, title, onChange }) {
  return (
    <div title={title}>
      <Slider label={label} min={min} max={max} step={step} value={value} fmt={fmt} onChange={onChange} />
    </div>
  );
}

function SunRow() {
  const { t } = useTranslation();
  const B = window.ALandEditor;
  const [, bump] = useState(0);
  const sun = (B && B.getSun) ? B.getSun() : null;
  const st = (B && B.sunState) || null;
  if (!sun) return null;

  const SC = window.ALand && window.ALand.core && window.ALand.core.SunCycle;
  const set = (k, v) => { B.setSun({ [k]: v }); bump((x) => x + 1); };

  return (
    <div style={{ margin: "6px 8px", display: "flex", flexDirection: "column", gap: 4 }}>
      <div style={{ display: "flex", gap: 6, alignItems: "center" }}>
        <div style={{ width: 18, height: 18, borderRadius: "50%", flex: "0 0 auto",
                      background: st ? st.hex : "#fff", border: "1px solid var(--border)" }}
             title={t("The sun's colour at this altitude — reddened by the air it's shining through")} />
        <div style={{ fontSize: 11, color: "var(--text-faint)", lineHeight: 1.4 }}>
          {st ? t("{clock} · {alt}° up · {az}° · {air} airmasses", { clock: st.clock, alt: (st.altitude * 57.2958).toFixed(0), az: (((st.azimuth * 57.2958) % 360 + 360) % 360).toFixed(0), air: st.airmass.toFixed(1) })
              : t("The scene's sun.")}
        </div>
      </div>
      <SunSlider label="Time" min={0} max={1} step={0.002} value={sun.time} onChange={(v) => set("time", v)}
                 fmt={(v) => (SC ? SC.clock(v) : v.toFixed(2))}
                 title={t("Sunrise → culmination → sunset. Shadows follow live; one horizon bake covers every hour of it.")} />
      <SunSlider label="Arc" min={2} max={90} step={1} value={sun.arc} onChange={(v) => set("arc", v)}
                 fmt={(v) => `${v}°`}
                 title={t("How high the sun climbs at midday — the season, in one number.")} />
      <SunSlider label="Compass" min={0} max={359} step={1} value={sun.heading} onChange={(v) => set("heading", v)}
                 fmt={(v) => `${v}°`}
                 title={t("The compass bearing it culminates at. 180° = due south (northern hemisphere).")} />
      <SunSlider label="Bright" min={0} max={8} step={0.1} value={sun.intensity} onChange={(v) => set("intensity", v)}
                 fmt={(v) => v.toFixed(1)}
                 title={t("Intensity of a ZENITH sun. The curve dims from there as the sun drops — this doesn't move midday.")} />
      <SunSlider label="Haze" min={1} max={8} step={0.1} value={sun.turbidity} onChange={(v) => set("turbidity", v)}
                 fmt={(v) => v.toFixed(1)}
                 title={t("Turbidity: 1 = mountain air, 2 = ordinary, 6+ = dust. Steepens the sunset; doesn't touch noon.")} />
    </div>
  );
}

function SunShadowRow() {
  const { t } = useTranslation();
  const B = window.ALandEditor;
  const [busy, setBusy] = useState(false);
  const [prog, setProg] = useState(0);
  const [, bump] = useState(0);
  const ready = !!(B && B.generateHorizonShadow);
  const baked = (B && B.getHorizonShadow()) || null;
  const shipped = (B && B.horizonShipped && B.horizonShipped()) || null;
  // Not B.ui.horizonSource directly: on a cold open there is no editor bake yet, and the row
  // has to describe the rebuild the viewport IS showing rather than a preference for one
  // that does not exist.
  const source = (B && B.horizonSourceActive) ? B.horizonSourceActive() : "bake";
  const hp = B && B.getHorizonParams();
  const soft = (hp && hp.soft != null) ? hp.soft : 0.03;
  // Asked for on every render because it depends on the SUN, which the slider above moves
  // continuously and which is the whole point of the number. Cheap to ask: the bridge
  // memoises the expensive half (a mean over 26 million floats) on atlas identity and
  // re-samples coverage only when the sun has actually moved a tenth of a degree.
  const diff = (B && B.horizonSourcesDiffer && B.horizonSourcesDiffer()) || null;

  const bake = () => {
    if (!B || !B.generateHorizonShadow || busy) return;
    setBusy(true); setProg(0);
    B.generateHorizonShadow({}, (f) => setProg(f || 0))
      .then(() => { setBusy(false); bump((x) => x + 1); })
      .catch((e) => { setBusy(false); console.error("[a-faraway-land editor] sun shadow:", e); });
  };
  // Re-run the client-side rebuild — the same one a compiled build performs at load. The
  // director already ran it once when the map loaded; this is for after a save or a
  // parameter change.
  const rebuild = () => {
    if (!B || !B.rebuildHorizonLikeRuntime || busy) return;
    setBusy(true); setProg(0);
    B.rebuildHorizonLikeRuntime()
      .then(() => { setBusy(false); bump((x) => x + 1); })
      .catch((e) => { setBusy(false); console.error("[a-faraway-land editor] sun shadow rebuild:", e); });
  };
  const pickSource = (which) => {
    if (!B || !B.setHorizonSource) return;
    B.setHorizonSource(which);
    bump((x) => x + 1);
  };

  // The %shadowed readout is a function of the SUN, and the sun slider lives in a sibling
  // row — B.setSun deliberately pokes three directly rather than going through onChange,
  // because re-initing components at drag rate would rebuild every material in the scene.
  // So watch for it instead, at a rate a human reads at. Bumps only when the altitude has
  // actually moved a tenth of a degree, so a still slider costs one comparison per tick.
  useEffect(() => {
    let last = null;
    const t = setInterval(() => {
      const st = window.ALandEditor && window.ALandEditor.sunState;
      const key = st ? Math.round(st.altitude * 573) + ":" + Math.round(st.azimuth * 573) : null;
      if (key !== last) { last = key; bump((x) => x + 1); }
    }, 400);
    return () => clearInterval(t);
  }, []);
  const togglePreview = () => {
    if (!B || !B.setHorizonShadowPreview) return;
    B.setHorizonShadowPreview(!(B.ui && B.ui.horizonPreview));
    bump((x) => x + 1);
  };
  const setSoft = (v) => {
    if (!B || !B.setHorizonShadowSoft) return;
    B.setHorizonShadowSoft(v);
    bump((x) => x + 1);
  };

  const shown = source === "shipped" ? shipped : baked;
  const info = shown
    ? t("☀️ {w}×{h} × {k} azimuths · {what} — every time of day, no re-bake", {
        w: shown.w, h: shown.h, k: shown.K,
        what: source === "shipped"
          ? t("rebuilt from height lod {lod} in {sec}s", { lod: shown.sourceLod, sec: (shown.ms / 1000).toFixed(1) })
          : t("baked in {sec}s", { sec: (shown.ms / 1000).toFixed(1) })
      })
    : t("Bakes the terrain's skyline so hills shadow each other in the sun. One bake covers every time of day; only re-bake when the land changes.");

  return (
    <div style={{ margin: "6px 8px", display: "flex", flexDirection: "column", gap: 4 }}>
      <div style={{ fontSize: 11, color: "var(--text-faint)", lineHeight: 1.4 }}>{info}</div>
      <div style={{ display: "flex", gap: 6, alignItems: "center" }}>
        <button className="btn" style={{ fontSize: 12, flex: 1 }} onClick={bake} disabled={busy || !ready}
                title={t("Ray-march the terrain's horizon in every compass direction")}>
          {busy ? t("Working… {pct}%", { pct: Math.round(prog * 100) }) : (baked ? t("Re-bake Sun Shadows") : t("Bake Sun Shadows"))}
        </button>
        <label style={{ fontSize: 11, display: "flex", alignItems: "center", gap: 4, cursor: shown ? "pointer" : "not-allowed", opacity: shown ? 1 : 0.5 }}
               title={t("Show the terrain's sun shadows in the viewport")}>
          <input type="checkbox" disabled={!shown} checked={!!(B && B.ui && B.ui.horizonPreview)} onChange={togglePreview} />
          {t("Preview")}
        </label>
      </div>

      {/* WHICH ATLAS THE VIEWPORT IS SHOWING. A build does not download this field any more —
          it recomputes it from height tiles at load — so "what ships" is a different array of
          numbers from the editor's own bake, and the Softness slider below should be tuned
          against the one that ships. They are the same shape, so switching is a straight swap:
          no re-bake, no reload. ⚠ The rebuild reads tiles from DISK, so after unsaved terrain
          edits the two SHOULD disagree; the note below says when that is happening. */}
      {(baked || shipped) && (
        <div style={{ display: "flex", gap: 4, alignItems: "center" }}>
          <span style={{ fontSize: 11, color: "var(--text-faint)" }}>{t("Showing")}</span>
          <button className="btn" disabled={!baked}
                  style={{ fontSize: 11, flex: 1, opacity: source === "bake" ? 1 : 0.55 }}
                  onClick={() => pickSource("bake")}
                  title={t("This session's bake, swept from full-resolution LOD-0 tiles including unsaved edits.")}>
            {t("Editor bake")}
          </button>
          <button className="btn" disabled={!shipped}
                  style={{ fontSize: 11, flex: 1, opacity: source === "shipped" ? 1 : 0.55 }}
                  onClick={() => pickSource("shipped")}
                  title={t("What a compiled build computes for itself at load, from the height tiles on disk.")}>
            {t("As shipped")}
          </button>
          <button className="btn" style={{ fontSize: 11 }} onClick={rebuild} disabled={busy}
                  title={t("Re-run the client-side rebuild (after a save, or after changing resolution).")}>
            ↻
          </button>
        </div>
      )}

      {/* THE A/B READOUT. %shadowed is the number that settles arguments: this kind of terrain
          shadows nothing above ~25° of sun altitude, so a comparison made at midday reads
          0.00% on both sides no matter what is wrong with either. */}
      {diff && (
        <div style={{ fontSize: 11, color: "var(--text-faint)", lineHeight: 1.4 }}>
          {diff.meanAngleDeg != null && <span>{t("Δ skyline {deg}° mean", { deg: diff.meanAngleDeg })}</span>}
          {diff.sunAltitudeDeg != null && (
            <span> · {t("at {alt}° sun: bake {bake}% shadowed, shipped {shipped}%", { alt: diff.sunAltitudeDeg, bake: diff.bakePct, shipped: diff.shippedPct })}</span>
          )}
          {diff.staleTiles && (
            <span style={{ color: "var(--warn, #d90)" }}> · {t("the land has moved since this bake — save, then ↻ to compare like for like")}</span>
          )}
        </div>
      )}

      {shown && (
        <div title={t("Penumbra width. Live — softness is a shader constant, not baked data, so this needs no re-bake.")}>
          <Slider label="Softness" unit="°" min={0} max={6.9} step={0.25}
                  value={+(soft * 57.2958).toFixed(2)} onChange={(v) => setSoft(v / 57.2958)} />
        </div>
      )}

      {/* The other half of the sun shadow: the OBJECTS, cast into live EVSM cascades. Nothing
          to bake — they re-render only when the sun, the camera or the objects move — so this
          is only here to A/B them against the terrain's horizon shadow. */}
      <label style={{ fontSize: 11, display: "flex", alignItems: "center", gap: 4, cursor: "pointer" }}
             title={t("Objects (trees, buildings) cast sun shadows onto the terrain and each other. Live, cascaded, no bake.")}>
        <input type="checkbox"
               checked={!!(B && B.sunObjectShadowsOn && B.sunObjectShadowsOn())}
               onChange={(e) => { if (B && B.setSunObjectShadows) B.setSunObjectShadows(e.target.checked); bump((x) => x + 1); }} />
        {t("Object shadows (cascaded)")}
      </label>
    </div>
  );
}

// The controls of a live terrain step inside a mask (masks.jsx MaskGenEditor): height, slope,
// the direction a slope faces (aspect), concave/convex shape (curvature), sun, wind, shore.
// `spec` is a LayerMask spec; onChange gets a patch (a type change → that type's defaults).
function MaskEditor({ spec, onChange }) {
  const { t } = useTranslation();
  const m = (spec && spec.type) ? spec : { type: "none", min: 0, max: 1, feather: 0, invert: false };
  const active = m.type && m.type !== "none";
  const isAspect = m.type === "aspect";
  const isExposure = m.type === "insolation" || m.type === "wind";
  const cfg = MASK_UI[m.type];
  // Once an insolation field is baked, its band reads in real MINUTES of sun per day
  // (0..refMinutes, the window's expected daylight) instead of an abstract %. The stored
  // mask value stays normalized 0..1 — only the slider scale/labels change.
  const insF = (m.type === "insolation" && window.ALandEditor) ? window.ALandEditor.getInsolationField() : null;
  const refMin = (insF && insF.refMinutes) ? Math.round(insF.refMinutes) : 0;
  // The height mask reads in absolute METRES rather than % of the range — a percent is
  // near-impossible to aim on real terrain. The stored mask value stays normalized 0..1
  // against the IMMUTABLE height encoding (metres = enc[0] + stored·encSpan); only the
  // slider scale/labels change, exactly like the insolation minutes readout above and
  // nothing in LayerMask/the compositors. Slider BOUNDS come from the authoring range
  // (what you can actually build & see); the value CONVERSION uses the encoding span (the
  // stored↔metres denominator) — the same split BrushEngine uses for brush amplitude.
  const hMap = (m.type === "height" && window.ALand && window.ALand.core
                && window.ALandEditor && window.ALandEditor.director)
    ? window.ALandEditor.director.mapJson : null;
  const heightCfg = hMap ? (() => {
    const enc = window.ALand.core.heightEncoding(hMap);
    const auth = window.ALand.core.authoringRange(hMap);
    const encSpan = (enc[1] - enc[0]) || 1;
    const lo = Math.floor(auth[0]), hi = Math.ceil(auth[1]);
    const span = Math.max(1, hi - lo);
    const step = span > 400 ? 5 : (span > 40 ? 1 : 0.5);
    const round = v => step >= 1 ? Math.round(v) : Math.round(v / step) * step;
    return {
      unit: " m", lo, hi, step,
      toUI: s => round(enc[0] + s * encSpan),  // stored 0..1 → metres
      fromUI: v => (+v - enc[0]) / encSpan,    // metres → stored 0..1
      flo: 0, fhi: Math.max(step, Math.round(span * 0.3)),
      ftoUI: s => round(s * encSpan),          // feather is a WIDTH → span only, no offset
      ffromUI: v => +v / encSpan,
      lab: [tn("Min height"), tn("Max height")],
    };
  })() : null;
  const bandCfg = (m.type === "insolation" && refMin > 0)
    ? { unit: " min", lo: 0, hi: refMin, step: 1,
        toUI: v => Math.round(v * refMin), fromUI: v => +v / refMin,
        flo: 0, fhi: Math.max(1, Math.round(refMin * 0.4)),
        ftoUI: v => Math.round(v * refMin), ffromUI: v => +v / refMin,
        lab: [tn("Min sun/day"), tn("Max sun/day")] }
    : (heightCfg || cfg);
  // High-edge fade width (defaults to the low feather → symmetric). The insolation mask
  // exposes this as an independent edge via the four-point (min start/end, max start/end) band.
  const fHi = (m.featherHi != null ? m.featherHi : (m.feather || 0));

  return (
    <div className={`mask-editor ${active ? "on" : ""}`}>
      <div className="mask-head">
        <span className="mask-label" title={t("What this step reads from the ground below")}>{t("Reads")}</span>
        <select className="mask-type" value={m.type || "none"} onChange={(e) => onChange({ type: e.target.value })}>
          <option value="height">{t("Height")}</option>
          <option value="slope">{t("Slope")}</option>
          <option value="aspect">{t("Aspect")}</option>
          <option value="curvature">{t("Curvature")}</option>
          <option value="insolation">{t("Insolation (sun)")}</option>
          <option value="wind">{t("Wind exposure")}</option>
          <option value="shoreline">{t("Shoreline")}</option>
          <option value="water">{t("Below water")}</option>
        </select>
        {active && (
          <label className="mask-inv" title={t("Invert — apply OUTSIDE the range instead")}>
            <input type="checkbox" checked={!!m.invert} onChange={(e) => onChange({ invert: e.target.checked })} />
            <span>{t("Invert")}</span>
          </label>
        )}
      </div>

      {isAspect && (
        <>
          <Slider label="Direction" value={Math.round(m.min)} min={0} max={359}
                  unit={`° ${compass(m.min)}`}
                  onChange={(v) => onChange({ min: v })} />
          <Slider label="Spread" value={Math.round(m.max)} min={5} max={180} unit="°"
                  onChange={(v) => onChange({ max: v })} />
          <Slider label="Feather" value={Math.round(m.feather)} min={0} max={45} unit="°"
                  onChange={(v) => onChange({ feather: v })} />
        </>
      )}

      {/* Wind still aims by a single source direction; insolation's sun comes from the bake
          (place + date + range), so it gets the bake row below instead of az/alt sliders. */}
      {m.type === "wind" && (
        <Slider label="Wind from"
                value={Math.round(m.azimuth == null ? 270 : m.azimuth)}
                min={0} max={359}
                unit={`° ${compass(m.azimuth == null ? 270 : m.azimuth)}`}
                onChange={(v) => onChange({ azimuth: v })} />
      )}
      {m.type === "insolation" && <InsolationBakeRow />}

      {/* Insolation: a FOUR-point band so fade-in and fade-out are sculpted independently —
          weight rises 0→1 over [min start, min end], holds, falls 1→0 over [max start, max end].
          Stored as min / feather (=minEnd−min) / featherHi (=max−maxStart) / max; each handle
          moves its own edge and preserves the others. Reads in minutes once a field is baked. */}
      {active && m.type === "insolation" && bandCfg && (
        <>
          <Slider label="Min start" value={bandCfg.toUI(m.min)} min={bandCfg.lo} max={bandCfg.hi} unit={bandCfg.unit}
                  onChange={(v) => { const ns = Math.min(bandCfg.fromUI(v), m.min + (m.feather || 0));
                                     onChange({ min: ns, feather: Math.max(0, (m.min + (m.feather || 0)) - ns) }); }} />
          <Slider label="Min end (full)" value={bandCfg.toUI(m.min + (m.feather || 0))} min={bandCfg.lo} max={bandCfg.hi} unit={bandCfg.unit}
                  onChange={(v) => { const ne = Math.max(m.min, Math.min(bandCfg.fromUI(v), m.max - fHi));
                                     onChange({ feather: ne - m.min }); }} />
          <Slider label="Max start (full)" value={bandCfg.toUI(m.max - fHi)} min={bandCfg.lo} max={bandCfg.hi} unit={bandCfg.unit}
                  onChange={(v) => { const ms = Math.min(m.max, Math.max(bandCfg.fromUI(v), m.min + (m.feather || 0)));
                                     onChange({ featherHi: Math.max(0, m.max - ms) }); }} />
          <Slider label="Max end" value={bandCfg.toUI(m.max)} min={bandCfg.lo} max={bandCfg.hi} unit={bandCfg.unit}
                  onChange={(v) => { const me = Math.max(bandCfg.fromUI(v), m.max - fHi);
                                     onChange({ max: me, featherHi: Math.max(0, me - (m.max - fHi)) }); }} />
        </>
      )}

      {active && !isAspect && m.type !== "insolation" && bandCfg && (
        <>
          {/* shoreline's min/max are INDEPENDENT reaches (inland / offshore around the
              waterline), not an ordered band — skip the min≤max clamp for it. */}
          <Slider label={bandCfg.lab ? bandCfg.lab[0] : "Min"} value={bandCfg.toUI(m.min)} min={bandCfg.lo} max={bandCfg.hi} unit={bandCfg.unit}
                  onChange={(v) => onChange({ min: m.type === "shoreline" ? bandCfg.fromUI(v) : Math.min(bandCfg.fromUI(v), m.max) })} />
          <Slider label={bandCfg.lab ? bandCfg.lab[1] : "Max"} value={bandCfg.toUI(m.max)} min={bandCfg.lo} max={bandCfg.hi} unit={bandCfg.unit}
                  onChange={(v) => onChange({ max: m.type === "shoreline" ? bandCfg.fromUI(v) : Math.max(bandCfg.fromUI(v), m.min) })} />
          <Slider label="Feather" value={bandCfg.ftoUI(m.feather)} min={bandCfg.flo} max={bandCfg.fhi} unit={bandCfg.unit}
                  onChange={(v) => onChange({ feather: bandCfg.ffromUI(v) })} />
        </>
      )}
    </div>
  );
}

// One row (content layer or group header). The icon doubles as the drag handle.
// pickerOnly (World workspace): a row you can pick but not delete, drag or re-material.
function StackNode({ node, depth, active, isGroup, chunk, onSelect, onToggleVis, onToggleCollapse,
                     onRename, onDelete, onDragStart, onDrop, onOpenMaterial, pickerOnly }) {
  const { t } = useTranslation();
  const pad = 6 + depth * 14;
  const rootIcon = (isGroup && node.root) ? I[CHUNK_ICON[chunk]] || I.Folder : null;

  // An Ambience layer opens its playlist library on double-click — anywhere on the row, not
  // just the thumbnail, because "what does this region play?" is the first question you have
  // about a bed and it should not need aim. Dispatched as an event rather than prop-drilled,
  // matching the other aland:open-* entry points.
  return (
    <div className={`stack-node ${isGroup ? "is-group" : "is-layer"} ${active ? "active" : ""} ${node.root ? "is-root" : ""}`}
         style={{ paddingLeft: pad }}
         onClick={() => onSelect(node.id)}
         onDoubleClick={node.kind === "bed" ? (e) => {
           e.stopPropagation();
           onSelect(node.id);
           window.dispatchEvent(new CustomEvent("aland:open-ambience", { detail: { layerId: node.id } }));
         } : undefined}
         onDragOver={(e) => { e.preventDefault(); }}
         onDrop={(e) => { e.preventDefault(); onDrop(node.id); }}>
      {isGroup ? (<>
        <span className="chev" onClick={(e) => { e.stopPropagation(); onToggleCollapse(node.id); }}
              style={{ transform: node.collapsed ? "rotate(-90deg)" : "rotate(0)" }}><I.Chev /></span>
        {!node.root && (
          <button className={`vis ${node.visible ? "" : "off"}`} title={node.visible ? t("Hide folder") : t("Show folder")}
                  onClick={(e) => { e.stopPropagation(); onToggleVis(node.id); }}>
            {node.visible ? <I.Eye /> : <I.EyeOff />}
          </button>
        )}
      </>) : (
        <button className={`vis ${node.visible ? "" : "off"}`}
                onClick={(e) => { e.stopPropagation(); onToggleVis(node.id); }}>
          {node.visible ? <I.Eye /> : <I.EyeOff />}
        </button>
      )}

      <span className="handle" draggable={!pickerOnly} title={pickerOnly ? undefined : (node.kind === "texture" ? t("Drag to reorder · double-click to pick material") : t("Drag to reorder"))}
            onDragStart={(e) => { e.stopPropagation(); onDragStart(node.id); }}
            onClick={(e) => e.stopPropagation()}
            onDoubleClick={node.kind === "texture" ? (e) => { e.stopPropagation(); onOpenMaterial && onOpenMaterial(node.id); } : undefined}>
        {isGroup ? (rootIcon ? React.createElement(rootIcon) : <I.Folder />) : <LayerThumb layer={node} />}
      </span>

      <div className="meta">
        <div className="name">
          <EditableName isLayer value={node.name} suffix={node.isBase ? "  ⊥" : ""}
                        active={active} locked={!!node.root}
                        onCommit={(n) => onRename(node.id, n)} />
        </div>
        {!isGroup && <div className="kind">{layerSubtitle(node)}</div>}
      </div>

      {!node.root && !pickerOnly && (
        <button className="row-del" title={isGroup ? t("Delete group") : t("Delete layer")}
                onClick={(e) => { e.stopPropagation(); onDelete(node.id); }}><I.Trash /></button>
      )}
    </div>
  );
}

// Asset Browser — the project's imported 3D objects (browse + import). Lives under the
// rightpanel's Assets tab. Selecting/importing here feeds the same ObjectLibrary the
// object tools read. Placement/scatter rendering is a later pass.
function AssetBrowser() {
  const { t } = useTranslation();
  const B = window.ALandEditor;
  const [, force] = React.useReducer((x) => x + 1, 0);
  useEffect(() => {
    if (!B || !B.objects || !B.objects.subscribe) return;
    return B.objects.subscribe(force);
  }, []);
  const fileRef = useRef(null);
  const assets = (B && B.objects && B.objects.getAssets) ? B.objects.getAssets() : [];
  const onFiles = (e) => {
    const files = e.target.files;
    if (B && B.objects && files && files.length) B.objects.importFiles(files);
    e.target.value = "";
  };
  return (
    <div style={{ flex: 1, minHeight: 0, overflowY: "auto", padding: 10 }}>
      <div style={{ display: "flex", alignItems: "center", marginBottom: 8 }}>
        <span style={{ fontSize: 10.5, color: "var(--text-faint)", textTransform: "uppercase", letterSpacing: ".08em" }}>{t("Objects")}</span>
        <span style={{ marginLeft: 6, fontFamily: "var(--font-mono)", fontSize: 10, color: "var(--text-faint)" }}>{assets.length}</span>
        <div style={{ flex: 1 }} />
        <button className="btn sm" onClick={() => fileRef.current && fileRef.current.click()}><I.Import /> {t("Import")}</button>
        <input ref={fileRef} type="file" accept=".glb,.gltf,model/gltf-binary,model/gltf+json" multiple
               style={{ display: "none" }} onChange={onFiles} />
      </div>
      {assets.length === 0 ? (
        <div style={{ padding: 16, color: "var(--text-faint)", fontSize: 12, lineHeight: 1.5 }}>
          {t("No objects imported yet. Import a .glb or .gltf to browse it here and use it with the Object tools.")}
        </div>
      ) : (
        <div style={{ display: "grid", gridTemplateColumns: "repeat(2, 1fr)", gap: 8 }}>
          {assets.map(a => (
            <div key={a.id} title={a.name}
                 style={{ position: "relative", borderRadius: 6, overflow: "hidden",
                          border: "1px solid var(--border)", background: "#0e1014" }}>
              <div style={{ aspectRatio: "1 / 1", display: "flex", alignItems: "center", justifyContent: "center" }}>
                {a.thumbnail
                  ? <img src={a.thumbnail} alt={a.name} style={{ width: "100%", height: "100%", objectFit: "contain", display: "block" }} />
                  : <span style={{ color: "var(--text-faint)", fontSize: 11 }}>{a._failed ? t("failed") : t("loading…")}</span>}
              </div>
              <div style={{ padding: "4px 6px", fontSize: 10.5, color: "var(--text)", whiteSpace: "nowrap",
                            overflow: "hidden", textOverflow: "ellipsis", borderTop: "1px solid var(--border)" }}>
                {a.name}
                {a.size && <span style={{ color: "var(--text-faint)" }}>{` · ${a.size.y.toFixed(1)}m`}</span>}
              </div>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

// ---- Noise layer inspector -------------------------------------------------------
// A live procedural terrain layer (bridge.addNoiseLayer) keeps its generator spec in
// ONE kind:'noise' op; this panel edits that spec through B.setNoiseParams's gesture
// phases: first slider movement files ONE superseding op ('begin'), the drag mutates
// it live at preview resolution ('drag'), release regenerates at native res
// ('commit'). Type switch / seed reroll are one-shot commits. "Flatten to bake"
// freezes the field into an ordinary bake-grid op — this panel then disappears
// (getNoiseSpec returns null once flattened) and the layer behaves like an erosion
// bake. Blend / opacity / mask keep gating it via the normal layer controls.
// Slider rows per archetype: value = param × mul, quantized to `step` (default 1). `log`
// for size-like rows (fine control at the small end).
const NOISE_TYPE_LABELS = [
  ["dunes", tn("Sand dunes")], ["hills", tn("Rolling hills")], ["mountains", tn("Mountains")],
  ["mesas", tn("Mesas")], ["canyons", tn("Canyons")], ["karst", tn("Karst")],
  ["badlands", tn("Badlands")], ["glacial", tn("Glacial valleys")], ["volcanic", tn("Volcanic field")],
  ["terraces", tn("Terraces")], ["strato", tn("Stratovolcano")]
];
const NOISE_UI = {
  dunes: [
    { key: "scale", label: tn("Wavelength"), min: 10, max: 600, unit: "m", log: true },
    { key: "amplitude", label: tn("Dune height"), min: 0, max: 60, unit: "m" },
    { key: "orientation", label: tn("Direction"), min: 0, max: 360, unit: "°" },
    { key: "asymmetry", label: tn("Asymmetry"), min: 0, max: 100, unit: "%", mul: 100 },
    { key: "warp", label: tn("Waviness"), min: 0, max: 200, unit: "%", mul: 100 },
  ],
  hills: [
    { key: "scale", label: tn("Feature size"), min: 20, max: 2000, unit: "m", log: true },
    { key: "amplitude", label: tn("Relief"), min: 0, max: 150, unit: "m" },
    { key: "octaves", label: tn("Detail octaves"), min: 1, max: 8 },
    { key: "persistence", label: tn("Roughness"), min: 10, max: 90, unit: "%", mul: 100 },
  ],
  mountains: [
    { key: "scale", label: tn("Range size"), min: 100, max: 4000, unit: "m", log: true },
    { key: "amplitude", label: tn("Relief"), min: 0, max: 500, unit: "m" },
    { key: "sharpness", label: tn("Ridge sharpness"), min: 5, max: 60, mul: 10 },
    { key: "warp", label: tn("Contortion"), min: 0, max: 200, unit: "%", mul: 100 },
  ],
  mesas: [
    { key: "scale", label: tn("Mesa size"), min: 50, max: 2000, unit: "m", log: true },
    { key: "amplitude", label: tn("Cliff height"), min: 0, max: 300, unit: "m" },
    { key: "plateau", label: tn("Plateau area"), min: 2, max: 95, unit: "%", mul: 100 },
    { key: "edge", label: tn("Cliff width"), min: 1, max: 100, unit: "%", mul: 100 },
    { key: "roughness", label: tn("Top roughness"), min: 0, max: 100, unit: "%", mul: 100 },
  ],
  canyons: [
    { key: "scale", label: tn("Network size"), min: 100, max: 3000, unit: "m", log: true },
    { key: "amplitude", label: tn("Depth"), min: 0, max: 300, unit: "m" },
    { key: "width", label: tn("Channel width"), min: 2, max: 60, unit: "%", mul: 100 },   // share of the map
    { key: "steps", label: tn("Wall strata"), min: 1, max: 16 },
  ],
  karst: [
    { key: "scale", label: tn("Tower spacing"), min: 40, max: 800, unit: "m", log: true },
    { key: "amplitude", label: tn("Tower height"), min: 0, max: 300, unit: "m" },
    { key: "density", label: tn("Tower density"), min: 2, max: 100, unit: "%", mul: 100 },
    { key: "sinkDepth", label: tn("Sinkhole depth"), min: 0, max: 200, unit: "%", mul: 100 },
  ],
  badlands: [
    { key: "scale", label: tn("Feature size"), min: 30, max: 1000, unit: "m", log: true },
    { key: "amplitude", label: tn("Relief"), min: 0, max: 200, unit: "m" },
    { key: "step", label: tn("Strata height"), min: 1, max: 50, unit: "m" },
    { key: "fluting", label: tn("Fluting"), min: 0, max: 200, unit: "%", mul: 100 },
  ],
  glacial: [
    { key: "scale", label: tn("Valley size"), min: 200, max: 6000, unit: "m", log: true },
    { key: "amplitude", label: tn("Valley depth"), min: 0, max: 400, unit: "m" },
    { key: "width", label: tn("Valley width"), min: 2, max: 95, unit: "%", mul: 100 },
    { key: "floor", label: tn("Floor flatness"), min: 2, max: 95, unit: "%", mul: 100 },
    { key: "relief", label: tn("Macro relief"), min: 0, max: 200, unit: "%", mul: 100 },
    { key: "basins", label: tn("Floor basins"), min: 0, max: 100, unit: "%", mul: 100 },
  ],
  volcanic: [
    { key: "scale", label: tn("Cone spacing"), min: 100, max: 3000, unit: "m", log: true },
    { key: "amplitude", label: tn("Cone height"), min: 0, max: 600, unit: "m" },
    { key: "density", label: tn("Cone density"), min: 2, max: 100, unit: "%", mul: 100 },
    { key: "coneRadius", label: tn("Cone radius"), min: 5, max: 105, unit: "%", mul: 100 },
    { key: "calderaRadius", label: tn("Caldera radius"), min: 1, max: 90, unit: "%", mul: 100 },   // % of the cone
    { key: "calderaDepth", label: tn("Caldera depth"), min: 0, max: 200, unit: "%", mul: 100 },
  ],
  terraces: [
    { key: "scale", label: tn("Feature size"), min: 50, max: 2000, unit: "m", log: true },
    { key: "amplitude", label: tn("Relief"), min: 0, max: 300, unit: "m" },
    { key: "step", label: tn("Step height"), min: 1, max: 50, unit: "m" },
    { key: "edge", label: tn("Riser softness"), min: 1, max: 100, unit: "%", mul: 100 },
  ],
  // One layer = ONE mountain, placed by the centre sliders (fractions of the world).
  strato: [
    { key: "scale", label: tn("Base radius"), min: 200, max: 4000, unit: "m", log: true },
    { key: "amplitude", label: tn("Peak height"), min: 0, max: 800, unit: "m" },
    { key: "centerX", label: tn("Center X"), min: 0, max: 100, unit: "%", mul: 100, step: 0.1 },
    { key: "centerZ", label: tn("Center Z"), min: 0, max: 100, unit: "%", mul: 100, step: 0.1 },
    { key: "crater", label: tn("Crater radius"), min: 1, max: 60, unit: "%", mul: 100 },
    { key: "craterDepth", label: tn("Crater depth"), min: 0, max: 100, unit: "%", mul: 100 },
    { key: "gullies", label: tn("Ravines"), min: 0, max: 200, unit: "%", mul: 100 },
    { key: "satellites", label: tn("Cinder cones"), min: 0, max: 100, unit: "%", mul: 100 },
  ],
};

function NoiseEditor({ layerId }) {
  const { t } = useTranslation();
  const B = window.ALandEditor;
  const spec = (B && B.getNoiseSpec) ? B.getNoiseSpec(layerId) : null;
  const drag = useRef(false);
  if (!spec) return null;
  const set = (patch, phase) => B.setNoiseParams && B.setNoiseParams(layerId, patch, phase);
  const rows = NOISE_UI[spec.type] || [];
  const commitSeed = (e) => {
    const n = parseInt(e.target.value, 10);
    if (Number.isFinite(n) && n !== spec.seed) set({ seed: n }, "commit");
    else e.target.value = spec.seed;
  };
  return (
    <div className="mask-editor on">
      <div className="mask-head">
        <span className="mask-label" title={t("Live procedural terrain — every change regenerates the whole field")}>{t("Noise")}</span>
        <select className="mask-type" value={spec.type}
                onChange={(e) => set({ type: e.target.value }, "commit")}>
          {NOISE_TYPE_LABELS.map(([v, l]) => <option key={v} value={v}>{t(l)}</option>)}
        </select>
        <button className="btn" style={{ fontSize: 10.5 }} title={t("Reroll for a different layout")}
                onClick={() => set({ seed: (Math.random() * 0x7fffffff) | 0 }, "commit")}>{t("Reroll")}</button>
      </div>
      <div className="mask-head">
        <span className="mask-label" title={t("Same seed + same settings = the same land, on any world")}>{t("Seed")}</span>
        <input key={spec.seed} className="mask-seed" defaultValue={spec.seed} spellCheck={false}
               onBlur={commitSeed}
               onKeyDown={(e) => { if (e.key === "Enter") e.target.blur(); if (e.key === "Escape") { e.target.value = spec.seed; e.target.blur(); } }} />
      </div>
      {rows.map(r => {
        const mul = r.mul || 1, st = r.step || 1;
        const cur = Math.round((spec.params[r.key] != null ? spec.params[r.key] : 0) * mul / st) * st;
        return (
          <Slider key={`${spec.type}.${r.key}`} label={r.label} value={cur}
                  min={r.min} max={r.max} unit={r.unit || ""} step={st} log={!!r.log}
                  onChange={(v) => {
                    if (!drag.current) { set(null, "begin"); drag.current = true; }
                    set({ params: { [r.key]: v / mul } }, "drag");
                  }}
                  onCommit={(v) => {
                    drag.current = false;
                    set({ params: { [r.key]: v / mul } }, "commit");
                  }} />
        );
      })}
      <div className="mask-head" style={{ marginTop: 6, paddingBottom: 6 }}>
        <button className="btn" style={{ flex: 1, fontSize: 11 }}
                title={t("Freeze the current field into a stored grid (like an erosion bake). The sliders go away; undo brings them back.")}
                onClick={() => B.flattenNoiseLayer && B.flattenNoiseLayer(layerId)}>
          {t("Flatten to bake")}
        </button>
      </div>
    </div>
  );
}

// The bed inspector. Reads the ACTIVE LAYER, because one bed is one layer now — there is no
// bed marker to select. A layer-properties section for bed layers.
//
// This used to BE the playlist editor: a stack of <select> dropdowns, a Mix/Sequence toggle,
// a raw hue slider and an "↑ move up" button. All of that has moved into the Playlist Library
// (ambience.jsx), because a playlist is a reusable asset now — a layer references one rather
// than owning a loose pile of clips, and a 184px rail is the wrong place to reorder a dozen
// tracks or audition a crossfade.
//
// What is left is a property of the LAYER, not the brush: which playlist this painted region
// plays, and a way to get at it. So it lives in the right panel's layer properties.
function BedInspector() {
  const { t } = useTranslation();
  const B = window.ALandEditor;
  const snap = useStore();
  const A = B && B.layers;
  const active = (A && A.getActiveLayer && A.getActiveLayer()) || null;
  if (!active || active.kind !== "bed") return null;
  const p = (active.bed && active.bed.params) || {};
  const entry = (B.ambience && B.ambience.forLayer) ? B.ambience.forLayer(active) : null;
  // A stream entry has a url where a playlist has tracks. Tested inline rather than through
  // ambience.jsx's helper: this file loads BEFORE that one, and a two-line predicate is not
  // worth a backwards load-order dependency.
  const isStream = !!(entry && entry.url !== undefined);
  const color = (window.ALand && ALand.runtime && ALand.runtime.layers.bedColor)
    ? ALand.runtime.layers.bedColor(p, entry) : "#7d8a99";
  const open = () => window.dispatchEvent(new CustomEvent("aland:open-ambience", { detail: { layerId: active.id } }));

  return (
    <div style={{ padding: "4px 8px 8px" }}>
      {entry ? (
        <div onDoubleClick={open} title={t("Double-click to edit")}
             style={{ display: "flex", alignItems: "center", gap: 8, marginTop: 4, padding: "6px 8px",
                      borderRadius: 3, background: "var(--bg-panel-2)", border: "1px solid var(--border)",
                      cursor: "pointer" }}>
          <span style={{ width: 10, height: 10, borderRadius: 2, flex: "0 0 auto", background: color }} />
          <div style={{ flex: 1, minWidth: 0 }}>
            <div style={{ fontSize: 11, color: "var(--text)", whiteSpace: "nowrap",
                          overflow: "hidden", textOverflow: "ellipsis" }}>{entry.name}</div>
            <div style={{ fontSize: 9.5, color: "var(--text-faint)", fontFamily: "var(--font-mono)" }}>
              {isStream
                ? t("live stream")
                : `${tp("{count} track", "{count} tracks", entry.tracks.length)} · ${entry.mode === "through" ? t("through") : t("together")}${entry.acoustics ? " · " + t("acoustic") : ""}`}
            </div>
          </div>
        </div>
      ) : (
        <div style={{ fontSize: 10, color: "var(--text-faint)", padding: "6px 0", lineHeight: 1.4 }}>
          {t("Nothing yet — this region is painted but silent.")}
        </div>
      )}

      <button type="button" className="btn sm" style={{ marginTop: 6, width: "100%", justifyContent: "center" }}
              onClick={open}>
        {entry ? t("Edit playlist…") : t("Choose a playlist…")}
      </button>
      {/* The clips themselves (folders, import, loudness/range per clip) live in the Sound
          Library, which used to be reachable only from the Sound tool. */}
      <button type="button" className="btn sm" style={{ marginTop: 4, width: "100%", justifyContent: "center" }}
              onClick={() => window.dispatchEvent(new CustomEvent("aland:open-sounds"))}>
        {t("Sound Library…")}
      </button>

      {/* No "Edge softness" here any more. It was a LAYER setting that re-feathered every
          stroke on the layer at once, so a hard cave mouth and a soft forest fringe could not
          coexist. Softness is the brush's Hardness now, per stroke; the layer-level control
          that actually makes sense is Opacity, which is already in the Layers panel.
          Colour, playback mode, acoustics and the situations gate have all moved onto the
          PLAYLIST, so that two layers painting the same bed cannot describe it differently. */}
      <div className="opt-note" style={{ fontSize: 10, opacity: .6, lineHeight: 1.4, marginTop: 8 }}>
        {t("Paint where this can be heard. Strength paints partial coverage — quieter there. Opacity, in the Layers panel, sets the whole bed's level.")}
      </div>
    </div>
  );
}


// Listen-here audition (Sound + Ambience chunks; a layer-properties section) — the REAL echo-engine runtime with the listener bound
// to the editor camera (B.audition, editor/src/audition.js). The button click is the user
// gesture that unlocks the AudioContext. Shows live voice count + whether baked acoustics
// drive the reverb, a bake button with progress, and an amber "stale" chip when the world
// has drifted from what the last probe bake saw (emitter edits hot-reload — never stale).
// The world situation emitter Conditions are auditioned against. At runtime the GAME owns
// this (echo-soundscape.setContext); the editor has no game, so the author picks it here.
// "Any" leaves a category unconstrained, which is exactly how echo reads a missing value —
// so the default preview hears everything, and narrowing is an explicit act.
const PREVIEW_CATS = [
  { key: "timeOfDay", label: tn("Time"),    opts: [["dawn", tn("Dawn")], ["day", tn("Day")], ["dusk", tn("Dusk")], ["night", tn("Night")]] },
  { key: "waterZone", label: tn("Water"),   opts: [["above", tn("Above")], ["below", tn("Below")]] },
];

function PreviewContext({ A, onChange }) {
  const { t } = useTranslation();
  const ctx = A.previewCtx || {};
  // One pill at a time per category; clicking the lit one again goes back to "any".
  const set = (k, v) => { A.setPreviewContext({ [k]: (ctx[k] === v ? null : v) || null }); if (onChange) onChange(); };
  return (
    <div style={{ marginTop: 10 }}>
      <div className="opt-note" style={{ opacity: .7, textTransform: "uppercase", letterSpacing: ".08em", fontSize: 10,
                                          display: "flex", alignItems: "center", gap: 6 }}>
        {t("Preview as")}
        <InfoTip>{t("Hear emitters as if it were this time or water zone. Click a lit pill again to go back to Any, which leaves that category unconstrained.")}</InfoTip>
      </div>
      {PREVIEW_CATS.map((c) => (
        <Seg key={c.key} label={c.label} value={ctx[c.key] || ""}
             options={c.opts.map(([v, lbl]) => ({ value: v, label: lbl }))}
             onChange={(v) => set(c.key, v)} />
      ))}
    </div>
  );
}

// Bake quality. The two dials cost completely different things and the UI says so, because
// the intuition "turn everything up" is wrong here: rays are paid in BAKE SECONDS and the
// artifact is byte-identical however many you cast, while probe density is paid in SHIPPED
// MEGABYTES, cubically, in a file the player downloads.
const QUALITY_ORDER = [
  ["draft", tn("Draft"), tn("Fast, coarse — for checking a bake lands at all")],
  ["normal", tn("Normal"), tn("The default balance")],
  ["high", tn("High"), tn("4× the rays; finer probes")],
  ["ultra", tn("Ultra"), tn("16× the rays and 6 bounces — slow, but the artifact stays sane")],
];

function fmtBytes(b) {
  if (b == null) return "—";
  return b >= 1e6 ? (b / 1e6).toFixed(1) + " MB" : (b / 1e3).toFixed(0) + " kB";
}
function fmtDur(ms) {
  if (ms == null) return null;
  if (ms < 1000) return Math.round(ms) + " ms";
  if (ms < 90000) return (ms / 1000).toFixed(1) + " s";
  return (ms / 60000).toFixed(1) + " min";
}

function BakeQuality({ onChange }) {
  const { t } = useTranslation();
  const B = window.ALandEditor;
  const q = B.acousticQuality || "normal";
  const plan = B.planAcousticBake ? B.planAcousticBake(q) : null;
  // Persisted to the .aland by the bridge, so Compile Land bakes at this quality after a reload.
  const set = (k) => { B.setAcousticQuality(k); if (onChange) onChange(); };
  return (
    <div style={{ marginTop: 10 }}>
      <div className="opt-note" style={{ opacity: .7, textTransform: "uppercase", letterSpacing: ".08em", fontSize: 10,
                                          display: "flex", alignItems: "center", gap: 6 }}>
        {t("Bake quality")}
        <InfoTip>
          {t("Rays cost bake seconds only; probe density costs shipped megabytes.")}
          {plan && <>
            <br />{t("{rays} rays · {bounces} bounces", { rays: plan.rayCount, bounces: plan.maxBounces })}
            <br />{t("{nx}×{ny}×{nz} probes · {size} shipped", { nx: plan.nx, ny: plan.ny, nz: plan.nz, size: fmtBytes(plan.bytes) })}
            <br />{t("{x} m apart, {y} m vertically", { x: plan.spacingX.toFixed(1), y: plan.spacingY.toFixed(1) })}
            {plan.estimateMs != null && <><br />{t("≈ {time} on this machine", { time: fmtDur(plan.estimateMs) })}</>}
          </>}
        </InfoTip>
      </div>
      <div className="seg" style={{ marginTop: 4 }}>
        {QUALITY_ORDER.map(([k, label, tip]) => (
          <div key={k} title={t(tip)} className={`opt ${q === k ? "active" : ""}`} onClick={() => set(k)}>{t(label)}</div>
        ))}
      </div>
    </div>
  );
}

// One line per painted bed, saying whether it is audible and — when it is not — why.
// A silent region looks identical whether nothing is assigned to it, its playlist is empty,
// its clips have gone missing or you are simply standing outside it. Guessing between those
// is the whole of the "ambience doesn't work" experience, so name the cause instead.
function BedAudibility({ A }) {
  const { t } = useTranslation();
  const beds = (A && A.describeBeds) ? A.describeBeds() : [];
  if (!beds.length) return null;
  return (
    <div style={{ marginTop: 8, paddingTop: 8, borderTop: "1px solid var(--border-soft)" }}>
      <div style={{ fontSize: 9.5, color: "var(--text-faint)", textTransform: "uppercase",
                    letterSpacing: ".06em", marginBottom: 4 }}>
        {t("Ambience")} · {tp("{count} bed", "{count} beds", beds.length)}
      </div>
      {beds.map(b => {
        const why = b.why ? t(b.why) : (b.coverage != null ? t("audible · {pct}%", { pct: Math.round(b.coverage * 100) }) : t("audible"));
        // A reason ("no playlist assigned") can be long, so it sits under the name; a short
        // "audible · 40%" stays on the name's line.
        return (
          <div key={b.id} style={{ display: "flex", flexWrap: "wrap", alignItems: "baseline", columnGap: 6, fontSize: 10, lineHeight: 1.6 }}>
            <span style={{ width: 6, height: 6, borderRadius: 3, flex: "0 0 auto",
                           background: b.live ? "var(--good, #7fae8c)" : (b.why === "loading…" ? "var(--warn, #c9a86a)" : "var(--text-faint)") }} />
            <span title={b.name} style={{ flex: "1 1 0", minWidth: 0, color: "var(--text-dim)",
                           whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>{b.name}</span>
            {b.why
              ? <span title={why} style={{ flex: "1 1 100%", paddingLeft: 12, color: "var(--text-faint)",
                             fontFamily: "var(--font-mono)", overflowWrap: "anywhere" }}>{why}</span>
              : <span title={why} style={{ flex: "0 0 auto", textAlign: "right", color: "var(--text-dim)",
                             fontFamily: "var(--font-mono)", whiteSpace: "nowrap" }}>{why}</span>}
          </div>
        );
      })}
    </div>
  );
}

function ListenBody() {
  const { t } = useTranslation();
  const B = window.ALandEditor;
  const [, force] = React.useReducer((x) => x + 1, 0);
  const [bakeProg, setBakeProg] = useState(0);   // 0 = idle, else 0..1
  React.useEffect(() => { const id = setInterval(force, 500); return () => clearInterval(id); }, []);
  const A = B && B.audition;
  if (!A) return null;
  const d = A.describe();
  const ab = B.getAcousticBake();
  const hasBake = !!(ab && ab.result);
  const stale = !!(B.acousticBakeStale && B.acousticBakeStale());
  const toggle = () => { (A.active ? Promise.resolve(A.stop()) : A.start()).then(force); };
  const bake = () => {
    if (bakeProg) return;
    setBakeProg(0.01);
    B.generateAcousticBake(null, (frac) => setBakeProg(Math.max(0.01, Math.min(1, frac))))
      .then(() => setBakeProg(0), () => setBakeProg(0));
  };
  // A failed bake used to look identical to a bake never attempted. Show the reason.
  const bakeErr = B.getAcousticBakeError();
  const status = A.state === "error" ? (A.error || t("audio unavailable"))
    : A.active ? t("{count} playing · {mode}", { count: d.voices, mode: d.baked ? t("baked acoustics") : t("distance only") })
    : hasBake ? t("ready · bake loaded")
    : bakeErr ? t("bake failed — {reason}", { reason: bakeErr })
    : t("no acoustic bake — distance preview only");
  return (
    <div style={{ padding: "4px 8px 8px" }}>
      <button type="button" className={`btn sm ${A.active ? "on" : ""}`}
              title={t("Hear the world from the editor camera — echo-engine's real spatializer (HRTF + baked reverb/occlusion)")}
              style={{ width: "100%", justifyContent: "center" }}
              onClick={toggle}>
        {A.active ? t("■ Stop listening") : t("▶ Listen")}
      </button>
      <div style={{ marginTop: 6, fontSize: 10, color: (A.state === "error" || bakeErr) ? "#e07a6a" : "var(--text-faint)", fontFamily: "var(--font-mono)" }}>
        {status}
      </div>
      {A.active && (
        <Slider label="Volume" value={Math.round((A.volume ?? 1) * 100)} min={0} max={200} unit="%"
                onChange={(x) => { A.setVolume(x / 100); }} />
      )}
      <BedAudibility A={A} />
      <PreviewContext A={A} onChange={force} />
      <BakeQuality onChange={force} />
      <button type="button" className="btn sm" disabled={!!bakeProg}
              title={t("Voxelize the world + cast the acoustic probe rays (runs in a worker; feeds reverb/occlusion here and in soundscape.json)")}
              style={{ marginTop: 8, width: "100%", justifyContent: "center", opacity: bakeProg ? 0.7 : 1 }}
              onClick={bake}>
        {bakeProg ? t("Baking… {pct}%", { pct: Math.round(bakeProg * 100) }) : (hasBake ? (stale ? t("Re-bake acoustics (stale)") : t("Re-bake acoustics")) : t("Bake acoustics"))}
      </button>
    </div>
  );
}

// The section-head chip for ListenBody: the world has drifted from what the last probe bake saw.
function ListenStaleChip() {
  const { t } = useTranslation();
  const B = window.ALandEditor;
  const [, force] = React.useReducer((x) => x + 1, 0);
  React.useEffect(() => { const id = setInterval(force, 500); return () => clearInterval(id); }, []);
  if (!(B && B.acousticBakeStale && B.acousticBakeStale())) return null;
  return <span className="prop-chip warn" title={t("Terrain/objects/materials changed since the last acoustic bake")}>{t("bake stale")}</span>;
}

// Raise / Lower popover (from the ⋯ menu): shifts the active terrain layer by N metres, but only
// where that layer has drawn something (B.beginLayerOffset reads that once). "Cutoff"
// (the bridge's toleranceM) says how little movement counts as nothing; Feather ramps the shift in from the drawing's edge. Live while dragging; one
// op per session. Click away keeps it, Escape / Cancel takes it back.
function LayerOffsetPopover({ anchor, onClose }) {
  const { t } = useTranslation();
  const B = window.ALandEditor;
  const TOL0 = 0.01, FEATHER0 = 0;
  const [info] = useState(() => {
    const a = B && B.layers && B.layers.getActiveLayer ? B.layers.getActiveLayer() : null;
    if (!a || !B.beginLayerOffset) return { error: tn("select a terrain layer") };
    return B.beginLayerOffset(a.id, { toleranceM: TOL0, featherM: FEATHER0 });
  });
  const [m, setM] = useState(0);
  const [tol, setTol] = useState(TOL0);
  const [feather, setFeather] = useState(FEATHER0);
  const [areaM2, setArea] = useState(info.areaM2 || 0);
  const done = useRef(false);
  // Drag frames coalesce to one per animation frame: each rebuilds a grid the size of the layer.
  // One pending slot for all three sliders — the latest call wins, which is the latest drag.
  const raf = useRef({ id: 0, fn: null });
  const flushRaf = () => { if (raf.current.id) { cancelAnimationFrame(raf.current.id); raf.current.id = 0; } };
  const later = (fn) => {
    raf.current.fn = fn;
    if (!raf.current.id) raf.current.id = requestAnimationFrame(() => {
      raf.current.id = 0;
      if (!done.current && raf.current.fn) raf.current.fn();
    });
  };
  const shape = (patch, phase) => { const a = B.setLayerOffsetShape(patch, phase); setArea(a); };
  const ctl = {
    offset:  { drag: (v) => { setM(v); later(() => B.setLayerOffset(v, "drag")); },
               commit: (v) => { flushRaf(); setM(v); B.setLayerOffset(v, "commit"); } },
    tol:     { drag: (v) => { setTol(v); later(() => shape({ toleranceM: v }, "drag")); },
               commit: (v) => { flushRaf(); setTol(v); shape({ toleranceM: v }, "commit"); } },
    feather: { drag: (v) => { setFeather(v); later(() => shape({ featherM: v }, "drag")); },
               commit: (v) => { flushRaf(); setFeather(v); shape({ featherM: v }, "commit"); } },
  };
  const finish = (keep) => {
    if (done.current) return;
    done.current = true;
    if (raf.current.id) {   // a drag frame still pending: land it before closing
      flushRaf();
      if (keep && info.ok && raf.current.fn) raf.current.fn();
    }
    if (info.ok) B.endLayerOffset(keep);
    onClose();
  };
  const cbs = useRef(finish); cbs.current = finish;
  const ref = useRef(null);
  useEffect(() => {
    // Outside the ⋯ wrapper, not just the popover: the ⋯ button closes it through its own click.
    const off = (e) => { const a = anchor.current || ref.current; if (a && !a.contains(e.target)) cbs.current(true); };
    const esc = (e) => { if (e.key === "Escape") { e.stopPropagation(); cbs.current(false); } };
    window.addEventListener("mousedown", off);
    window.addEventListener("keydown", esc, true);
    return () => {
      window.removeEventListener("mousedown", off); window.removeEventListener("keydown", esc, true);
      cbs.current(true);   // unmounted some other way (chunk switch): keep what was set
    };
  }, []);
  const lim = info.ok ? Math.max(10, Math.min(500, Math.round(info.spanM / 2))) : 100;
  return (
    <div className="dropdown" ref={ref} style={{ right: 0, left: "auto", minWidth: 230, padding: 8 }}
         onMouseDown={(e) => e.stopPropagation()}>
      <div style={{ display: "flex", alignItems: "center", gap: 6, marginBottom: 6 }}>
        <span style={{ fontSize: 11, fontWeight: 600 }}>{t("Raise / Lower")}</span>
        <span style={{ flex: 1 }} />
        <InfoTip>
          {t("Moves this layer up or down, only where it has something drawn — e.g. sink an imported heightmap that came in too high. Cutoff: places this layer moved the ground by less than this don't count (raise it to trim soft brush edges). Feather: blends the shift in from the edge over this distance. Imports always count whole. Click away to keep, Esc to cancel. One undo step; layer opacity still scales it.")}
        </InfoTip>
      </div>
      {info.ok ? <>
        <Slider label="Offset" value={m} min={-lim} max={lim} step={0.1} unit=" m"
                onChange={ctl.offset.drag} onCommit={ctl.offset.commit} />
        <Slider label="Cutoff" value={tol} min={0.001} max={10} step={0.001} unit=" m" log
                onChange={ctl.tol.drag} onCommit={ctl.tol.commit} />
        <Slider label="Feather" value={feather} min={0} max={200} step={0.5} unit=" m"
                onChange={ctl.feather.drag} onCommit={ctl.feather.commit} />
        {!areaM2 && (
          <div style={{ fontSize: 10, color: "var(--warn, #c98a3a)", margin: "2px 1px 0" }}>
            {t("Nothing on this layer moved more than the cutoff.")}
          </div>
        )}
        <div style={{ height: 8 }} />
        <div style={{ display: "flex", gap: 6, justifyContent: "flex-end" }}>
          <button className="btn" onClick={() => finish(false)}>{t("Cancel")}</button>
          <button className="btn primary" onClick={() => finish(true)}>{t("Done")}</button>
        </div>
      </> : (
        <div style={{ fontSize: 11, color: "var(--text-dim)" }}>
          {info.empty ? t("Nothing is drawn on this layer yet.") : t("Can't raise/lower: {reason}.", { reason: t(info.error) })}
        </div>
      )}
    </div>
  );
}

// Height Curve popover (from the ⋯ menu): remaps the whole visible terrain through a curve pinned
// at sea level (B.beginHeightCurve samples it once). Height scales everything above water;
// Ceiling eases the tallest ground down so the highest point lands there, leaving everything
// under the Knee alone; Depth scales below water. Files ONE "Height curve" layer; live while
// dragging. Click away keeps it, Escape / Cancel takes it back.
function HeightCurvePopover({ anchor, onClose }) {
  const { t } = useTranslation();
  const B = window.ALandEditor;
  const [info, setInfo] = useState(null);
  const [prog, setProg] = useState(0);
  const [p, setP] = useState(null);
  const [peakOut, setPeakOut] = useState(null);
  const done = useRef(false);
  useEffect(() => {
    if (!B || !B.beginHeightCurve) { setInfo({ error: tn("the editor isn't ready") }); return; }
    B.beginHeightCurve((f) => setProg(f)).then((r) => {
      if (done.current) return;
      setInfo(r);
      if (r.ok) {
        const peak = Math.max(1, Math.ceil(r.peakM));
        setP({ scaleAbove: 1, scaleBelow: 1, ceilingM: peak, kneeM: Math.round(peak * 0.4) });
        setPeakOut(r.peakM);
      }
    });
  }, []);
  const raf = useRef({ id: 0, fn: null });
  const flushRaf = () => { if (raf.current.id) { cancelAnimationFrame(raf.current.id); raf.current.id = 0; } };
  const later = (fn) => {
    raf.current.fn = fn;
    if (!raf.current.id) raf.current.id = requestAnimationFrame(() => {
      raf.current.id = 0;
      if (!done.current && raf.current.fn) raf.current.fn();
    });
  };
  const set = (key, phase) => (v) => {
    const next = { ...p, [key]: v };
    setP(next);
    const run = () => { const o = B.setHeightCurve(next, phase); if (o != null) setPeakOut(o); };
    if (phase === "drag") later(run); else { flushRaf(); run(); }
  };
  const finish = (keep) => {
    if (done.current) return;
    done.current = true;
    if (raf.current.id) { flushRaf(); if (keep && raf.current.fn) raf.current.fn(); }
    if (B && B.endHeightCurve) B.endHeightCurve(keep);
    onClose();
  };
  const cbs = useRef(finish); cbs.current = finish;
  const ref = useRef(null);
  useEffect(() => {
    const off = (e) => { const a = anchor.current || ref.current; if (a && !a.contains(e.target)) cbs.current(true); };
    const esc = (e) => { if (e.key === "Escape") { e.stopPropagation(); cbs.current(false); } };
    window.addEventListener("mousedown", off);
    window.addEventListener("keydown", esc, true);
    return () => {
      window.removeEventListener("mousedown", off); window.removeEventListener("keydown", esc, true);
      cbs.current(true);
    };
  }, []);
  const ok = info && info.ok && p;
  const peak = ok ? Math.max(1, Math.ceil(info.peakM)) : 1;
  const ceilOff = ok && p.ceilingM >= info.peakM * p.scaleAbove - 1e-6;
  // The curve, input 0..peak above sea → output, against the diagonal.
  let path = "";
  if (ok && B.heightCurveFn) {
    const f = B.heightCurveFn(p, info.peakM), W = 214, H = 64;
    for (let i = 0; i <= 48; i++) {
      const x = info.peakM * i / 48, y = f(x);
      path += (i ? "L" : "M") + (W * i / 48).toFixed(1) + " " + (H - H * y / Math.max(1, info.peakM)).toFixed(1);
    }
  }
  return (
    <div className="dropdown" ref={ref} style={{ right: 0, left: "auto", minWidth: 230, padding: 8 }}
         onMouseDown={(e) => e.stopPropagation()}>
      <div style={{ display: "flex", alignItems: "center", gap: 6, marginBottom: 6 }}>
        <span style={{ fontSize: 11, fontWeight: 600 }}>{t("Height Curve")}</span>
        <span style={{ flex: 1 }} />
        <InfoTip>
          {t("Tames a world painted too tall, without moving any coastline: sea level stays put. Height: scales everything above water. Ceiling: the highest point is eased down to this, and nothing under the Knee changes. Depth: scales everything below water. Adds a \"Height curve\" layer over what is there now; what you paint afterwards isn't curved. Click away to keep, Esc to cancel.")}
        </InfoTip>
      </div>
      {!info ? (
        <div style={{ fontSize: 11, color: "var(--text-dim)" }}>{t("Reading the terrain… {pct}%", { pct: Math.round(prog * 100) })}</div>
      ) : !ok ? (
        <div style={{ fontSize: 11, color: "var(--text-dim)" }}>{t("Can't curve heights: {reason}.", { reason: t(info.error) })}</div>
      ) : <>
        <svg width="214" height="64" style={{ display: "block", margin: "0 0 6px" }}>
          <line x1="0" y1="64" x2="214" y2="0" stroke="var(--border)" strokeDasharray="3 3" />
          <path d={path} fill="none" stroke="var(--accent)" strokeWidth="1.5" />
        </svg>
        <div style={{ fontSize: 10, color: "var(--text-dim)", margin: "0 1px 6px" }}>
          {t("Highest point {a} m → {b} m above sea", { a: Math.round(info.peakM), b: Math.round(peakOut != null ? peakOut : info.peakM) })}
          {!info.seaSet && <> · {t("no sea level set, pinned at 0 m")}</>}
        </div>
        <Slider label="Height" value={Math.round(p.scaleAbove * 100)} min={0} max={100} unit="%"
                onChange={(v) => set("scaleAbove", "drag")(v / 100)} onCommit={(v) => set("scaleAbove", "commit")(v / 100)} />
        <Slider label="Ceiling" value={p.ceilingM} min={1} max={peak} step={1} unit=" m"
                fmt={(v) => ceilOff ? t("off") : v + " m"}
                onChange={set("ceilingM", "drag")} onCommit={set("ceilingM", "commit")} />
        <Slider label="Knee" value={p.kneeM} min={0} max={peak} step={1} unit=" m"
                onChange={set("kneeM", "drag")} onCommit={set("kneeM", "commit")} />
        {info.deepM > 0.5 && (
          <Slider label="Depth" value={Math.round(p.scaleBelow * 100)} min={0} max={100} unit="%"
                  onChange={(v) => set("scaleBelow", "drag")(v / 100)} onCommit={(v) => set("scaleBelow", "commit")(v / 100)} />
        )}
        <div style={{ height: 8 }} />
        <div style={{ display: "flex", gap: 6, justifyContent: "flex-end" }}>
          <button className="btn" onClick={() => finish(false)}>{t("Cancel")}</button>
          <button className="btn primary" onClick={() => finish(true)}>{t("Done")}</button>
        </div>
      </>}
    </div>
  );
}

// A terrain layer's waterline strengths: how much of what it changes lands above / below sea
// level. Unlike Opacity it never moves a coastline — ground this layer brought to sea level stays
// there. Live, like opacity (a presentation property, not an op).
function WaterlineRow({ layer }) {
  const { t } = useTranslation();
  const B = window.ALandEditor;
  const A = (B && B.layers) || {};
  const sea = B && B.getSeaLevel ? B.getSeaLevel() : null;
  const pct = (v) => Math.round((v != null ? v : 1) * 100);
  return (
    <div className="mask-editor">
      <div className="mask-head">
        <span style={{ fontSize: 9.5, color: "var(--text-faint)" }}>
          {sea != null ? t("Sea level {m} m", { m: +sea.toFixed(2) }) : t("No sea level set: splits at 0 m")}
        </span>
        <span style={{ flex: 1 }} />
        <InfoTip>{t("How much of this layer's change lands above and below sea level. Turn Above water down to make what you painted lower without the coast sinking: unlike Opacity, ground this layer raised to sea level stays there. Below water does the same for what it dug out.")}</InfoTip>
      </div>
      <Slider label="Above water" value={pct(layer.aboveWater)} min={0} max={100} unit="%"
              onChange={(v) => A.setWaterStrength && A.setWaterStrength(layer.id, "above", v / 100)} />
      <Slider label="Below water" value={pct(layer.belowWater)} min={0} max={100} unit="%"
              onChange={(v) => A.setWaterStrength && A.setWaterStrength(layer.id, "below", v / 100)} />
    </div>
  );
}

// The layer panel's "⋯" operations menu. Groups the per-layer terrain ops under one
// dropdown: Smooth/Raise-Lower/Clear MODIFY the active layer (disabled unless a content layer
// is selected); Erosion bake (below the divider) GENERATES a new layer. Terrain chunk only.
// Reuses the menubar's .dropdown/.row/.sep styling. Click-outside closes it. Raise / Lower
// opens its popover in the menu's place, anchored to the same ⋯ button.
function LayerOpsMenu({ isContent, onAction }) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const [offset, setOffset] = useState(false);
  const [curve, setCurve] = useState(false);
  const ref = useRef(null);
  useEffect(() => {
    if (!open) return;
    const off = (e) => { if (ref.current && !ref.current.contains(e.target)) setOpen(false); };
    window.addEventListener("mousedown", off);
    return () => window.removeEventListener("mousedown", off);
  }, [open]);
  const pick = (id) => {
    setOpen(false);
    if (id === "openOffset") setOffset(true);
    else if (id === "openCurve") setCurve(true);
    else onAction && onAction(id);
  };
  const Row = ({ id, label, enabled = true, soon }) => (
    <div className={`row ${enabled ? "" : "disabled"}`}
         onClick={enabled ? () => pick(id) : undefined}>
      <span className="check" />
      <span className="label">{t(label)}{soon && <span style={{ opacity: 0.55, marginLeft: 6 }}>{t("soon")}</span>}</span>
    </div>
  );
  return (
    <div className="layer-ops" ref={ref} style={{ position: "relative" }}>
      <button className={`iconbtn ${open || offset || curve ? "active" : ""}`} title={t("Layer operations…")}
              onClick={() => { if (offset) setOffset(false); else if (curve) setCurve(false); else setOpen(o => !o); }}><I.More /></button>
      {offset && <LayerOffsetPopover anchor={ref} onClose={() => setOffset(false)} />}
      {curve && <HeightCurvePopover anchor={ref} onClose={() => setCurve(false)} />}
      {open && (
        <div className="dropdown" style={{ right: 0, left: "auto", minWidth: 180 }}
             onMouseDown={(e) => e.stopPropagation()}>
          <Row id="openSmooth" label={tn("Smooth…")} enabled={isContent} />
          <Row id="openOffset" label={tn("Raise / Lower…")} enabled={isContent} />
          <Row id="clearLayer" label={tn("Clear")} enabled={isContent} />
          <div className="sep" />
          <Row id="openErosion" label={tn("Erosion bake…")} />
          <Row id="openCurve" label={tn("Height Curve…")} />
          <Row id="addNoise" label={tn("Noise layer")} />
          <Row id="openShore" label={tn("Shore bake…")} />
        </div>
      )}
    </div>
  );
}

// Layer properties live in their OWN pane under the list, not stacked above it. Stacked, a tall
// chunk (Lighting's three rows, an insolation mask, the navmesh capsule) squeezed the list to
// nothing and you could no longer scroll or pick a layer. Now the props pane is a fixed height set
// by a draggable divider (a CAP that shrank to content made dragging up do nothing), the list
// keeps the rest, and every section folds. Cap + folds are a per-viewer convenience → localStorage, never project data.
const RP_PROPS_KEY = "aland.rightProps";
const RP_LIST_MIN = 96;   // px the layer list never gives up
function rpPrefs() {
  try { return JSON.parse(localStorage.getItem(RP_PROPS_KEY) || "{}") || {}; } catch (e) { return {}; }
}
function rpSavePrefs(patch) {
  try { localStorage.setItem(RP_PROPS_KEY, JSON.stringify({ ...rpPrefs(), ...patch })); } catch (e) {}
}

function PropSection({ id, label, aside, folded, onToggle, children }) {
  const { t } = useTranslation();
  return (
    <div className={`prop-section ${folded ? "folded" : ""}`}>
      <div className="head" onClick={() => onToggle(id)}>
        <span>{t(label)}</span>
        <span className="grow" />
        {aside}
        <span className="chev" style={{ transform: folded ? "rotate(-90deg)" : "rotate(0)" }}><I.Chev /></span>
      </div>
      {!folded && <div className="body">{children}</div>}
    </div>
  );
}

function RightPanel({ state, setState, onAction }) {
  const { t } = useTranslation();
  const snap = useStore();
  const M = useMaskLib();               // re-render on mask edits + mask selection
  const dragId = useRef(null);
  const [tab, setTab] = useState("layers"); // "layers" | "assets"
  const panelRef = useRef(null);
  const [propsH, setPropsH] = useState(() => rpPrefs().h || null);   // null = default (45%)
  const [folded, setFolded] = useState(() => rpPrefs().folded || {});
  const toggleFold = (id) => setFolded((f) => {
    const next = { ...f, [id]: !f[id] };
    rpSavePrefs({ folded: next });
    return next;
  });
  // "split" (list over props) | "hidden" (list fills the panel) | "max" (props fill it).
  const [propsMode, setPropsModeRaw] = useState(() => rpPrefs().mode || "split");
  const setPropsMode = (m) => { setPropsModeRaw(m); rpSavePrefs({ mode: m }); };
  // Drag the Properties bar: the pane grows as it moves UP, exactly 1:1 with the cursor. Measured
  // as a DELTA from the pane's real rendered height at mousedown — computing it from the panel's
  // bottom edge drifted whenever flex resolved the pane to a different height than asked for.
  // Clamped so the list keeps RP_LIST_MIN; dragging from hidden/max drops back to a split.
  const onSplitDown = (e) => {
    if (e.button !== 0 || e.target.closest("button")) return;
    e.preventDefault();
    const panel = panelRef.current;
    const list = panel && panel.querySelector(".layer-list");
    const pane = panel && panel.querySelector(".layer-props");
    if (!panel || !list) return;
    const startY = e.clientY;
    const startH = (propsMode === "hidden" || !pane) ? 0 : pane.getBoundingClientRect().height;
    const listH = propsMode === "max" ? 0 : list.getBoundingClientRect().height;
    const maxH = startH + listH - RP_LIST_MIN;
    let h = startH;
    // While dragging, the list must not react: rows under the cursor would hover/select as if
    // poked. `rp-dragging` turns off pointer events on the panes and pins the row-resize cursor.
    panel.classList.add("rp-dragging");
    document.body.style.cursor = "row-resize";
    let moved = false;
    const move = (ev) => {
      ev.preventDefault();
      if (!moved) { moved = true; if (propsMode !== "split") setPropsMode("split"); }
      h = Math.round(Math.max(28, Math.min(maxH, startH + (startY - ev.clientY))));
      setPropsH(h);
    };
    const up = () => {
      window.removeEventListener("mousemove", move); window.removeEventListener("mouseup", up);
      panel.classList.remove("rp-dragging");
      document.body.style.cursor = "";
      if (moved) rpSavePrefs({ h });
    };
    window.addEventListener("mousemove", move); window.addEventListener("mouseup", up);
  };
  const resetSplit = (e) => {
    if (e.target.closest("button")) return;
    setPropsH(null); rpSavePrefs({ h: null }); setPropsMode("split");
  };

  if (!state.showRight) {
    return <div className="collapse-strip" onClick={() => setState(s => ({ ...s, showRight: true }))}
                title={t("Show panel")}><I.Chev dir="left" /></div>;
  }

  const B = window.ALandEditor;
  const A = (B && B.layers) || {};
  const layers = (snap && snap.layers) || [];
  const activeId = snap && snap.activeId;
  const active = layers.find(l => l.id === activeId) || null;

  // id → layer map for ancestor walks (depth, collapse, chunk).
  const byId = {};
  layers.forEach(l => { byId[l.id] = l; });
  const depthOf = (l) => { let d = 0, p = l.parentId, g = 0; while (p && g++ < 64) { d++; p = byId[p] ? byId[p].parentId : null; } return d; };
  const hiddenByCollapse = (l) => { let p = l.parentId, g = 0; while (p && g++ < 64) { const par = byId[p]; if (!par) break; if (par.collapsed) return true; p = par.parentId; } return false; };
  const chunkOf = (l) => { let n = l, g = 0; while (n && g++ < 64) { if (n.chunk) return n.chunk; n = n.parentId ? byId[n.parentId] : null; } return null; };

  // A selected MASK (the Masks chunk) takes over the selection: no layer row is active, the
  // properties pane shows the mask, and the toolbar acts on masks.
  const maskSel = selectedMaskId();
  const maskMode = !!maskSel || masksRootSelected();     // a mask, or the Masks root row
  const activeChunk = maskMode ? "mask" : (active ? chunkOf(active) : null);
  const isContent = !maskMode && !!active && active.kind !== "group";
  const showBlend = !!active && !active.root && activeChunk === "terrain" && isContent;
  // Masks gate where a layer applies, by the surface below — terrain layers, texture layers
  // (rock-on-slopes, snow-up-high), objects layers (scatter only on slopes / in valleys /
  // above the waterline), AND ambience beds (the mask limits where the bed plays; a bed with
  // no paint plays wherever its mask is white). All route through MaskEditor.
  const showMask = showBlend || (!!active && !active.root && isContent && (activeChunk === "texture" || activeChunk === "objects" || activeChunk === "bed"));
  // Picking a layer row always leaves the selected mask (even re-picking the active layer).
  const selectLayer = (id) => { if (maskMode && B.maskEdit) B.maskEdit.exit(); if (A.select) A.select(id); };
  // Folders in the masked chunks carry masks too: terrain/texture folders composite their
  // children and blend the result through the mask; an objects folder gates placement under
  // it, and an Ambience folder gates every bed inside it.
  const isMaskFolder = !maskMode && !!active && !active.root && active.kind === "group"
                       && (activeChunk === "terrain" || activeChunk === "texture" || activeChunk === "objects" || activeChunk === "bed");
  // Opacity only means something where the engine reads it: terrain and texture layers/folders
  // (the fold scales them) and ambience beds (it multiplies the bed's painted coverage). Objects,
  // sound, water, paths, lighting and navmesh never read it, so the slider stays but is disabled
  // there (hiding it made the toolbar, and the list under it, jump as you changed selection).
  // ↑/↓ step the selection through the rows you can see (collapsed folders' children are skipped).
  // The list takes focus when a row is clicked; stopPropagation keeps A-Frame's arrow-key fly
  // controls from also moving the camera.
  const onListKey = (e) => {
    if ((e.key !== "ArrowUp" && e.key !== "ArrowDown") || e.ctrlKey || e.metaKey || e.altKey || e.shiftKey) return;
    const t = e.target.tagName;
    if (t === "INPUT" || t === "TEXTAREA" || t === "SELECT") return;
    e.preventDefault(); e.stopPropagation();
    if (maskMode) return;
    const rows = layers.filter(l => !hiddenByCollapse(l));
    if (!rows.length) return;
    const i = rows.findIndex(l => l.id === activeId);
    const dir = e.key === "ArrowUp" ? -1 : 1;
    const next = i < 0 ? rows[dir < 0 ? rows.length - 1 : 0] : rows[i + dir];
    if (!next) return;
    const list = e.currentTarget;
    selectLayer(next.id);
    requestAnimationFrame(() => {
      const el = list.querySelector(".stack-node.active");
      if (el && el.scrollIntoView) el.scrollIntoView({ block: "nearest" });
    });
  };
  const showOpacity = !maskMode && !!active && !active.root;
  const opacityLive = activeChunk === "terrain" || activeChunk === "texture" || (activeChunk === "bed" && isContent);

  // World workspace: the panel shrinks to a "Paint into" picker — only paintable terrain,
  // texture and ambience layers (plus the groups that hold them), no blend / opacity / add /
  // move, and no minimap (the whole map is already the canvas).
  if (state.workspace === "world") {
    const WP = B && B.worldPainter;
    const worldMask = WP && WP.target ? WP.target() : null;
    const stackFind = (id) => (B && B.layers) ? B.layers.find(id) : null;
    const canPaint = (l) => !!(WP && WP.isPaintable(stackFind(l.id)));
    const holds = {};   // group id → true when a paintable layer sits somewhere under it
    layers.forEach(l => {
      if (!canPaint(l)) return;
      let p = l.parentId, g = 0;
      while (p && g++ < 64) { holds[p] = true; p = byId[p] ? byId[p].parentId : null; }
    });
    return (
      <div className="rightpanel">
        <div className="world-paint-into-hd">{t("Paint into")}</div>
        <div className="layer-list">
          {layers.map(l => {
            if (hiddenByCollapse(l)) return null;
            const isGroup = l.kind === "group";
            if (isGroup ? !holds[l.id] : !canPaint(l)) return null;
            return <StackNode key={l.id} node={l} depth={depthOf(l)} active={!worldMask && l.id === activeId}
                              isGroup={isGroup} chunk={chunkOf(l)}
                              pickerOnly
                              onSelect={(id) => isGroup ? (A.toggleCollapsed && A.toggleCollapsed(id)) : selectLayer(id)}
                              onToggleVis={(id) => A.toggleVisible && A.toggleVisible(id)}
                              onToggleCollapse={(id) => A.toggleCollapsed && A.toggleCollapsed(id)}
                              onRename={(id, n) => A.rename && A.rename(id, n)}
                              onDelete={() => {}} onDragStart={() => {}} onDrop={() => {}} onOpenMaterial={() => {}} />;
          })}
          <MaskStackRows pickerOnly />
        </div>
        <div className="world-paint-into-note">{t("Pick the layer or mask to paint. Only paintable layers are listed.")}</div>
      </div>
    );
  }

  // The layer-properties pane, in order: [id, label, body, head chip]. Ids key the folds, so
  // they are per-section and shared across layers (fold Mask once, it stays folded).
  const props = maskSel ? maskPropSections(maskSel) : [];
  if (activeChunk === "water") props.push(["water", tn("Water solve"), <WaterSolveRow />]);
  if (activeChunk === "lighting") {
    props.push(["lightBake", tn("Lighting bake"), <LightingBakeRow />]);
    props.push(["sun", tn("Sun"), <SunRow />]);
    props.push(["sunShadow", tn("Sun shadows"), <SunShadowRow />]);
  }
  if (activeChunk === "navmesh") props.push(["navmesh", tn("Navmesh"), <NavmeshBakeRow />]);
  if (activeChunk === "paths") props.push(["roadFit", tn("Road fit"), <RoadFitRow onAction={onAction} />]);
  // The live noise generator sits right above the mask that gates where it lands. Only while
  // the layer holds a live (unflattened) spec — flattened, it is plain baked height.
  if (activeChunk === "terrain" && isContent && B && B.getNoiseSpec && B.getNoiseSpec(activeId))
    props.push(["noise", tn("Noise"), <NoiseEditor layerId={activeId} />]);
  // Masks gate where a layer applies by the surface below: terrain, texture (rock-on-slopes,
  // snow-up-high) and objects (scatter only on slopes / in valleys / above the waterline).
  if (isMaskFolder && activeChunk !== "objects" && activeChunk !== "bed") {
    const iso = window.ALand.runtime.layers.groupIsolates(active);
    props.push(["folder", tn("Folder"), (
      <div className="mask-editor">
        <div className="mask-head">
          <select className="mask-type" value={active.compose || "pass"}
                  onChange={(e) => A.setCompose && A.setCompose(activeId, e.target.value)}>
            <option value="pass">{t("Pass through")}</option>
            <option value="isolate">{t("Isolate")}</option>
          </select>
          <InfoTip>{t("Pass through: the folder's layers blend straight onto what is below, one by one (the folder only scales their opacity). Isolate: they combine with each other first, and the result blends in through the folder's opacity and masks. A folder with a mask always isolates.")}</InfoTip>
        </div>
        {iso && (active.compose || "pass") === "pass" && (
          <div style={{ fontSize: 9.5, color: "var(--text-faint)", padding: "0 8px" }}>{t("Isolating — it has a mask.")}</div>
        )}
      </div>
    )]);
  }
  // ONE mask concept: a layer or folder links a mask from the Masks section. (The old per-layer
  // height/slope rule is now a live step inside a mask — mask-store migrateLayerRules.)
  if (activeChunk === "terrain" && isContent && !active.isBase)
    props.push(["waterline", tn("Waterline"), <WaterlineRow layer={active} />]);
  if (showMask || isMaskFolder) props.push(["maskRef", tn("Mask"), <MaskSlot layer={active} />]);
  // A bed's playlist is a property of the LAYER (the region), not of the brush painting it.
  if (active && active.kind === "bed") props.push(["bed", tn("Plays"), <BedInspector />]);
  // Listen + the acoustic bake belong to BOTH sound chunks: ambience beds ride the same engine
  // and probe field, and are exactly what you want to walk around inside while painting.
  if (activeChunk === "sound" || activeChunk === "bed")
    props.push(["listen", tn("Listen & acoustics"), <ListenBody />, <ListenStaleChip />]);

  return (
    <div className="rightpanel" ref={panelRef}>
      {state.showMinimap && <MiniMap inline />}

      {tab === "assets" && <AssetBrowser />}

      {tab === "layers" && <>
      <div className="layer-toolbar">
        <div className="toolbar-top">
          {showBlend ? (
            <select className="blend" value={active.blend || "add"}
                    onChange={(e) => A.setBlend && A.setBlend(activeId, e.target.value)} title={t("Blend mode")}>
              {Object.keys(BLEND_LABEL).map(k => <option key={k} value={k}>{t(BLEND_LABEL[k])}</option>)}
            </select>
          ) : <div className="blend-spacer" />}
          <div className="grow" />
          {maskMode ? <>
            {/* The Masks chunk: the same buttons, acting on the mask library. */}
            <button className="iconbtn" title={t("New mask folder")} onClick={() => M && M.createFolder("Folder")}><I.Folder /></button>
            {maskSel && <button className="iconbtn" title={t("Duplicate mask")}
                    onClick={() => { const d = M && M.duplicate(maskSel); if (d) B.maskEdit.enter(d.id); }}><I.Duplicate /></button>}
            <button className="iconbtn" title={t("New mask")}
                    onClick={() => { const cur = M && M.get(maskSel); const m = M && M.create({ folder: cur ? cur.folder : null }); if (m) B.maskEdit.enter(m.id); }}><I.Plus /></button>
          </> : <>
          <button className="iconbtn" title={t("Move up")} onClick={() => A.move && A.move(activeId, -1)}><I.ArrowUp /></button>
          <button className="iconbtn" title={t("Move down")} onClick={() => A.move && A.move(activeId, 1)}><I.ArrowDown /></button>
          <button className="iconbtn" title={t("New subgroup (under this chunk)")} onClick={() => A.addGroup && A.addGroup()}><I.Folder /></button>
          <button className="iconbtn" title={t("Duplicate")} onClick={() => A.duplicate && A.duplicate(activeId)}><I.Duplicate /></button>
          {activeChunk === "terrain" && (
            <LayerOpsMenu isContent={isContent} onAction={onAction} />
          )}
          <button className="iconbtn" title={t("New layer")} onClick={() => A.addLayer && A.addLayer()}><I.Plus /></button>
          </>}
        </div>
        {showOpacity && (
          <div style={opacityLive ? undefined : { opacity: 0.4, pointerEvents: "none" }}
               title={opacityLive ? undefined : t("Opacity does not change anything for this kind of layer")}>
            <Slider label="Opacity"
                    value={Math.round((active.opacity != null ? active.opacity : 1) * 100)}
                    min={0} max={100} unit="%"
                    onChange={(v) => A.setOpacity && A.setOpacity(activeId, v / 100)} />
          </div>
        )}
      </div>

      <div className="layer-list" tabIndex={0} onKeyDown={onListKey}
           style={(props.length > 0 && propsMode === "max") ? { display: "none" } : undefined}>
        {layers.map(l => {
          if (hiddenByCollapse(l)) return null;
          const isGroup = l.kind === "group";
          return <StackNode key={l.id} node={l} depth={depthOf(l)} active={!maskMode && l.id === activeId}
                            isGroup={isGroup} chunk={chunkOf(l)}
                            onSelect={selectLayer}
                            onToggleVis={(id) => A.toggleVisible && A.toggleVisible(id)}
                            onToggleCollapse={(id) => A.toggleCollapsed && A.toggleCollapsed(id)}
                            onRename={(id, n) => A.rename && A.rename(id, n)}
                            onDelete={(id) => A.deleteLayer && A.deleteLayer(id)}
                            onDragStart={(id) => { dragId.current = id; }}
                            onDrop={(id) => { if (dragId.current && dragId.current !== id) A.moveBefore && A.moveBefore(dragId.current, id); dragId.current = null; }}
                            onOpenMaterial={(id) => onAction && onAction("openMaterial", id)} />;
        })}
        <MaskStackRows />
      </div>

      {props.length > 0 && <>
        <div className="rp-split" onMouseDown={onSplitDown} onDoubleClick={resetSplit}
             title={t("Drag to resize · double-click to reset")}>
          <span className="grip"><I.Grip /></span>
          <span className="lbl">{t("Properties")}</span>
          <span className="grow" />
          <button className="iconbtn" title={propsMode === "max" ? t("Back to split (show the layer list)") : t("Fill the panel with properties")}
                  onClick={() => setPropsMode(propsMode === "max" ? "split" : "max")}>
            {propsMode === "max" ? <I.PaneSplit /> : <I.PaneMax />}
          </button>
          <button className="iconbtn" title={propsMode === "hidden" ? t("Show properties") : t("Hide properties")}
                  onClick={() => setPropsMode(propsMode === "hidden" ? "split" : "hidden")}>
            {propsMode === "hidden" ? <I.PaneShow /> : <I.PaneHide />}
          </button>
        </div>
        {propsMode !== "hidden" && (
        <div className={`layer-props ${propsMode === "max" ? "max" : ""}`}
             style={propsMode === "max" ? undefined : { height: propsH != null ? propsH : "45%" }}>
          {props.map(([id, label, body, aside]) => (
            <PropSection key={id} id={id} label={label} aside={aside}
                         folded={!!folded[id]} onToggle={toggleFold}>{body}</PropSection>
          ))}
        </div>
        )}
      </>}
      </>}
    </div>
  );
}

export { EditableName, MaskEditor, RightPanel };
