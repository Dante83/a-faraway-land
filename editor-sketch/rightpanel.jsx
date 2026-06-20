/* Right panel — Layers (store-driven). Reads window.ALandEditor.layers via useStore
   (defined in app.jsx) and drives every control through real store actions.

   Root chunk groups (Terrain/Texture/Objects) are structural: fixed icon, locked name,
   not deletable. Subgroups nest under a chunk. Blend modes apply to terrain only. */

const BLEND_LABEL = {
  add: "Add", replace: "Replace", raise: "Raise only", lower: "Lower only",
};
const CHUNK_ICON = { terrain: "Mountain", texture: "Paint", objects: "Tree" };

function LayerThumb({ layer }) {
  if (layer.kind === "terrain") {
    return <div className="thumb" style={{
      background: "linear-gradient(135deg, #0e1418 0%, #5a6f80 60%, #c4d4e0 100%)"
    }} />;
  }
  if (layer.kind === "texture") {
    const mat = layer.texture && layer.texture.materialId;
    const map = { rock: "linear-gradient(135deg,#4a4a48,#8a8580)", grass: "linear-gradient(135deg,#3a5a3a,#6b8a4a)",
                  dirt: "linear-gradient(135deg,#8a7a5a,#c4b894)", sand: "linear-gradient(135deg,#5a4a3a,#8a6f4a)" };
    return <div className="thumb" style={{ background: map[mat] || "linear-gradient(135deg,#3a5a3a,#6b8a4a)" }} />;
  }
  if (layer.kind === "objects") {
    return (
      <div className="thumb" style={{ background: "#1d1f24" }}>
        <svg width="22" height="22" viewBox="0 0 16 16" style={{ color: "#7fae8c" }}><I.Tree /></svg>
      </div>
    );
  }
  return <div className="thumb" />;
}

function layerSubtitle(layer) {
  const op = Math.round((layer.opacity != null ? layer.opacity : 1) * 100);
  if (layer.kind === "terrain") {
    const mt = layer.mask && layer.mask.type;
    const MK = { height: "⛰ mask", slope: "◣ mask", aspect: "🧭 mask", curvature: "◡ mask" };
    const mk = MK[mt] ? ` · ${MK[mt]}` : "";
    return `Terrain · ${BLEND_LABEL[layer.blend] || "Add"} · ${op}%${mk}`;
  }
  if (layer.kind === "texture") {
    const mat = (layer.texture && layer.texture.materialId) || "no material";
    const src = layer.isBase ? " · base" : (layer.texture && layer.texture.fill ? " · auto" : "");
    const mt = layer.texture && layer.texture.mask && layer.texture.mask.type;
    const MK = { height: "⛰ mask", slope: "◣ mask", aspect: "🧭 mask", curvature: "◡ mask" };
    const mk = MK[mt] ? ` · ${MK[mt]}` : "";
    return `${mat} · ${op}%${src}${mk}`;
  }
  if (layer.kind === "objects") {
    const n = (layer.objects && layer.objects.instances && layer.objects.instances.length) || 0;
    return n ? `Scatter · ${n}` : "Scatter";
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
};

// 8-point compass label for an azimuth (0 = N, clockwise).
function compass(az) {
  const dirs = ["N", "NE", "E", "SE", "S", "SW", "W", "NW"];
  return dirs[Math.round((((az % 360) + 360) % 360) / 45) % 8];
}

// Procedural mask editor for a terrain layer: limit where the layer applies by the
// surface below — height, slope, the direction a slope faces (aspect), or concave/convex
// shape (curvature). Switching type away from "None" picks sensible defaults (store-side),
// so the mask does something visible the moment it's turned on.
function MaskEditor({ layer, onChange }) {
  // Terrain layers keep their mask at layer.mask; texture layers nest it under
  // layer.texture.mask. Read whichever this layer has — the controls are identical.
  const src = layer.mask || (layer.texture && layer.texture.mask);
  const m = (src && src.type) ? src : { type: "none", min: 0, max: 1, feather: 0, invert: false };
  const active = m.type && m.type !== "none";
  const isAspect = m.type === "aspect";
  const cfg = MASK_UI[m.type];

  return (
    <div className={`mask-editor ${active ? "on" : ""}`}>
      <div className="mask-head">
        <span className="mask-label" title="Limit where this layer applies, by the surface below">Mask</span>
        <select className="mask-type" value={m.type || "none"} onChange={(e) => onChange({ type: e.target.value })}>
          <option value="none">None</option>
          <option value="height">Height</option>
          <option value="slope">Slope</option>
          <option value="aspect">Aspect</option>
          <option value="curvature">Curvature</option>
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

      {active && !isAspect && cfg && (
        <>
          <Slider label="Min" value={cfg.toUI(m.min)} min={cfg.lo} max={cfg.hi} unit={cfg.unit}
                  onChange={(v) => onChange({ min: Math.min(cfg.fromUI(v), m.max) })} />
          <Slider label="Max" value={cfg.toUI(m.max)} min={cfg.lo} max={cfg.hi} unit={cfg.unit}
                  onChange={(v) => onChange({ max: Math.max(cfg.fromUI(v), m.min) })} />
          <Slider label="Feather" value={cfg.ftoUI(m.feather)} min={cfg.flo} max={cfg.fhi} unit={cfg.unit}
                  onChange={(v) => onChange({ feather: cfg.ffromUI(v) })} />
        </>
      )}
    </div>
  );
}

// One row (content layer or group header). The icon doubles as the drag handle.
function StackNode({ node, depth, active, isGroup, chunk, onSelect, onToggleVis, onToggleCollapse,
                     onRename, onDelete, onDragStart, onDrop, onOpenMaterial }) {
  const pad = 6 + depth * 14;
  const rootIcon = (isGroup && node.root) ? I[CHUNK_ICON[chunk]] || I.Folder : null;

  return (
    <div className={`stack-node ${isGroup ? "is-group" : "is-layer"} ${active ? "active" : ""} ${node.root ? "is-root" : ""}`}
         style={{ paddingLeft: pad }}
         onClick={() => onSelect(node.id)}
         onDragOver={(e) => { e.preventDefault(); }}
         onDrop={(e) => { e.preventDefault(); onDrop(node.id); }}>
      {isGroup ? (
        <span className="chev" onClick={(e) => { e.stopPropagation(); onToggleCollapse(node.id); }}
              style={{ transform: node.collapsed ? "rotate(-90deg)" : "rotate(0)" }}><I.Chev /></span>
      ) : (
        <button className={`vis ${node.visible ? "" : "off"}`}
                onClick={(e) => { e.stopPropagation(); onToggleVis(node.id); }}>
          {node.visible ? <I.Eye /> : <I.EyeOff />}
        </button>
      )}

      <span className="handle" draggable title={node.kind === "texture" ? "Drag to reorder · double-click to pick material" : "Drag to reorder"}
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

      {!node.root && (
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

function RightPanel({ state, setState, onAction }) {
  const snap = useStore();
  const dragId = useRef(null);
  const [tab, setTab] = useState("layers"); // "layers" | "assets"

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

  const activeChunk = active ? chunkOf(active) : null;
  const isContent = !!active && active.kind !== "group";
  const showBlend = !!active && !active.root && activeChunk === "terrain" && isContent;
  // Masks gate where a layer applies, by the surface below — useful for terrain layers
  // AND texture layers (rock-on-slopes, snow-up-high). Both route through MaskEditor.
  const showMask = showBlend || (!!active && !active.root && activeChunk === "texture" && isContent);
  const showOpacity = !!active && !active.root;

  return (
    <div className="rightpanel">
      {state.showMinimap && <MiniMap inline />}
      <div className="panel-tabs">
        <button className={`ptab ${tab === "layers" ? "active" : ""}`} onClick={() => setTab("layers")}><I.Layers /><span>Layers</span></button>
        <button className={`ptab ${tab === "assets" ? "active" : ""}`} onClick={() => setTab("assets")}><I.Folder /><span>Assets</span></button>
        <button className="ptab"><I.Cog /><span>Inspector</span></button>
        <button className="add" title="Dock more panels…"><I.Plus /></button>
      </div>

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
          <button className="iconbtn" title="Move up" onClick={() => A.move && A.move(activeId, -1)}><I.Chev dir="up" /></button>
          <button className="iconbtn" title="Move down" onClick={() => A.move && A.move(activeId, 1)}><I.Chev dir="down" /></button>
          <button className="iconbtn" title="New subgroup (under this chunk)" onClick={() => A.addGroup && A.addGroup()}><I.Folder /></button>
          <button className="iconbtn" title="Duplicate" onClick={() => A.duplicate && A.duplicate(activeId)}><I.Copy /></button>
          <button className="iconbtn" title="New layer" onClick={() => A.addLayer && A.addLayer()}><I.Plus /></button>
        </div>
        {showOpacity && (
          <Slider label="Opacity"
                  value={Math.round((active.opacity != null ? active.opacity : 1) * 100)}
                  min={0} max={100} unit="%"
                  onChange={(v) => A.setOpacity && A.setOpacity(activeId, v / 100)} />
        )}
      </div>

      {showMask && <MaskEditor layer={active} onChange={(patch) => {
        // Call as a METHOD on A so `this` stays the store (a detached `fn(...)` loses it →
        // "this._stack is undefined"). setMask/setTextureMask both read this._stack.
        if (activeChunk === "texture") { if (A.setTextureMask) A.setTextureMask(activeId, patch); }
        else { if (A.setMask) A.setMask(activeId, patch); }
      }} />}

      <div className="layer-list">
        {layers.map(l => {
          if (hiddenByCollapse(l)) return null;
          const isGroup = l.kind === "group";
          return <StackNode key={l.id} node={l} depth={depthOf(l)} active={l.id === activeId}
                            isGroup={isGroup} chunk={chunkOf(l)}
                            onSelect={(id) => A.select && A.select(id)}
                            onToggleVis={(id) => A.toggleVisible && A.toggleVisible(id)}
                            onToggleCollapse={(id) => A.toggleCollapsed && A.toggleCollapsed(id)}
                            onRename={(id, n) => A.rename && A.rename(id, n)}
                            onDelete={(id) => A.deleteLayer && A.deleteLayer(id)}
                            onDragStart={(id) => { dragId.current = id; }}
                            onDrop={(id) => { if (dragId.current && dragId.current !== id) A.moveBefore && A.moveBefore(dragId.current, id); dragId.current = null; }}
                            onOpenMaterial={(id) => onAction && onAction("openMaterial", id)} />;
        })}
      </div>
      </>}
    </div>
  );
}

window.RightPanel = RightPanel;
