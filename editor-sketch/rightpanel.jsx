/* Right panel — Layers + tabs */

const LAYERS = [
  { id: "g1",   kind: "group",  name: "Terrain",   open: true },
  { id: "t1",   kind: "height", name: "Base Heightmap", parent: "g1", vis: true, blend: "Normal", op: 100, badge: "16-bit" },
  { id: "t2",   kind: "height", name: "Mountain Ridge", parent: "g1", vis: true, blend: "Add", op: 65, active: true },
  { id: "t3",   kind: "height", name: "Erosion Pass",   parent: "g1", vis: false, blend: "Mul.", op: 100 },

  { id: "g2",   kind: "group",  name: "Texture",   open: true },
  { id: "p1",   kind: "paint",  name: "Grass",          parent: "g2", vis: true,  blend: "Normal", op: 100, badge: "PBR" },
  { id: "p2",   kind: "paint",  name: "Rock — Slope",   parent: "g2", vis: true,  blend: "Slope", op: 80,  mask: true },
  { id: "p3",   kind: "paint",  name: "Sand — Low",     parent: "g2", vis: true,  blend: "Height", op: 60, mask: true },
  { id: "p4",   kind: "paint",  name: "Path — Manual",  parent: "g2", vis: true,  blend: "Normal", op: 90 },

  { id: "g3",   kind: "group",  name: "Objects",   open: true },
  { id: "o1",   kind: "scatter",name: "Pine Forest",    parent: "g3", vis: true,  op: 100, badge: "4.2k" },
  { id: "o2",   kind: "scatter",name: "Boulders",       parent: "g3", vis: true,  op: 100, badge: "180" },
  { id: "o3",   kind: "single", name: "Lookout Tower",  parent: "g3", vis: true,  op: 100, badge: "1" },
];

function LayerThumb({ layer }) {
  if (layer.kind === "height") {
    return (
      <div className="thumb" style={{
        background: "linear-gradient(135deg, #0e1418 0%, #5a6f80 60%, #c4d4e0 100%)"
      }} />
    );
  }
  if (layer.kind === "paint") {
    const map = {
      "Grass": "linear-gradient(135deg,#3a5a3a,#6b8a4a)",
      "Rock — Slope": "linear-gradient(135deg,#4a4a48,#8a8580)",
      "Sand — Low": "linear-gradient(135deg,#8a7a5a,#c4b894)",
      "Path — Manual": "linear-gradient(135deg,#5a4a3a,#8a6f4a)",
    };
    return <div className="thumb" style={{ background: map[layer.name] || "#444" }} />;
  }
  if (layer.kind === "scatter" || layer.kind === "single") {
    return (
      <div className="thumb" style={{ background: "#1d1f24" }}>
        <svg width="22" height="22" viewBox="0 0 16 16" style={{ color: "#7fae8c" }}>
          <I.Tree />
        </svg>
      </div>
    );
  }
  return <div className="thumb" />;
}

function LayerRow({ layer, indent, onSelect, onToggleVis }) {
  const opacity = layer.op ?? 100;
  return (
    <div className={`layer-row ${layer.active ? "active" : ""} ${indent ? "indent" : ""}`}
         onClick={() => onSelect(layer.id)}>
      <button className={`vis ${layer.vis ? "" : "off"}`}
              onClick={(e) => { e.stopPropagation(); onToggleVis(layer.id); }}>
        {layer.vis ? <I.Eye /> : <I.EyeOff />}
      </button>
      <LayerThumb layer={layer} />
      <div className="meta">
        <div className="name">{layer.name}{layer.mask ? "  •" : ""}</div>
        <div className="kind">{layer.kind === "height" ? `Height · ${layer.blend} · ${opacity}%` :
                                layer.kind === "paint" ? `${layer.blend} · ${opacity}%` :
                                layer.kind}</div>
      </div>
      {layer.badge && <div className="badge">{layer.badge}</div>}
    </div>
  );
}

function LayerGroup({ group, children, open, onToggle }) {
  return (
    <div className="layer-group">
      <div className="group-head" onClick={() => onToggle(group.id)}>
        <span style={{ transform: open ? "rotate(0)" : "rotate(-90deg)", display: "inline-flex" }}>
          <I.Chev />
        </span>
        <I.Folder />
        <span>{group.name}</span>
      </div>
      {open && children}
    </div>
  );
}

function RightPanel({ state, setState, onAction }) {
  const [openGroups, setOpenGroups] = useState({ g1: true, g2: true, g3: true });
  const [active, setActive] = useState("t2");
  const [vis, setVis] = useState(() => Object.fromEntries(LAYERS.map(l => [l.id, l.vis !== false])));

  if (!state.showRight) {
    return (
      <div className="collapse-strip" onClick={() => setState(s => ({ ...s, showRight: true }))} title="Show panel"><I.Chev dir="left" /></div>
    );
  }

  const grouped = useMemo(() => {
    const out = [];
    LAYERS.forEach(l => {
      if (l.kind === "group") out.push({ group: l, children: [] });
      else out[out.length - 1].children.push(l);
    });
    return out;
  }, []);

  const activeLayer = LAYERS.find(l => l.id === active);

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
        <div className="blend">
          <span>{activeLayer?.blend ?? "Normal"}</span>
          <span style={{ marginLeft: "auto", color: "var(--text-faint)" }}><I.Chev /></span>
        </div>
        <div className="opacity">
          <span>Op</span>
          <span className="pct">{activeLayer?.op ?? 100}%</span>
        </div>
        <div className="grow" />
        <button className="iconbtn" title="Add mask"><I.Mask2 /></button>
        <button className="iconbtn" title="New group"><I.Folder /></button>
        <button className="iconbtn" title="Duplicate"><I.Copy /></button>
        <button className="iconbtn" title="Delete"><I.Trash /></button>
        <button className="iconbtn" title="New layer" onClick={() => onAction("openImport")}><I.Plus /></button>
      </div>

      <div className="layer-list">
        {grouped.map(({ group, children }) => (
          <LayerGroup key={group.id}
                      group={group}
                      open={openGroups[group.id]}
                      onToggle={(id) => setOpenGroups(g => ({ ...g, [id]: !g[id] }))}>
            {children.map(l => (
              <LayerRow key={l.id}
                        layer={{ ...l, vis: vis[l.id], active: l.id === active }}
                        indent
                        onSelect={setActive}
                        onToggleVis={(id) => setVis(v => ({ ...v, [id]: !v[id] }))} />
            ))}
          </LayerGroup>
        ))}
      </div>
    </div>
  );
}

window.RightPanel = RightPanel;
window.LAYERS = LAYERS;
