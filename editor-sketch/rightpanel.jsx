/* Right panel — Layers (store-driven). Reads window.ALandEditor.layers via useStore
   (defined in app.jsx) and drives every control through real store actions.

   Root chunk groups (Terrain/Texture/Objects) are structural: fixed icon, locked name,
   not deletable. Subgroups nest under a chunk. Blend modes apply to terrain only. */

const BLEND_LABEL = {
  normal: "Normal", add: "Add", subtract: "Subtract",
  multiply: "Multiply", divide: "Divide", max: "Max", min: "Min",
};
const CHUNK_ICON = { terrain: "Mountain", texture: "Paint", objects: "Tree" };

function LayerThumb({ layer }) {
  if (layer.kind === "terrain") {
    return <div className="thumb" style={{
      background: "linear-gradient(135deg, #0e1418 0%, #5a6f80 60%, #c4d4e0 100%)"
    }} />;
  }
  if (layer.kind === "texture") {
    const ch = layer.texture && layer.texture.channel;
    const map = { r: "linear-gradient(135deg,#4a4a48,#8a8580)", g: "linear-gradient(135deg,#8a7a5a,#c4b894)",
                  b: "linear-gradient(135deg,#3a5a3a,#6b8a4a)", a: "linear-gradient(135deg,#5a4a3a,#8a6f4a)" };
    return <div className="thumb" style={{ background: map[ch] || "linear-gradient(135deg,#3a5a3a,#6b8a4a)" }} />;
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
  if (layer.kind === "terrain") return `Terrain · ${BLEND_LABEL[layer.blend] || "Normal"} · ${op}%`;
  if (layer.kind === "texture") {
    const mode = (layer.texture && layer.texture.mode === "program") ? "Program" : "Paint";
    return `${mode} · ${op}%`;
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

// One row (content layer or group header). The icon doubles as the drag handle.
function StackNode({ node, depth, active, isGroup, chunk, onSelect, onToggleVis, onToggleCollapse,
                     onRename, onDelete, onDragStart, onDrop }) {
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

      <span className="handle" draggable title="Drag to reorder"
            onDragStart={(e) => { e.stopPropagation(); onDragStart(node.id); }}
            onClick={(e) => e.stopPropagation()}>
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

function RightPanel({ state, setState, onAction }) {
  const snap = useStore();
  const dragId = useRef(null);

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
  const showOpacity = !!active && !active.root;

  return (
    <div className="rightpanel">
      {state.showMinimap && <MiniMap inline />}
      <div className="panel-tabs">
        <button className="ptab active"><I.Layers /><span>Layers</span></button>
        <button className="ptab"><I.Folder /><span>Assets</span></button>
        <button className="ptab"><I.Cog /><span>Inspector</span></button>
        <button className="add" title="Dock more panels…"><I.Plus /></button>
      </div>

      <div className="layer-toolbar">
        {showBlend ? (
          <select className="blend" value={active.blend || "normal"}
                  onChange={(e) => A.setBlend && A.setBlend(activeId, e.target.value)} title="Blend mode">
            {Object.keys(BLEND_LABEL).map(k => <option key={k} value={k}>{BLEND_LABEL[k]}</option>)}
          </select>
        ) : <div className="blend-spacer" />}
        {showOpacity && (
          <label className="opacity" title="Opacity">
            <span>Op</span>
            <input type="range" min="0" max="100"
                   value={Math.round((active.opacity != null ? active.opacity : 1) * 100)}
                   onChange={(e) => A.setOpacity && A.setOpacity(activeId, e.target.value / 100)} />
            <span className="pct">{Math.round((active.opacity != null ? active.opacity : 1) * 100)}%</span>
          </label>
        )}
        <div className="grow" />
        <button className="iconbtn" title="Move up" onClick={() => A.move && A.move(activeId, -1)}><I.Chev dir="up" /></button>
        <button className="iconbtn" title="Move down" onClick={() => A.move && A.move(activeId, 1)}><I.Chev dir="down" /></button>
        <button className="iconbtn" title="New subgroup (under this chunk)" onClick={() => A.addGroup && A.addGroup()}><I.Folder /></button>
        <button className="iconbtn" title="Duplicate" onClick={() => A.duplicate && A.duplicate(activeId)}><I.Copy /></button>
        <button className="iconbtn" title="New layer" onClick={() => A.addLayer && A.addLayer()}><I.Plus /></button>
      </div>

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
                            onDrop={(id) => { if (dragId.current && dragId.current !== id) A.moveBefore && A.moveBefore(dragId.current, id); dragId.current = null; }} />;
        })}
      </div>
    </div>
  );
}

window.RightPanel = RightPanel;
