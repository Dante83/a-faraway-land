/* Right panel — Layers (store-driven). Reads window.ALandEditor.layers via useStore
   (defined in app.jsx) and drives every control through real store actions.

   Root chunk groups (Terrain/Texture/Objects) are structural: fixed icon, locked name,
   not deletable. Subgroups nest under a chunk. Blend modes apply to terrain only. */

const BLEND_LABEL = {
  add: "Add", replace: "Replace", raise: "Raise only", lower: "Lower only",
};
const CHUNK_ICON = { terrain: "Mountain", texture: "Paint", objects: "Tree", sound: "Sound", bed: "AreaEmit", water: "Water", paths: "Paths", lighting: "Lighting", navmesh: "Navmesh" };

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
    return `Terrain · ${BLEND_LABEL[layer.blend] || "Add"} · ${op}%${maskTag(layer)}`;
  }
  if (layer.kind === "texture") {
    const mat = (layer.texture && layer.texture.materialId) || "no material";
    const src = layer.isBase ? " · base" : (layer.texture && layer.texture.fill ? " · auto" : "");
    return `${mat} · ${op}%${src}${maskTag(layer)}`;
  }
  if (layer.kind === "objects") {
    const n = (layer.objects && layer.objects.instances && layer.objects.instances.length) || 0;
    return (n ? `Scatter · ${n}` : "Scatter") + maskTag(layer);
  }
  // A bed layer plays a PLAYLIST, so the subtitle names it and answers "what will I hear
  // here?" — how many tracks and whether they play together or in turn. An unassigned bed
  // says so plainly: a painted region that plays nothing is silent with nothing to explain it.
  if (layer.kind === "bed") {
    const B = window.ALandEditor;
    const entry = (B && B.ambience && B.ambience.forLayer) ? B.ambience.forLayer(layer) : null;
    if (!entry) return `no playlist · ${op}%`;
    if (entry.url !== undefined) return `${entry.name} · stream · ${op}%`;   // a stream has a url, a playlist has tracks
    const n = entry.tracks.length;
    const mode = entry.mode === "through" ? (entry.order === "shuffle" ? "shuffle" : "in order") : "together";
    return `${entry.name} · ${n} track${n === 1 ? "" : "s"} · ${mode} · ${op}%`;
  }
  // Next-wave chunks share a placement payload (instances/paths); show the count or the kind.
  if (layer.sound || layer.water || layer.paths || layer.lighting || layer.navmesh) {
    const pl = layer[layer.kind] || {};
    const n = (pl.instances && pl.instances.length) || 0;
    const NOUN = { sound: "Emitters", water: "Bodies", paths: "Routes", lighting: "Lights", navmesh: "Walkability" }[layer.kind] || layer.kind;
    return n ? `${NOUN} · ${n}` : NOUN;
  }
  return layer.kind;
}

// Inline-editable name: single click while the row is ACTIVE (or Enter on the field)
// edits; Enter/blur commits, Esc cancels. Locked names (root chunks) render as plain text.
function EditableName({ value, suffix, active, locked, onCommit }) {
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(value);
  if (locked) return <span className="name-text locked">{value}{suffix || ""}</span>;
  if (editing) {
    return (
      <input className="name-edit" autoFocus value={draft}
             onClick={(e) => e.stopPropagation()}
             onChange={(e) => setDraft(e.target.value)}
             onBlur={() => { onCommit(draft.trim() || value); setEditing(false); }}
             onKeyDown={(e) => {
               if (e.key === "Enter") { onCommit(draft.trim() || value); setEditing(false); }
               else if (e.key === "Escape") { setDraft(value); setEditing(false); }
             }} />
    );
  }
  return (
    <span className="name-text"
          title="Click to rename"
          onClick={(e) => { if (active) { e.stopPropagation(); setDraft(value); setEditing(true); } }}
          onDoubleClick={(e) => { e.stopPropagation(); setDraft(value); setEditing(true); }}>
      {value}{suffix || ""}
    </span>
  );
}

// Per-type UI config for the procedural mask. The range types (height/slope/curvature)
// share a min/max-band layout; aspect is special (a facing direction + spread), since
// direction is circular and a plain min/max band reads badly.
//   toUI/fromUI map stored units ↔ slider integers; feather shares the value unit.
const MASK_UI = {
  height:    { unit: "%",  lo: 0,    hi: 100, step: 1, toUI: v => Math.round(v * 100), fromUI: v => +v / 100,
               flo: 0, fhi: 30, ftoUI: v => Math.round(v * 100), ffromUI: v => +v / 100, lab: ["Min height", "Max height"] },
  slope:     { unit: "°",  lo: 0,    hi: 90,  step: 1, toUI: v => Math.round(v),       fromUI: v => +v,
               flo: 0, fhi: 30, ftoUI: v => Math.round(v),       ffromUI: v => +v,       lab: ["Min slope", "Max slope"] },
  curvature: { unit: "",   lo: -100, hi: 100, step: 5, toUI: v => Math.round(v * 100), fromUI: v => +v / 100,
               flo: 0, fhi: 50, ftoUI: v => Math.round(v * 100), ffromUI: v => +v / 100, lab: ["Concave ◡", "Convex ◠"] },
  // insolation/wind band over a 0..1 exposure scalar (like height, shown as %).
  insolation:{ unit: "%",  lo: 0,    hi: 100, step: 1, toUI: v => Math.round(v * 100), fromUI: v => +v / 100,
               flo: 0, fhi: 40, ftoUI: v => Math.round(v * 100), ffromUI: v => +v / 100, lab: ["Min sun", "Max sun"] },
  wind:      { unit: "%",  lo: 0,    hi: 100, step: 1, toUI: v => Math.round(v * 100), fromUI: v => +v / 100,
               flo: 0, fhi: 40, ftoUI: v => Math.round(v * 100), ffromUI: v => +v / 100, lab: ["Min exposure", "Max exposure"] },
  // shoreline: min = inland reach, max = offshore reach (meters around the waterline);
  // water: depth band below the waterline (meters). Both need the project's sea level
  // (Project Properties) — without one they mask everything OUT.
  shoreline: { unit: "m",  lo: 0,    hi: 400, step: 1, toUI: v => Math.round(v),       fromUI: v => +v,
               flo: 0, fhi: 100, ftoUI: v => Math.round(v),      ffromUI: v => +v,      lab: ["Inland reach", "Offshore reach"] },
  water:     { unit: "m",  lo: 0,    hi: 500, step: 1, toUI: v => Math.round(v),       fromUI: v => +v,
               flo: 0, fhi: 50,  ftoUI: v => Math.round(v),      ffromUI: v => +v,      lab: ["Min depth", "Max depth"] },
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
  const B = window.ALandEditor;
  const [busy, setBusy] = useState(false);
  const [prog, setProg] = useState(0);
  const fld = (B && B.director && B.director._insolationField) || null;
  const baked = !!fld;
  const rebake = () => {
    if (!B || !B.generateInsolationField || busy) return;
    setBusy(true); setProg(0);
    B.generateInsolationField(B._lastInsolationParams || {}, (f) => setProg(f || 0))
      .then(() => setBusy(false))
      .catch((e) => { setBusy(false); console.error("[a-faraway-land editor] insolation rebake:", e); });
  };
  const openSettings = () => window.dispatchEvent(new CustomEvent("aland:open-insolation"));
  const hemi = (v) => (v >= 0 ? `${v}°N` : `${-v}°S`);
  let info;
  if (baked) {
    const date = (fld.centerISO || "").slice(0, 10);
    const spr = fld.spreadDays != null ? ` ±${fld.spreadDays}d` : "";
    const mins = fld.refMinutes ? `  ·  up to ${Math.round(fld.refMinutes)} min/day daylight` : "";
    info = `☀ Real sun · ${hemi(fld.lat)}, ${fld.lon}° · ${date}${spr}${mins}`;
  } else {
    info = "Not baked — the sun is set by place & date (Settings…), not a fixed angle. Bake to compute exposure.";
  }
  return (
    <div style={{ marginTop: 6, display: "flex", flexDirection: "column", gap: 4 }}>
      <div style={{ fontSize: 11, color: "var(--text-faint)", lineHeight: 1.4 }}>{info}</div>
      <div style={{ display: "flex", gap: 6 }}>
        <button className="btn" style={{ fontSize: 12, flex: 1 }} onClick={rebake} disabled={busy}>
          {busy ? `Baking… ${Math.round(prog * 100)}%` : (baked ? "Rebake" : "Bake")}
        </button>
        <button className="btn" style={{ fontSize: 12 }} onClick={openSettings} disabled={busy}>Settings…</button>
      </div>
    </div>
  );
}

// Solve Water — the global hydrology bake (WaterSolve engine via ALandEditor). Water is
// a WORLD bit, not a per-layer recompute: intents (sea level, lake bits, sources, sinks)
// live on the water layers; this row derives the actual water from them + the current
// terrain. Shown whenever the active chunk is Water. Sea level is the project's
// (Project Properties; none = no ocean); results park on B._waterSolve for the viewport
// preview and the Bake & Export tile stack.
function WaterSolveRow() {
  const B = window.ALandEditor;
  const [busy, setBusy] = useState(false);
  const [prog, setProg] = useState(0);
  const [showSettings, setShowSettings] = useState(false);
  const [, bump] = useState(0);
  const S = (B && B._waterSolve) || null;
  const intents = (B && B.waterIntentCount) ? B.waterIntentCount() : 0;
  // Sticky solve settings (localStorage via the bridge). Interactive solves default to
  // 2048 for iteration speed; Compile Land re-solves at the SAME resolution (refreshWaterForBake),
  // so the carve loop's walls meet the grid they were built for. Raise it here for a native bake.
  const cfg = (B && B.waterSettings) ? B.waterSettings() : {};
  const P = cfg.params || {};
  const saveCfg = (patch, paramPatch) => {
    if (!B || !B.saveWaterSettings) return;
    const next = { ...cfg, ...patch, params: { ...P, ...(paramPatch || {}) } };
    B.saveWaterSettings(next); bump(x => x + 1);
  };
  const solve = () => {
    if (!B || !B.generateWaterSolve || busy) return;
    setBusy(true); setProg(0);
    B.generateWaterSolve({ resolution: cfg.resolution || 2048 }, (f) => setProg(f || 0))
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
    info = `💧 ${S.bodies.length} bodies · ${S.stats.riverCells} river cells · ${falls} waterfall${falls === 1 ? "" : "s"}`;
  } else {
    info = intents
      ? `${intents} intent${intents === 1 ? "" : "s"} placed — Solve to derive extent, flow and falls.`
      : "Place lake / source / sink intents (sea level is in Project Properties), then Solve. Gravity does the rest.";
  }
  // Round 3: runoff quietly rains rivers everywhere — when it's on, SAY so up front
  // ("why are there rivers without a lake" was this, working as designed).
  if (P.rainRunoffPerKm2 > 0) info += ` · ⚠ ambient runoff ON (${P.rainRunoffPerKm2} m³/s·km² — set 0 in ⚙ for authored-only water)`;
  return (
    <div style={{ margin: "6px 8px", display: "flex", flexDirection: "column", gap: 4 }}>
      <div style={{ fontSize: 11, color: "var(--text-faint)", lineHeight: 1.4 }}>{info}</div>
      <div style={{ display: "flex", gap: 6, alignItems: "center" }}>
        <button className="btn" style={{ fontSize: 12, flex: 1 }} onClick={solve} disabled={busy}>
          {busy ? `Solving… ${Math.round(prog * 100)}%` : (S ? "Re-solve Water" : "Solve Water")}
        </button>
        <label style={{ fontSize: 11, display: "flex", alignItems: "center", gap: 4, cursor: "pointer" }}
               title="Show the solved water surface in the viewport">
          <input type="checkbox" checked={!!(B && B.ui && B.ui.waterPreview)} onChange={togglePreview} />
          Preview
        </label>
        <button className="btn" style={{ fontSize: 12 }} onClick={() => setShowSettings(s => !s)}
                title="Solve settings">⚙</button>
      </div>
      {showSettings && (
        <div style={{ display: "flex", flexDirection: "column", gap: 6, padding: "6px 2px 2px" }}>
          <label style={{ fontSize: 11, display: "flex", justifyContent: "space-between", alignItems: "center", gap: 6 }}>
            Solve resolution
            <select value={cfg.resolution || 2048} style={{ fontSize: 11 }}
                    onChange={(e) => saveCfg({ resolution: +e.target.value })}>
              <option value={1024}>Fast · 1024</option>
              <option value={2048}>Balanced · 2048</option>
              <option value={4096}>Native · 4096</option>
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
                 title="Rivers pooling in unclaimed depressions fill them to their spill">
            <input type="checkbox" checked={P.autoLakes !== false}
                   onChange={(e) => saveCfg({}, { autoLakes: e.target.checked })} />
            Auto-lakes in depressions
          </label>
          <div style={{ fontSize: 10, color: "var(--text-faint)" }}>
            River width = width factor · √(m³/s). Meander lets channels wander off pure
            steepest-descent so parallel streams can merge. Ambient runoff rains rivers out
            of EVERY km² of terrain even with no sources placed (0 = only authored water).
            Compile Land re-solves at the resolution of your last solve.
          </div>
        </div>
      )}
    </div>
  );
}

// Bake Lighting — the (round-2) GI/probe bake, the lighting analogue of Solve Water. Static
// lights + GI sources feed a path-traced probe grid (SH-L2) and per-tile terrain AO/sky-vis
// tiles (contract reserved in core/schema.js map.json.lighting). Shown whenever the active
// chunk is Lighting. STUB for now: the panel + preview toggle are wired, but the solver
// (B.generateLightingBake) lands in round 2 — until then the button reports "coming soon"
// rather than doing nothing silently, and Preview only lights up once a bake exists.
// Quality dial. The bake runs in a worker, so these cost WALL time, not jank — and the row
// reports what the last one actually took, so the choice is made on evidence, not on the
// blurb. Times below are measured on a 4096 m world with one bright area light; they scale
// with how much of the map your lights actually reach.
const LIGHT_QUALITY = [
  ["draft",  "Draft",  "Seconds. Coarse terrain (8 m), few rays — for placing and aiming lights."],
  ["medium", "Medium", "~40s. 4 m terrain, balanced rays. The default."],
  ["high",   "High",   "~2–3 min. 2 m terrain, 2× rays — cleaner bounce, softer penumbrae."],
  ["ultra",  "Ultra",  "~5 min. Full ray budget: 3 bounces, 96 hemisphere rays, 128 shadow samples."],
];

function LightingBakeRow() {
  const B = window.ALandEditor;
  const [busy, setBusy] = useState(false);
  const [prog, setProg] = useState(0);
  const [, bump] = useState(0);
  const ready = !!(B && B.generateLightingBake);           // round-2 solver present?
  const baked = (B && B._lightingBake) || null;
  const counts = (B && B.lightingBakeCounts) ? B.lightingBakeCounts() : null;   // {statics, gi, probes}
  const quality = (B && B.ui && B.ui.lightingBakeQuality) || "medium";
  const setQuality = (q) => {
    if (!B) return;
    // Through the bridge, which also persists it to the .aland — Compile Land reads this.
    if (B.setLightingBakeQuality) B.setLightingBakeQuality(q);
    else { B.ui = B.ui || {}; B.ui.lightingBakeQuality = q; }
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
    const took = s.ms ? ` in ${(s.ms / 1000).toFixed(1)}s` : "";
    info = `💡 ${s.probes} probes · ${s.statics} static lights · ${s.gi} GI sources baked` +
           `${s.quality ? ` · ${s.quality}${took}` : took}`;
  } else if (counts) {
    info = `${counts.statics} static light${counts.statics === 1 ? "" : "s"} + ${counts.gi} GI source${counts.gi === 1 ? "" : "s"} ready to bake into ${counts.probes} probes.`;
  } else {
    info = "Bakes static lights + GI sources into a probe grid and terrain AO/sky-vis tiles. Dynamic lights stay real-time.";
  }
  return (
    <div style={{ margin: "6px 8px", display: "flex", flexDirection: "column", gap: 4 }}>
      <div style={{ fontSize: 11, color: "var(--text-faint)", lineHeight: 1.4 }}>{info}</div>
      <div style={{ display: "flex", gap: 6, alignItems: "center" }}>
        <span style={{ fontSize: 11, color: "var(--text-faint)" }}>Quality</span>
        <select className="input" style={{ fontSize: 11, flex: 1 }} value={quality} disabled={busy || !ready}
                onChange={(e) => setQuality(e.target.value)}
                title={(LIGHT_QUALITY.find((q) => q[0] === quality) || [])[2]}>
          {LIGHT_QUALITY.map(([id, label, hint]) => (
            <option key={id} value={id} title={hint}>{label}</option>
          ))}
        </select>
      </div>
      <div style={{ display: "flex", gap: 6, alignItems: "center" }}>
        <button className="btn" style={{ fontSize: 12, flex: 1 }} onClick={bake} disabled={busy || !ready}
                title={ready ? "Fill every probe in the scene and bake AO/sky-visibility tiles" : "Round-2 feature — the probe/AO bake isn't built yet"}>
          {busy ? `Baking… ${Math.round(prog * 100)}%` : (baked ? "Re-bake Lighting" : "Bake Lighting")}
        </button>
        <label style={{ fontSize: 11, display: "flex", alignItems: "center", gap: 4, cursor: ready ? "pointer" : "not-allowed", opacity: ready ? 1 : 0.5 }}
               title="Show the baked indirect lighting in the viewport">
          <input type="checkbox" disabled={!ready} checked={!!(B && B.ui && B.ui.lightingBakePreview)} onChange={togglePreview} />
          Preview
        </label>
      </div>
      {!ready && (
        <div style={{ fontSize: 10, color: "var(--text-faint)" }}>
          Round-2: the path-traced probe + AO bake isn't wired yet. Authoring (place lights / GI
          sources, mark them Static) is ready now; baking fills the probes once the solver lands.
        </div>
      )}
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
  if (!B || !B.roadFitAudit) return null;
  const cm = (m) => (Math.abs(m) < 1 ? Math.round(m * 100) + " cm" : m.toFixed(2) + " m");
  const stale = rows ? rows.filter((r) => r.stale) : [];
  let info;
  if (checking && !rows) info = "Checking the roads against their ground…";
  else if (!rows || !rows.length) info = "No roads to check.";
  else if (rows.some((r) => r.provisional))
    info = "The terrain is still loading, so the roads can't be checked yet — press Check in a moment.";
  else if (!stale.length) {
    const worst = rows.reduce((w, r) => Math.max(w, Math.abs(r.worstM)), 0);
    info = `✓ ${rows.length} road(s) sit on their ground (worst ${cm(worst)}).`;
  } else {
    info = `⚠ ${stale.length} of ${rows.length} road(s) miss their ground — they will sink or crumple in a compiled build: ` +
           stale.map((r) => r.route + " by up to " + cm(r.worstM)).join("; ") + ".";
  }
  return (
    <div style={{ margin: "6px 8px", display: "flex", flexDirection: "column", gap: 4 }}>
      <div style={{ display: "flex", gap: 6, alignItems: "flex-start" }}>
        <div style={{ flex: 1, fontSize: 11, lineHeight: 1.4,
                      color: stale.length ? "var(--warn, #d9a441)" : "var(--text-faint)" }}>{info}</div>
        <button className="btn" style={{ fontSize: 11 }} onClick={check} disabled={checking}
                title="Re-check every road against the ground a compiled build will ship">
          {checking ? "…" : "Check"}
        </button>
      </div>
      {window.RoadFixButton && (
        <window.RoadFixButton compact compileLabel="Save & compile"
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
  const B = window.ALandEditor;
  const [busy, setBusy] = useState(false);
  const [prog, setProg] = useState(0);
  const [, bump] = useState(0);
  const rerender = () => bump((x) => x + 1);
  const baked = (B && B._navmeshBake) || null;
  const stale = !!(B && B._navmeshBakeStale && B._navmeshBakeStale());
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
    info = `🥾 ${Math.round(s.walkableFrac * 100)}% walkable` +
           (s.noGripFrac > 0.005 ? ` (${Math.round(s.noGripFrac * 100)}% no-grip)` : "") +
           ` · ${Math.round(s.swimFrac * 100)}% swim · ` +
           `${Math.round(s.blockedFrac * 100)}% blocked · ${baked.result.spawns.length} spawn${baked.result.spawns.length === 1 ? "" : "s"}` +
           (stale ? " · ⚠ stale (world changed)" : "");
  } else {
    info = "Bakes where a body can walk, wade, swim, slide and sink — the terrain side of the avatar contract. Steep isn't blocked; it slides.";
  }
  return (
    <div style={{ margin: "6px 8px", display: "flex", flexDirection: "column", gap: 4 }}>
      <div style={{ fontSize: 11, color: stale ? "var(--warn, #d9a441)" : "var(--text-faint)", lineHeight: 1.4 }}>{info}</div>
      <div style={{ display: "flex", gap: 6, alignItems: "center" }}>
        <button className="btn" style={{ fontSize: 12, flex: 1 }} onClick={bake} disabled={busy}
                title="Derive the traction field from the live terrain, materials, water, paint and routes">
          {busy ? `Baking… ${Math.round(prog * 100)}%` : (baked ? "Re-bake Navmesh" : "Bake Navmesh")}
        </button>
      </div>
      <div style={{ display: "flex", gap: 10, alignItems: "center", fontSize: 11 }}>
        <label style={{ display: "flex", alignItems: "center", gap: 4, cursor: "pointer" }}
               title="Drape the traction field over the terrain (green walk → red slide, blue water, black blocked, violet bog)">
          <input type="checkbox" checked={!!(B && B.ui && B.ui.navHeatmap)} disabled={!baked}
                 onChange={() => toggle("heatmap", B.ui.navHeatmap)} />
          Heatmap
        </label>
        <label style={{ display: "flex", alignItems: "center", gap: 4, cursor: "pointer" }}
               title="Arrows where a body slides, pointing downhill, longer = faster">
          <input type="checkbox" checked={!!(B && B.ui && B.ui.navArrows)} disabled={!baked}
                 onChange={() => toggle("arrows", B.ui.navArrows)} />
          Slide arrows
        </label>
        <label style={{ display: "flex", alignItems: "center", gap: 4, cursor: "pointer" }}
               title="Walkable object surfaces (roofs, decks) + their edges: green lip = climbable drop, red = a real fall">
          <input type="checkbox" checked={!!(B && B.ui && B.ui.navSurfaces)} disabled={!baked}
                 onChange={() => toggle("surfaces", B.ui.navSurfaces)} />
          Surfaces
        </label>
      </div>
      <div style={{ borderTop: "1px solid var(--border)", paddingTop: 6, display: "flex", flexDirection: "column", gap: 4 }}>
        <div style={{ display: "flex", gap: 6, alignItems: "center" }}>
          <span style={{ fontSize: 11, color: "var(--text-faint)" }}>Body</span>
          <select className="input" style={{ fontSize: 11, flex: 1 }}
                  value={nd ? nd.profileName : "reference"}
                  onChange={(e) => { if (nd) nd.setProfile(e.target.value); rerender(); }}>
            {nd && Object.keys(nd.profiles).map((k) => (
              <option key={k} value={k}>{nd.profiles[k].label}</option>
            ))}
          </select>
        </div>
        <div style={{ display: "flex", gap: 6, alignItems: "center", fontSize: 11 }}>
          <span style={{ color: "var(--text-faint)" }}>Mass</span>
          <input className="input" type="number" min={5} max={400} step={1}
                 style={{ width: 54, fontSize: 11 }}
                 value={nd ? Math.round(nd.profiles[nd.profileName].massKg) : 75}
                 onChange={(e) => { if (nd) { nd.setBody(+e.target.value, nd.profiles[nd.profileName].heightM); rerender(); } }} />
          <span style={{ color: "var(--text-faint)" }}>kg</span>
          <span style={{ color: "var(--text-faint)", marginLeft: 6 }}>Height</span>
          <input className="input" type="number" min={0.6} max={2.6} step={0.05}
                 style={{ width: 54, fontSize: 11 }}
                 value={nd ? +nd.profiles[nd.profileName].heightM.toFixed(2) : 1.75}
                 onChange={(e) => { if (nd) { nd.setBody(nd.profiles[nd.profileName].massKg, +e.target.value); rerender(); } }} />
          <span style={{ color: "var(--text-faint)" }}>m</span>
        </div>
        <button className="btn" style={{ fontSize: 12 }}
                onClick={() => { if (nd) { nd.running ? nd.stop() : nd.start(); rerender(); } }}
                title="Drop a test body at the spawn and drive it: WASD move (camera-relative), Shift run, T sit (sit on a hill to sled)">
          {nd && nd.running ? "Stop capsule" : "Start capsule"}
        </button>
        {nd && nd.running && nd.state && (
          <div style={{ display: "flex", gap: 8, alignItems: "center", fontSize: 10, color: "var(--text-faint)" }}>
            <span>{nd.state.mode} · WASD · Shift run · T sit</span>
            <label style={{ display: "flex", alignItems: "center", gap: 3, cursor: "pointer", marginLeft: "auto" }}
                   title="Trail the body over-the-shoulder; picking any tool drops back to free camera">
              <input type="checkbox" checked={!!nd.followCam}
                     onChange={() => { nd.followCam = !nd.followCam; rerender(); }} />
              Follow cam
            </label>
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
    <div style={{ display: "flex", gap: 6, alignItems: "center" }} title={title}>
      <span style={{ fontSize: 11, color: "var(--text-faint)", width: 52 }}>{label}</span>
      <input type="range" style={{ flex: 1 }} min={min} max={max} step={step} value={value}
             onChange={(e) => onChange(parseFloat(e.target.value))} />
      <span style={{ fontSize: 11, color: "var(--text-faint)", width: 40, textAlign: "right" }}>
        {fmt(value)}
      </span>
    </div>
  );
}

function SunRow() {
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
             title="The sun's colour at this altitude — reddened by the air it's shining through" />
        <div style={{ fontSize: 11, color: "var(--text-faint)", lineHeight: 1.4 }}>
          {st ? `${st.clock} · ${(st.altitude * 57.2958).toFixed(0)}° up · ${(((st.azimuth * 57.2958) % 360 + 360) % 360).toFixed(0)}° · ${st.airmass.toFixed(1)} airmasses`
              : "The scene's sun."}
        </div>
      </div>
      <SunSlider label="Time" min={0} max={1} step={0.002} value={sun.time} onChange={(v) => set("time", v)}
                 fmt={(v) => (SC ? SC.clock(v) : v.toFixed(2))}
                 title="Sunrise → culmination → sunset. Shadows follow live; one horizon bake covers every hour of it." />
      <SunSlider label="Arc" min={2} max={90} step={1} value={sun.arc} onChange={(v) => set("arc", v)}
                 fmt={(v) => `${v}°`}
                 title="How high the sun climbs at midday — the season, in one number." />
      <SunSlider label="Compass" min={0} max={359} step={1} value={sun.heading} onChange={(v) => set("heading", v)}
                 fmt={(v) => `${v}°`}
                 title="The compass bearing it culminates at. 180° = due south (northern hemisphere)." />
      <SunSlider label="Bright" min={0} max={8} step={0.1} value={sun.intensity} onChange={(v) => set("intensity", v)}
                 fmt={(v) => v.toFixed(1)}
                 title="Intensity of a ZENITH sun. The curve dims from there as the sun drops — this doesn't move midday." />
      <SunSlider label="Haze" min={1} max={8} step={0.1} value={sun.turbidity} onChange={(v) => set("turbidity", v)}
                 fmt={(v) => v.toFixed(1)}
                 title="Turbidity: 1 = mountain air, 2 = ordinary, 6+ = dust. Steepens the sunset; doesn't touch noon." />
    </div>
  );
}

function SunShadowRow() {
  const B = window.ALandEditor;
  const [busy, setBusy] = useState(false);
  const [prog, setProg] = useState(0);
  const [, bump] = useState(0);
  const ready = !!(B && B.generateHorizonShadow);
  const baked = (B && B._horizonShadow) || null;
  const shipped = (B && B.horizonShipped && B.horizonShipped()) || null;
  // Not B.ui.horizonSource directly: on a cold open there is no editor bake yet, and the row
  // has to describe the rebuild the viewport IS showing rather than a preference for one
  // that does not exist.
  const source = (B && B.horizonSourceActive) ? B.horizonSourceActive() : "bake";
  const soft = ((B && B._horizonParams && B._horizonParams.soft) != null) ? B._horizonParams.soft : 0.03;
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
    ? `☀️ ${shown.w}×${shown.h} × ${shown.K} azimuths · ${
        source === "shipped"
          ? `rebuilt from height lod ${shown.sourceLod} in ${(shown.ms / 1000).toFixed(1)}s`
          : `baked in ${(shown.ms / 1000).toFixed(1)}s`
      } — every time of day, no re-bake`
    : "Bakes the terrain's skyline so hills shadow each other in the sun. One bake covers every time of day; only re-bake when the land changes.";

  return (
    <div style={{ margin: "6px 8px", display: "flex", flexDirection: "column", gap: 4 }}>
      <div style={{ fontSize: 11, color: "var(--text-faint)", lineHeight: 1.4 }}>{info}</div>
      <div style={{ display: "flex", gap: 6, alignItems: "center" }}>
        <button className="btn" style={{ fontSize: 12, flex: 1 }} onClick={bake} disabled={busy || !ready}
                title="Ray-march the terrain's horizon in every compass direction">
          {busy ? `Working… ${Math.round(prog * 100)}%` : (baked ? "Re-bake Sun Shadows" : "Bake Sun Shadows")}
        </button>
        <label style={{ fontSize: 11, display: "flex", alignItems: "center", gap: 4, cursor: shown ? "pointer" : "not-allowed", opacity: shown ? 1 : 0.5 }}
               title="Show the terrain's sun shadows in the viewport">
          <input type="checkbox" disabled={!shown} checked={!!(B && B.ui && B.ui.horizonPreview)} onChange={togglePreview} />
          Preview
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
          <span style={{ fontSize: 11, color: "var(--text-faint)" }}>Showing</span>
          <button className="btn" disabled={!baked}
                  style={{ fontSize: 11, flex: 1, opacity: source === "bake" ? 1 : 0.55 }}
                  onClick={() => pickSource("bake")}
                  title="This session's bake, swept from full-resolution LOD-0 tiles including unsaved edits.">
            Editor bake
          </button>
          <button className="btn" disabled={!shipped}
                  style={{ fontSize: 11, flex: 1, opacity: source === "shipped" ? 1 : 0.55 }}
                  onClick={() => pickSource("shipped")}
                  title="What a compiled build computes for itself at load, from the height tiles on disk.">
            As shipped
          </button>
          <button className="btn" style={{ fontSize: 11 }} onClick={rebuild} disabled={busy}
                  title="Re-run the client-side rebuild (after a save, or after changing resolution).">
            ↻
          </button>
        </div>
      )}

      {/* THE A/B READOUT. %shadowed is the number that settles arguments: this kind of terrain
          shadows nothing above ~25° of sun altitude, so a comparison made at midday reads
          0.00% on both sides no matter what is wrong with either. */}
      {diff && (
        <div style={{ fontSize: 11, color: "var(--text-faint)", lineHeight: 1.4 }}>
          {diff.meanAngleDeg != null && <span>Δ skyline {diff.meanAngleDeg}° mean</span>}
          {diff.sunAltitudeDeg != null && (
            <span> · at {diff.sunAltitudeDeg}° sun: bake {diff.bakePct}% shadowed, shipped {diff.shippedPct}%</span>
          )}
          {diff.staleTiles && (
            <span style={{ color: "var(--warn, #d90)" }}> · the land has moved since this bake — save, then ↻ to compare like for like</span>
          )}
        </div>
      )}

      {shown && (
        <div style={{ display: "flex", gap: 6, alignItems: "center" }}
             title="Penumbra width. Live — softness is a shader constant, not baked data, so this needs no re-bake.">
          <span style={{ fontSize: 11, color: "var(--text-faint)" }}>Softness</span>
          <input type="range" style={{ flex: 1 }} min={0} max={0.12} step={0.005}
                 value={soft} onChange={(e) => setSoft(parseFloat(e.target.value))} />
          <span style={{ fontSize: 11, color: "var(--text-faint)", width: 34, textAlign: "right" }}>
            {(soft * 57.2958).toFixed(1)}°
          </span>
        </div>
      )}

      {/* The other half of the sun shadow: the OBJECTS, cast into live EVSM cascades. Nothing
          to bake — they re-render only when the sun, the camera or the objects move — so this
          is only here to A/B them against the terrain's horizon shadow. */}
      <label style={{ fontSize: 11, display: "flex", alignItems: "center", gap: 4, cursor: "pointer" }}
             title="Objects (trees, buildings) cast sun shadows onto the terrain and each other. Live, cascaded, no bake.">
        <input type="checkbox"
               checked={!!(B && B.sunObjectShadowsOn && B.sunObjectShadowsOn())}
               onChange={(e) => { if (B && B.setSunObjectShadows) B.setSunObjectShadows(e.target.checked); bump((x) => x + 1); }} />
        Object shadows (cascaded)
      </label>
    </div>
  );
}

// The controls of a live terrain step inside a mask (masks.jsx MaskGenEditor): height, slope,
// the direction a slope faces (aspect), concave/convex shape (curvature), sun, wind, shore.
// `spec` is a LayerMask spec; onChange gets a patch (a type change → that type's defaults).
function MaskEditor({ spec, onChange }) {
  const m = (spec && spec.type) ? spec : { type: "none", min: 0, max: 1, feather: 0, invert: false };
  const active = m.type && m.type !== "none";
  const isAspect = m.type === "aspect";
  const isExposure = m.type === "insolation" || m.type === "wind";
  const cfg = MASK_UI[m.type];
  // Once an insolation field is baked, its band reads in real MINUTES of sun per day
  // (0..refMinutes, the window's expected daylight) instead of an abstract %. The stored
  // mask value stays normalized 0..1 — only the slider scale/labels change.
  const insF = (m.type === "insolation" && window.ALandEditor && window.ALandEditor.director)
    ? window.ALandEditor.director._insolationField : null;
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
      lab: ["Min height", "Max height"],
    };
  })() : null;
  const bandCfg = (m.type === "insolation" && refMin > 0)
    ? { unit: " min", lo: 0, hi: refMin, step: 1,
        toUI: v => Math.round(v * refMin), fromUI: v => +v / refMin,
        flo: 0, fhi: Math.max(1, Math.round(refMin * 0.4)),
        ftoUI: v => Math.round(v * refMin), ffromUI: v => +v / refMin,
        lab: ["Min sun/day", "Max sun/day"] }
    : (heightCfg || cfg);
  // High-edge fade width (defaults to the low feather → symmetric). The insolation mask
  // exposes this as an independent edge via the four-point (min start/end, max start/end) band.
  const fHi = (m.featherHi != null ? m.featherHi : (m.feather || 0));

  return (
    <div className={`mask-editor ${active ? "on" : ""}`}>
      <div className="mask-head">
        <span className="mask-label" title="What this step reads from the ground below">Reads</span>
        <select className="mask-type" value={m.type || "none"} onChange={(e) => onChange({ type: e.target.value })}>
          <option value="height">Height</option>
          <option value="slope">Slope</option>
          <option value="aspect">Aspect</option>
          <option value="curvature">Curvature</option>
          <option value="insolation">Insolation (sun)</option>
          <option value="wind">Wind exposure</option>
          <option value="shoreline">Shoreline</option>
          <option value="water">Below water</option>
        </select>
        {active && (
          <label className="mask-inv" title="Invert — apply OUTSIDE the range instead">
            <input type="checkbox" checked={!!m.invert} onChange={(e) => onChange({ invert: e.target.checked })} />
            <span>Invert</span>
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
          <button className={`vis ${node.visible ? "" : "off"}`} title={node.visible ? "Hide folder" : "Show folder"}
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

      <span className="handle" draggable={!pickerOnly} title={pickerOnly ? undefined : (node.kind === "texture" ? "Drag to reorder · double-click to pick material" : "Drag to reorder")}
            onDragStart={(e) => { e.stopPropagation(); onDragStart(node.id); }}
            onClick={(e) => e.stopPropagation()}
            onDoubleClick={node.kind === "texture" ? (e) => { e.stopPropagation(); onOpenMaterial && onOpenMaterial(node.id); } : undefined}>
        {isGroup ? (rootIcon ? React.createElement(rootIcon) : <I.Folder />) : <LayerThumb layer={node} />}
      </span>

      <div className="meta">
        <div className="name">
          <EditableName value={node.name} suffix={node.isBase ? "  ⊥" : ""}
                        active={active} locked={!!node.root}
                        onCommit={(n) => onRename(node.id, n)} />
        </div>
        {!isGroup && <div className="kind">{layerSubtitle(node)}</div>}
      </div>

      {!node.root && !pickerOnly && (
        <button className="row-del" title={isGroup ? "Delete group" : "Delete layer"}
                onClick={(e) => { e.stopPropagation(); onDelete(node.id); }}><I.Trash /></button>
      )}
    </div>
  );
}

// Asset Browser — the project's imported 3D objects (browse + import). Lives under the
// rightpanel's Assets tab. Selecting/importing here feeds the same ObjectLibrary the
// object tools read. Placement/scatter rendering is a later pass.
function AssetBrowser() {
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
        <span style={{ fontSize: 10.5, color: "var(--text-faint)", textTransform: "uppercase", letterSpacing: ".08em" }}>Objects</span>
        <span style={{ marginLeft: 6, fontFamily: "var(--font-mono)", fontSize: 10, color: "var(--text-faint)" }}>{assets.length}</span>
        <div style={{ flex: 1 }} />
        <button className="btn sm" onClick={() => fileRef.current && fileRef.current.click()}><I.Plus /> Import</button>
        <input ref={fileRef} type="file" accept=".glb,.gltf,model/gltf-binary,model/gltf+json" multiple
               style={{ display: "none" }} onChange={onFiles} />
      </div>
      {assets.length === 0 ? (
        <div style={{ padding: 16, color: "var(--text-faint)", fontSize: 12, lineHeight: 1.5 }}>
          No objects imported yet. Import a <b>.glb</b> or <b>.gltf</b> to browse it here and
          use it with the Object tools.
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
                  : <span style={{ color: "var(--text-faint)", fontSize: 11 }}>{a._failed ? "failed" : "loading…"}</span>}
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
  ["dunes", "Sand dunes"], ["hills", "Rolling hills"], ["mountains", "Mountains"],
  ["mesas", "Mesas"], ["canyons", "Canyons"], ["karst", "Karst"],
  ["badlands", "Badlands"], ["glacial", "Glacial valleys"], ["volcanic", "Volcanic field"],
  ["terraces", "Terraces"], ["strato", "Stratovolcano"]
];
const NOISE_UI = {
  dunes: [
    { key: "scale", label: "Wavelength", min: 10, max: 600, unit: "m", log: true },
    { key: "amplitude", label: "Dune height", min: 0, max: 60, unit: "m" },
    { key: "orientation", label: "Direction", min: 0, max: 360, unit: "°" },
    { key: "asymmetry", label: "Asymmetry", min: 0, max: 100, unit: "%", mul: 100 },
    { key: "warp", label: "Waviness", min: 0, max: 200, unit: "%", mul: 100 },
  ],
  hills: [
    { key: "scale", label: "Feature size", min: 20, max: 2000, unit: "m", log: true },
    { key: "amplitude", label: "Relief", min: 0, max: 150, unit: "m" },
    { key: "octaves", label: "Detail octaves", min: 1, max: 8 },
    { key: "persistence", label: "Roughness", min: 10, max: 90, unit: "%", mul: 100 },
  ],
  mountains: [
    { key: "scale", label: "Range size", min: 100, max: 4000, unit: "m", log: true },
    { key: "amplitude", label: "Relief", min: 0, max: 500, unit: "m" },
    { key: "sharpness", label: "Ridge sharpness", min: 5, max: 60, mul: 10 },
    { key: "warp", label: "Contortion", min: 0, max: 200, unit: "%", mul: 100 },
  ],
  mesas: [
    { key: "scale", label: "Mesa size", min: 50, max: 2000, unit: "m", log: true },
    { key: "amplitude", label: "Cliff height", min: 0, max: 300, unit: "m" },
    { key: "plateau", label: "Plateau area", min: 2, max: 95, unit: "%", mul: 100 },
    { key: "edge", label: "Cliff width", min: 1, max: 100, unit: "%", mul: 100 },
    { key: "roughness", label: "Top roughness", min: 0, max: 100, unit: "%", mul: 100 },
  ],
  canyons: [
    { key: "scale", label: "Network size", min: 100, max: 3000, unit: "m", log: true },
    { key: "amplitude", label: "Depth", min: 0, max: 300, unit: "m" },
    { key: "width", label: "Channel width", min: 2, max: 60, unit: "%", mul: 100 },   // share of the map
    { key: "steps", label: "Wall strata", min: 1, max: 16 },
  ],
  karst: [
    { key: "scale", label: "Tower spacing", min: 40, max: 800, unit: "m", log: true },
    { key: "amplitude", label: "Tower height", min: 0, max: 300, unit: "m" },
    { key: "density", label: "Tower density", min: 2, max: 100, unit: "%", mul: 100 },
    { key: "sinkDepth", label: "Sinkhole depth", min: 0, max: 200, unit: "%", mul: 100 },
  ],
  badlands: [
    { key: "scale", label: "Feature size", min: 30, max: 1000, unit: "m", log: true },
    { key: "amplitude", label: "Relief", min: 0, max: 200, unit: "m" },
    { key: "step", label: "Strata height", min: 1, max: 50, unit: "m" },
    { key: "fluting", label: "Fluting", min: 0, max: 200, unit: "%", mul: 100 },
  ],
  glacial: [
    { key: "scale", label: "Valley size", min: 200, max: 6000, unit: "m", log: true },
    { key: "amplitude", label: "Valley depth", min: 0, max: 400, unit: "m" },
    { key: "width", label: "Valley width", min: 2, max: 95, unit: "%", mul: 100 },
    { key: "floor", label: "Floor flatness", min: 2, max: 95, unit: "%", mul: 100 },
    { key: "relief", label: "Macro relief", min: 0, max: 200, unit: "%", mul: 100 },
    { key: "basins", label: "Floor basins", min: 0, max: 100, unit: "%", mul: 100 },
  ],
  volcanic: [
    { key: "scale", label: "Cone spacing", min: 100, max: 3000, unit: "m", log: true },
    { key: "amplitude", label: "Cone height", min: 0, max: 600, unit: "m" },
    { key: "density", label: "Cone density", min: 2, max: 100, unit: "%", mul: 100 },
    { key: "coneRadius", label: "Cone radius", min: 5, max: 105, unit: "%", mul: 100 },
    { key: "calderaRadius", label: "Caldera radius", min: 1, max: 90, unit: "%", mul: 100 },   // % of the cone
    { key: "calderaDepth", label: "Caldera depth", min: 0, max: 200, unit: "%", mul: 100 },
  ],
  terraces: [
    { key: "scale", label: "Feature size", min: 50, max: 2000, unit: "m", log: true },
    { key: "amplitude", label: "Relief", min: 0, max: 300, unit: "m" },
    { key: "step", label: "Step height", min: 1, max: 50, unit: "m" },
    { key: "edge", label: "Riser softness", min: 1, max: 100, unit: "%", mul: 100 },
  ],
  // One layer = ONE mountain, placed by the centre sliders (fractions of the world).
  strato: [
    { key: "scale", label: "Base radius", min: 200, max: 4000, unit: "m", log: true },
    { key: "amplitude", label: "Peak height", min: 0, max: 800, unit: "m" },
    { key: "centerX", label: "Center X", min: 0, max: 100, unit: "%", mul: 100, step: 0.1 },
    { key: "centerZ", label: "Center Z", min: 0, max: 100, unit: "%", mul: 100, step: 0.1 },
    { key: "crater", label: "Crater radius", min: 1, max: 60, unit: "%", mul: 100 },
    { key: "craterDepth", label: "Crater depth", min: 0, max: 100, unit: "%", mul: 100 },
    { key: "gullies", label: "Ravines", min: 0, max: 200, unit: "%", mul: 100 },
    { key: "satellites", label: "Cinder cones", min: 0, max: 100, unit: "%", mul: 100 },
  ],
};

function NoiseEditor({ layerId }) {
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
        <span className="mask-label" title="Live procedural terrain — every change regenerates the whole field">Noise</span>
        <select className="mask-type" value={spec.type}
                onChange={(e) => set({ type: e.target.value }, "commit")}>
          {NOISE_TYPE_LABELS.map(([v, l]) => <option key={v} value={v}>{l}</option>)}
        </select>
        <button className="btn" style={{ fontSize: 10.5 }} title="Reroll for a different layout"
                onClick={() => set({ seed: (Math.random() * 0x7fffffff) | 0 }, "commit")}>Reroll</button>
      </div>
      <div className="mask-head">
        <span className="mask-label" title="Same seed + same settings = the same land, on any world">Seed</span>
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
                title="Freeze the current field into a stored grid (like an erosion bake). The sliders go away; undo brings them back."
                onClick={() => B.flattenNoiseLayer && B.flattenNoiseLayer(layerId)}>
          Flatten to bake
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
        <div onDoubleClick={open} title="Double-click to edit"
             style={{ display: "flex", alignItems: "center", gap: 8, marginTop: 4, padding: "6px 8px",
                      borderRadius: 3, background: "var(--bg-panel-2)", border: "1px solid var(--border)",
                      cursor: "pointer" }}>
          <span style={{ width: 10, height: 10, borderRadius: 2, flex: "0 0 auto", background: color }} />
          <div style={{ flex: 1, minWidth: 0 }}>
            <div style={{ fontSize: 11, color: "var(--text)", whiteSpace: "nowrap",
                          overflow: "hidden", textOverflow: "ellipsis" }}>{entry.name}</div>
            <div style={{ fontSize: 9.5, color: "var(--text-faint)", fontFamily: "var(--font-mono)" }}>
              {isStream
                ? "live stream"
                : `${entry.tracks.length} track${entry.tracks.length === 1 ? "" : "s"} · ${entry.mode === "through" ? "through" : "together"}${entry.acoustics ? " · acoustic" : ""}`}
            </div>
          </div>
        </div>
      ) : (
        <div style={{ fontSize: 10, color: "var(--text-faint)", padding: "6px 0", lineHeight: 1.4 }}>
          Nothing yet — this region is painted but silent.
        </div>
      )}

      <button type="button" className="btn sm" style={{ marginTop: 6, width: "100%", justifyContent: "center" }}
              onClick={open}>
        {entry ? "Edit playlist…" : "Choose a playlist…"}
      </button>

      {/* No "Edge softness" here any more. It was a LAYER setting that re-feathered every
          stroke on the layer at once, so a hard cave mouth and a soft forest fringe could not
          coexist. Softness is the brush's Hardness now, per stroke; the layer-level control
          that actually makes sense is Opacity, which is already in the Layers panel.
          Colour, playback mode, acoustics and the situations gate have all moved onto the
          PLAYLIST, so that two layers painting the same bed cannot describe it differently. */}
      <div className="opt-note" style={{ fontSize: 10, opacity: .6, lineHeight: 1.4, marginTop: 8 }}>
        Paint where this can be heard. Strength paints partial coverage — quieter there.
        Opacity, in the Layers panel, sets the whole bed's level.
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
  { key: "timeOfDay", label: "Time",    opts: [["dawn", "Dawn"], ["day", "Day"], ["dusk", "Dusk"], ["night", "Night"]] },
  { key: "weather",   label: "Weather", opts: [["clear", "Clear"], ["cloudy", "Cloudy"], ["rain", "Rain"], ["snow", "Snow"]] },
  { key: "waterZone", label: "Water",   opts: [["above", "Above"], ["below", "Below"]] },
];

function PreviewContext({ A, onChange }) {
  const ctx = A.previewCtx || {};
  const set = (k, v) => { A.setPreviewContext({ [k]: v || null }); if (onChange) onChange(); };
  return (
    <div style={{ marginTop: 10 }}>
      <div className="opt-note" style={{ opacity: .7, textTransform: "uppercase", letterSpacing: ".08em", fontSize: 10 }}>
        Preview as
      </div>
      <div style={{ display: "flex", gap: 6, marginTop: 4 }}>
        {PREVIEW_CATS.map((c) => (
          <select key={c.key} className="inp sm" title={`Audition emitters as if it were ${c.label.toLowerCase()}: …`}
                  style={{ flex: 1, minWidth: 0 }}
                  value={ctx[c.key] || ""} onChange={(e) => set(c.key, e.target.value)}>
            <option value="">{c.label}: any</option>
            {c.opts.map(([v, lbl]) => <option key={v} value={v}>{lbl}</option>)}
          </select>
        ))}
      </div>
    </div>
  );
}

// Bake quality. The two dials cost completely different things and the UI says so, because
// the intuition "turn everything up" is wrong here: rays are paid in BAKE SECONDS and the
// artifact is byte-identical however many you cast, while probe density is paid in SHIPPED
// MEGABYTES, cubically, in a file the player downloads.
const QUALITY_ORDER = [
  ["draft",  "Draft",  "Fast, coarse — for checking a bake lands at all"],
  ["normal", "Normal", "The default balance"],
  ["high",   "High",   "4× the rays; finer probes"],
  ["ultra",  "Ultra",  "16× the rays and 6 bounces — slow, but the artifact stays sane"],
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
  const B = window.ALandEditor;
  const q = B.acousticQuality || "normal";
  const plan = B.planAcousticBake ? B.planAcousticBake(q) : null;
  // Persisted to the .aland by the bridge, so Compile Land bakes at this quality after a reload.
  const set = (k) => { if (B.setAcousticQuality) B.setAcousticQuality(k); else B.acousticQuality = k; if (onChange) onChange(); };
  return (
    <div style={{ marginTop: 10 }}>
      <div className="opt-note" style={{ opacity: .7, textTransform: "uppercase", letterSpacing: ".08em", fontSize: 10 }}>
        Bake quality
      </div>
      <div style={{ display: "flex", gap: 4, marginTop: 4 }}>
        {QUALITY_ORDER.map(([k, label, tip]) => (
          <button key={k} type="button" className={`btn sm ${q === k ? "active" : ""}`} title={tip}
                  style={{ flex: 1, minWidth: 0, justifyContent: "center", padding: "4px 2px", fontSize: 10 }}
                  onClick={() => set(k)}>{label}</button>
        ))}
      </div>
      {plan && (
        <div style={{ marginTop: 6, fontSize: 10, color: "var(--text-faint)", fontFamily: "var(--font-mono)", lineHeight: 1.5 }}>
          <div>{plan.rayCount} rays · {plan.maxBounces} bounces — bake time only</div>
          <div>{plan.nx}×{plan.ny}×{plan.nz} probes · {fmtBytes(plan.bytes)} shipped</div>
          <div>{plan.spacingX.toFixed(1)}m apart, {plan.spacingY.toFixed(1)}m vertically</div>
          {plan.estimateMs != null && <div>≈ {fmtDur(plan.estimateMs)} on this machine</div>}
        </div>
      )}
      {plan && plan.clampedXZ && (
        // Say the CONSEQUENCE first, in something the author can picture, then the reason.
        // The trap being surfaced is that probeSpacing is advisory — on a big world, asking
        // for finer spacing changes nothing, which otherwise reads as a broken setting.
        // Only the HORIZONTAL cap is worth a warning: vertical layers are coarse by design
        // (acoustics change far less with height than across ground), and mentioning both
        // produced a scary number that described nothing the author would ever paint.
        <div style={{ marginTop: 5, fontSize: 10, color: "#e8b04a", lineHeight: 1.45 }}>
          Caves or dips narrower than {Math.round(plan.spacingX)}m won’t be heard — this world
          is too wide to sample any finer without a huge download, so finer settings won’t
          change it.
        </div>
      )}
    </div>
  );
}

// One line per painted bed, saying whether it is audible and — when it is not — why.
// A silent region looks identical whether nothing is assigned to it, its playlist is empty,
// its clips have gone missing or you are simply standing outside it. Guessing between those
// is the whole of the "ambience doesn't work" experience, so name the cause instead.
function BedAudibility({ A }) {
  const beds = (A && A.describeBeds) ? A.describeBeds() : [];
  if (!beds.length) return null;
  return (
    <div style={{ marginTop: 8, paddingTop: 8, borderTop: "1px solid var(--border-soft)" }}>
      <div style={{ fontSize: 9.5, color: "var(--text-faint)", textTransform: "uppercase",
                    letterSpacing: ".06em", marginBottom: 4 }}>
        Ambience · {beds.length} bed{beds.length === 1 ? "" : "s"}
      </div>
      {beds.map(b => (
        <div key={b.id} style={{ display: "flex", alignItems: "baseline", gap: 6, fontSize: 10, lineHeight: 1.6 }}>
          <span style={{ width: 6, height: 6, borderRadius: 3, flex: "0 0 auto",
                         background: b.live ? "var(--good, #7fae8c)" : (b.why === "loading…" ? "var(--warn, #c9a86a)" : "var(--text-faint)") }} />
          <span style={{ flex: "0 1 auto", minWidth: 0, color: "var(--text-dim)",
                         whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>{b.name}</span>
          <span style={{ flex: 1, textAlign: "right", color: b.live ? "var(--text-dim)" : "var(--text-faint)",
                         fontFamily: "var(--font-mono)", whiteSpace: "nowrap" }}>
            {b.why ? b.why : (b.coverage != null ? `audible · ${Math.round(b.coverage * 100)}%` : "audible")}
          </span>
        </div>
      ))}
    </div>
  );
}

function ListenBody() {
  const B = window.ALandEditor;
  const [, force] = React.useReducer((x) => x + 1, 0);
  const [bakeProg, setBakeProg] = useState(0);   // 0 = idle, else 0..1
  React.useEffect(() => { const id = setInterval(force, 500); return () => clearInterval(id); }, []);
  const A = B && B.audition;
  if (!A) return null;
  const d = A.describe();
  const hasBake = !!(B._acousticBake && B._acousticBake.result);
  const stale = !!(B._acousticBakeStale && B._acousticBakeStale());
  const toggle = () => { (A.active ? Promise.resolve(A.stop()) : A.start()).then(force); };
  const bake = () => {
    if (bakeProg) return;
    setBakeProg(0.01);
    B.generateAcousticBake(null, (frac) => setBakeProg(Math.max(0.01, Math.min(1, frac))))
      .then(() => setBakeProg(0), () => setBakeProg(0));
  };
  // A failed bake used to look identical to a bake never attempted. Show the reason.
  const bakeErr = B._acousticBakeError || null;
  const status = A.state === "error" ? (A.error || "audio unavailable")
    : A.active ? `${d.voices} playing · ${d.baked ? "baked acoustics" : "distance only"}`
    : hasBake ? "ready · bake loaded"
    : bakeErr ? `bake failed — ${bakeErr}`
    : "no acoustic bake — distance preview only";
  return (
    <div style={{ padding: "4px 8px 8px" }}>
      <button type="button" className={`btn sm ${A.active ? "active" : ""}`}
              title="Hear the world from the editor camera — echo-engine's real spatializer (HRTF + baked reverb/occlusion)"
              style={{ width: "100%", justifyContent: "center" }}
              onClick={toggle}>
        {A.active ? "■ Stop listening" : "▶ Listen"}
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
              title="Voxelize the world + cast the acoustic probe rays (runs in a worker; feeds reverb/occlusion here and in soundscape.json)"
              style={{ marginTop: 8, width: "100%", justifyContent: "center", opacity: bakeProg ? 0.7 : 1 }}
              onClick={bake}>
        {bakeProg ? `Baking… ${Math.round(bakeProg * 100)}%` : (hasBake ? (stale ? "Re-bake acoustics (stale)" : "Re-bake acoustics") : "Bake acoustics")}
      </button>
    </div>
  );
}

// The section-head chip for ListenBody: the world has drifted from what the last probe bake saw.
function ListenStaleChip() {
  const B = window.ALandEditor;
  const [, force] = React.useReducer((x) => x + 1, 0);
  React.useEffect(() => { const id = setInterval(force, 500); return () => clearInterval(id); }, []);
  if (!(B && B._acousticBakeStale && B._acousticBakeStale())) return null;
  return <span className="prop-chip warn" title="Terrain/objects/materials changed since the last acoustic bake">bake stale</span>;
}

// Raise / Lower popover (from the ⋯ menu): shifts the active terrain layer by N metres, but only
// where that layer has drawn something (B.beginLayerOffset reads that once). "Cutoff"
// (the bridge's toleranceM) says how little movement counts as nothing; Feather ramps the shift in from the drawing's edge. Live while dragging; one
// op per session. Click away keeps it, Escape / Cancel takes it back.
function LayerOffsetPopover({ anchor, onClose }) {
  const B = window.ALandEditor;
  const TOL0 = 0.01, FEATHER0 = 0;
  const [info] = useState(() => {
    const a = B && B.layers && B.layers.getActiveLayer ? B.layers.getActiveLayer() : null;
    if (!a || !B.beginLayerOffset) return { error: "select a terrain layer" };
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
        <span style={{ fontSize: 11, fontWeight: 600 }}>Raise / Lower</span>
        <span style={{ flex: 1 }} />
        <InfoTip>
          Moves this layer up or down, only where it has something drawn — e.g. sink an imported
          heightmap that came in too high. Cutoff: places this layer moved the ground by less
          than this don't count (raise it to trim soft brush edges). Feather: blends the shift in from
          the edge over this distance. Imports always count whole. Click away to keep, Esc to
          cancel. One undo step; layer opacity still scales it.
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
            Nothing on this layer moved more than the cutoff.
          </div>
        )}
        <div style={{ height: 8 }} />
        <div style={{ display: "flex", gap: 6, justifyContent: "flex-end" }}>
          <button className="btn" onClick={() => finish(false)}>Cancel</button>
          <button className="btn primary" onClick={() => finish(true)}>Done</button>
        </div>
      </> : (
        <div style={{ fontSize: 11, color: "var(--text-dim)" }}>
          {info.empty ? "Nothing is drawn on this layer yet." : "Can't raise/lower: " + info.error + "."}
        </div>
      )}
    </div>
  );
}

// The layer panel's "⋯" operations menu. Groups the per-layer terrain ops under one
// dropdown: Smooth/Raise-Lower/Clear MODIFY the active layer (disabled unless a content layer
// is selected); Erosion bake (below the divider) GENERATES a new layer. Terrain chunk only.
// Reuses the menubar's .dropdown/.row/.sep styling. Click-outside closes it. Raise / Lower
// opens its popover in the menu's place, anchored to the same ⋯ button.
function LayerOpsMenu({ isContent, onAction }) {
  const [open, setOpen] = useState(false);
  const [offset, setOffset] = useState(false);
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
    else onAction && onAction(id);
  };
  const Row = ({ id, label, enabled = true, soon }) => (
    <div className={`row ${enabled ? "" : "disabled"}`}
         onClick={enabled ? () => pick(id) : undefined}>
      <span className="check" />
      <span className="label">{label}{soon && <span style={{ opacity: 0.55, marginLeft: 6 }}>soon</span>}</span>
    </div>
  );
  return (
    <div className="layer-ops" ref={ref} style={{ position: "relative" }}>
      <button className={`iconbtn ${open || offset ? "active" : ""}`} title="Layer operations…"
              onClick={() => { if (offset) setOffset(false); else setOpen(o => !o); }}><I.More /></button>
      {offset && <LayerOffsetPopover anchor={ref} onClose={() => setOffset(false)} />}
      {open && (
        <div className="dropdown" style={{ right: 0, left: "auto", minWidth: 180 }}
             onMouseDown={(e) => e.stopPropagation()}>
          <Row id="openSmooth" label="Smooth…" enabled={isContent} />
          <Row id="openOffset" label="Raise / Lower…" enabled={isContent} />
          <Row id="clearLayer" label="Clear" enabled={isContent} />
          <div className="sep" />
          <Row id="openErosion" label="Erosion bake…" />
          <Row id="addNoise" label="Noise layer" />
          <Row id="openShore" label="Shore bake…" />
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
  return (
    <div className={`prop-section ${folded ? "folded" : ""}`}>
      <div className="head" onClick={() => onToggle(id)}>
        <span>{label}</span>
        <span className="grow" />
        {aside}
        <span className="chev" style={{ transform: folded ? "rotate(-90deg)" : "rotate(0)" }}><I.Chev /></span>
      </div>
      {!folded && <div className="body">{children}</div>}
    </div>
  );
}

function RightPanel({ state, setState, onAction }) {
  const snap = useStore();
  const M = window.useMaskLib();               // re-render on mask edits + mask selection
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
                title="Show panel"><I.Chev dir="left" /></div>;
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
  const maskSel = window.selectedMaskId();
  const maskMode = !!maskSel || window.masksRootSelected();     // a mask, or the Masks root row
  const activeChunk = maskMode ? "mask" : (active ? chunkOf(active) : null);
  const isContent = !maskMode && !!active && active.kind !== "group";
  const showBlend = !!active && !active.root && activeChunk === "terrain" && isContent;
  // Masks gate where a layer applies, by the surface below — terrain layers, texture layers
  // (rock-on-slopes, snow-up-high), AND objects layers (scatter only on slopes / in valleys /
  // above the waterline). All route through MaskEditor.
  const showMask = showBlend || (!!active && !active.root && isContent && (activeChunk === "texture" || activeChunk === "objects"));
  // Picking a layer row always leaves the selected mask (even re-picking the active layer).
  const selectLayer = (id) => { if (maskMode && B.maskEdit) B.maskEdit.exit(); if (A.select) A.select(id); };
  // Folders in the masked chunks carry masks too: terrain/texture folders composite their
  // children and blend the result through the mask; an objects folder gates placement under it.
  const isMaskFolder = !maskMode && !!active && !active.root && active.kind === "group"
                       && (activeChunk === "terrain" || activeChunk === "texture" || activeChunk === "objects");
  const showOpacity = !maskMode && !!active && !active.root;

  // World workspace: the panel shrinks to a "Paint into" picker — only paintable terrain,
  // texture and ambience layers (plus the groups that hold them), no blend / opacity / add /
  // move, and no minimap (the whole map is already the canvas).
  if (state.workspace === "world") {
    const WP = B && B.worldPainter;
    const worldMask = WP && WP.target ? WP.target() : null;
    const stackFind = (id) => (B && B.layers && B.layers._stack) ? B.layers._stack.find(id) : null;
    const canPaint = (l) => !!(WP && WP.isPaintable(stackFind(l.id)));
    const holds = {};   // group id → true when a paintable layer sits somewhere under it
    layers.forEach(l => {
      if (!canPaint(l)) return;
      let p = l.parentId, g = 0;
      while (p && g++ < 64) { holds[p] = true; p = byId[p] ? byId[p].parentId : null; }
    });
    return (
      <div className="rightpanel">
        <div className="world-paint-into-hd">Paint into</div>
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
        <div className="world-paint-into-note">Pick the layer or mask to paint. Only paintable layers are listed.</div>
      </div>
    );
  }

  // The layer-properties pane, in order: [id, label, body, head chip]. Ids key the folds, so
  // they are per-section and shared across layers (fold Mask once, it stays folded).
  const props = maskSel ? window.maskPropSections(maskSel) : [];
  if (activeChunk === "water") props.push(["water", "Water solve", <WaterSolveRow />]);
  if (activeChunk === "lighting") {
    props.push(["lightBake", "Lighting bake", <LightingBakeRow />]);
    props.push(["sun", "Sun", <SunRow />]);
    props.push(["sunShadow", "Sun shadows", <SunShadowRow />]);
  }
  if (activeChunk === "navmesh") props.push(["navmesh", "Navmesh", <NavmeshBakeRow />]);
  if (activeChunk === "paths") props.push(["roadFit", "Road fit", <RoadFitRow onAction={onAction} />]);
  // The live noise generator sits right above the mask that gates where it lands. Only while
  // the layer holds a live (unflattened) spec — flattened, it is plain baked height.
  if (activeChunk === "terrain" && isContent && B && B.getNoiseSpec && B.getNoiseSpec(activeId))
    props.push(["noise", "Noise", <NoiseEditor layerId={activeId} />]);
  // Masks gate where a layer applies by the surface below: terrain, texture (rock-on-slopes,
  // snow-up-high) and objects (scatter only on slopes / in valleys / above the waterline).
  if (isMaskFolder && activeChunk !== "objects") {
    const iso = window.ALand.runtime.layers.groupIsolates(active);
    props.push(["folder", "Folder", (
      <div className="mask-editor">
        <div className="mask-head">
          <select className="mask-type" value={active.compose || "pass"}
                  onChange={(e) => A.setCompose && A.setCompose(activeId, e.target.value)}>
            <option value="pass">Pass through</option>
            <option value="isolate">Isolate</option>
          </select>
          <InfoTip>Pass through: the folder's layers blend straight onto what is below, one by one (the folder only
            scales their opacity). Isolate: they combine with each other first, and the result blends in through the
            folder's opacity and masks. A folder with a mask always isolates.</InfoTip>
        </div>
        {iso && (active.compose || "pass") === "pass" && (
          <div style={{ fontSize: 9.5, color: "var(--text-faint)", padding: "0 8px" }}>Isolating — it has a mask.</div>
        )}
      </div>
    )]);
  }
  // ONE mask concept: a layer or folder links a mask from the Masks section. (The old per-layer
  // height/slope rule is now a live step inside a mask — mask-store migrateLayerRules.)
  if (showMask || isMaskFolder) props.push(["maskRef", "Mask", <MaskSlot layer={active} />]);
  // A bed's playlist is a property of the LAYER (the region), not of the brush painting it.
  if (active && active.kind === "bed") props.push(["bed", "Plays", <BedInspector />]);
  // Listen + the acoustic bake belong to BOTH sound chunks: ambience beds ride the same engine
  // and probe field, and are exactly what you want to walk around inside while painting.
  if (activeChunk === "sound" || activeChunk === "bed")
    props.push(["listen", "Listen & acoustics", <ListenBody />, <ListenStaleChip />]);

  return (
    <div className="rightpanel" ref={panelRef}>
      {state.showMinimap && <MiniMap inline />}

      {tab === "assets" && <AssetBrowser />}

      {tab === "layers" && <>
      <div className="layer-toolbar">
        <div className="toolbar-top">
          {showBlend ? (
            <select className="blend" value={active.blend || "add"}
                    onChange={(e) => A.setBlend && A.setBlend(activeId, e.target.value)} title="Blend mode">
              {Object.keys(BLEND_LABEL).map(k => <option key={k} value={k}>{BLEND_LABEL[k]}</option>)}
            </select>
          ) : <div className="blend-spacer" />}
          <div className="grow" />
          {maskMode ? <>
            {/* The Masks chunk: the same buttons, acting on the mask library. */}
            <button className="iconbtn" title="New mask folder" onClick={() => M && M.createFolder("Folder")}><I.Folder /></button>
            {maskSel && <button className="iconbtn" title="Duplicate mask"
                    onClick={() => { const d = M && M.duplicate(maskSel); if (d) B.maskEdit.enter(d.id); }}><I.Copy /></button>}
            <button className="iconbtn" title="New mask"
                    onClick={() => { const cur = M && M.get(maskSel); const m = M && M.create({ folder: cur ? cur.folder : null }); if (m) B.maskEdit.enter(m.id); }}><I.Plus /></button>
          </> : <>
          <button className="iconbtn" title="Move up" onClick={() => A.move && A.move(activeId, -1)}><I.Chev dir="up" /></button>
          <button className="iconbtn" title="Move down" onClick={() => A.move && A.move(activeId, 1)}><I.Chev dir="down" /></button>
          <button className="iconbtn" title="New subgroup (under this chunk)" onClick={() => A.addGroup && A.addGroup()}><I.Folder /></button>
          <button className="iconbtn" title="Duplicate" onClick={() => A.duplicate && A.duplicate(activeId)}><I.Copy /></button>
          {activeChunk === "terrain" && (
            <LayerOpsMenu isContent={isContent} onAction={onAction} />
          )}
          <button className="iconbtn" title="New layer" onClick={() => A.addLayer && A.addLayer()}><I.Plus /></button>
          </>}
        </div>
        {showOpacity && (
          <Slider label="Opacity"
                  value={Math.round((active.opacity != null ? active.opacity : 1) * 100)}
                  min={0} max={100} unit="%"
                  onChange={(v) => A.setOpacity && A.setOpacity(activeId, v / 100)} />
        )}
      </div>

      <div className="layer-list" style={(props.length > 0 && propsMode === "max") ? { display: "none" } : undefined}>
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
             title="Drag to resize · double-click to reset">
          <span className="grip"><I.Grip /></span>
          <span className="lbl">Properties</span>
          <span className="grow" />
          <button className="iconbtn" title={propsMode === "max" ? "Back to split (show the layer list)" : "Fill the panel with properties"}
                  onClick={() => setPropsMode(propsMode === "max" ? "split" : "max")}>
            {propsMode === "max" ? <I.FullscreenExit /> : <I.Fullscreen />}
          </button>
          <button className="iconbtn" title={propsMode === "hidden" ? "Show properties" : "Hide properties"}
                  onClick={() => setPropsMode(propsMode === "hidden" ? "split" : "hidden")}>
            <I.Chev dir={propsMode === "hidden" ? "up" : "down"} />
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

window.RightPanel = RightPanel;
