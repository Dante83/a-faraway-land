/* Viewport — 3D canvas placeholder with overlays + resize handles */

function TerrainPreview() {
  // Fills the viewport via SVG viewBox; coordinates are world-space.
  const W = 1200, H = 700;
  const cx = W / 2, cy = H / 2 + 30;
  const contours = [];
  for (let i = 0; i < 7; i++) {
    const r = 60 + i * 38;
    const rx = r * 1.4;
    const ry = r * 0.55;
    contours.push(
      <ellipse key={i} cx={cx + (i % 3 - 1) * 14} cy={cy - i * 10}
               rx={rx} ry={ry}
               fill="none"
               stroke="rgba(170, 200, 230, 0.18)"
               strokeWidth="1" />
    );
  }
  contours.push(
    <path key="peak"
          d={`M ${cx - 30} ${cy - 90} L ${cx} ${cy - 130} L ${cx + 30} ${cy - 90}`}
          fill="none" stroke="rgba(180, 210, 240, 0.5)" strokeWidth="1.2" />
  );
  const objs = [];
  const rng = (s) => { let x = s; return () => (x = (x * 9301 + 49297) % 233280) / 233280; };
  const r = rng(42);
  for (let i = 0; i < 32; i++) {
    const a = r() * Math.PI * 2;
    const rad = 80 + r() * 300;
    const x = cx + Math.cos(a) * rad * 1.6;
    const y = cy + Math.sin(a) * rad * 0.5 - r() * 30;
    objs.push(<circle key={i} cx={x} cy={y} r={2} fill="rgba(127, 174, 140, 0.7)" />);
  }
  const grid = [];
  for (let i = -10; i <= 10; i++) {
    grid.push(<line key={"gy" + i}
                    x1={0} y1={cy + i * 22}
                    x2={W} y2={cy + i * 22}
                    stroke="rgba(150,170,200,0.04)" strokeWidth="1" />);
  }
  for (let i = -12; i <= 12; i++) {
    const x = cx + i * 60;
    grid.push(<line key={"gx" + i}
                    x1={x} y1={cy - 220}
                    x2={x - i * 12} y2={cy + 220}
                    stroke="rgba(150,170,200,0.04)" strokeWidth="1" />);
  }
  return (
    <svg className="terrain" width="100%" height="100%" viewBox={`0 0 ${W} ${H}`} preserveAspectRatio="xMidYMid slice">
      <defs>
        <radialGradient id="vignette" cx="50%" cy="50%" r="70%">
          <stop offset="60%" stopColor="rgba(0,0,0,0)"/>
          <stop offset="100%" stopColor="rgba(0,0,0,0.45)"/>
        </radialGradient>
      </defs>
      {grid}
      {contours}
      {objs}
      <rect width={W} height={H} fill="url(#vignette)" />
    </svg>
  );
}

function AxisGizmo() {
  return (
    <svg className="axis-gizmo" viewBox="0 0 64 64">
      {/* iso axes */}
      <g transform="translate(32 38)">
        <line x1="0" y1="0" x2="20" y2="-12" stroke="#c47a72" strokeWidth="2" strokeLinecap="round"/>
        <line x1="0" y1="0" x2="-20" y2="-12" stroke="#7fae8c" strokeWidth="2" strokeLinecap="round"/>
        <line x1="0" y1="0" x2="0" y2="-22" stroke="#6f8aa6" strokeWidth="2" strokeLinecap="round"/>
        <circle cx="20" cy="-12" r="6" fill="#c47a72"/>
        <circle cx="-20" cy="-12" r="6" fill="#7fae8c"/>
        <circle cx="0" cy="-22" r="6" fill="#6f8aa6"/>
        <text x="20" y="-9" textAnchor="middle" fontSize="7" fill="#fff" fontFamily="Geist Mono, monospace" fontWeight="600">X</text>
        <text x="-20" y="-9" textAnchor="middle" fontSize="7" fill="#fff" fontFamily="Geist Mono, monospace" fontWeight="600">Y</text>
        <text x="0" y="-19" textAnchor="middle" fontSize="7" fill="#fff" fontFamily="Geist Mono, monospace" fontWeight="600">Z</text>
      </g>
    </svg>
  );
}

function NavWidget({ state, setState }) {
  const set = (m) => setState(s => ({ ...s, navMode: m }));
  return (
    <div className="overlay nav-widget panel-mini">
      <button className={`nw-btn ${state.navMode === "orbit" ? "active" : ""}`} title="Orbit (Q)" onClick={() => set("orbit")}><I.Orbit /></button>
      <button className={`nw-btn ${state.navMode === "pan" ? "active" : ""}`}   title="Pan (W)"   onClick={() => set("pan")}><I.Pan /></button>
      <button className={`nw-btn ${state.navMode === "zoom" ? "active" : ""}`}  title="Zoom (E)"  onClick={() => set("zoom")}><I.Zoom /></button>
      <div className="sep" />
      <button className="nw-btn" title="Frame Selection (F)"><I.Frame /></button>
      <button className="nw-btn" title="Camera Bookmarks"><I.Camera /></button>
    </div>
  );
}

function MiniMap({ inline }) {
  return (
    <div className={`minimap ${inline ? "inline" : "overlay panel-mini"}`}>
      <div className="label"><span>PREVIEW</span><span>2048 · 2048</span></div>
      <div className="mm-canvas">
        <div className="frust" />
      </div>
      {inline && (
        <div className="mm-foot">
          <button className="mm-btn active" title="Top-down">Top</button>
          <button className="mm-btn" title="Side">Side</button>
          <button className="mm-btn" title="Iso">Iso</button>
          <span className="grow" />
          <button className="mm-btn icon" title="Fit"><I.Frame /></button>
          <button className="mm-btn icon" title="Refresh"><I.Refresh /></button>
        </div>
      )}
    </div>
  );
}

function ViewportToolStrip({ state, setState }) {
  return (
    <div className="overlay viewport-tools">
      <button className="vt panel-mini" title="View mode">
        <I.Eye />
        <span>Solid <span className="v">+</span> Wire</span>
      </button>
      <button className="vt panel-mini" title="Snap">
        <I.Snap />
        <span>Snap: <span className="v">1m</span></span>
      </button>
      <button className="vt panel-mini" title="Camera"><I.Camera /><span>Persp · 50mm</span></button>
    </div>
  );
}

function CoordsHud({ pos }) {
  // pos is in world-space meters (mocked from cursor)
  const fmt = (n) => (n >= 0 ? "+" : "-") + Math.abs(n).toFixed(2).padStart(7, "0");
  return (
    <div className="overlay coords-hud panel-mini">
      <div className="grp"><span className="ax">X</span><span className="v x">{fmt(pos.x)}</span><span className="unit">m</span></div>
      <div className="grp"><span className="ax">Y</span><span className="v y">{fmt(pos.y)}</span><span className="unit">m</span></div>
      <div className="grp"><span className="ax">Z</span><span className="v z">{fmt(pos.z)}</span><span className="unit">m</span></div>
    </div>
  );
}

function Viewport({ state, setState, onAction }) {
  const stageRef = useRef(null);
  const [cursorPos, setCursorPos] = useState(null);
  const [worldPos, setWorldPos] = useState({ x: 0, y: 0, z: 0 });

  const onMove = (e) => {
    const r = e.currentTarget.getBoundingClientRect();
    const cx = e.clientX - r.left;
    const cy = e.clientY - r.top;
    setCursorPos({ x: cx, y: cy });
    // mock world-space mapping: viewport center = origin, 1px = 0.05m
    setWorldPos({
      x: (cx - r.width / 2) * 0.05,
      y: (r.height / 2 - cy) * 0.05,
      z: 0,
    });
  };
  const onLeave = () => { setCursorPos(null); };

  const brushSize = (state.toolValues[state.tool] && state.toolValues[state.tool].size) || 80;
  const isBrushy = !!TOOL_OPTS[state.tool]?.fields?.includes("size");

  return (
    <div className="viewport" ref={stageRef} onMouseMove={onMove} onMouseLeave={onLeave}>
      <TerrainPreview />

      {state.showCursor && isBrushy && cursorPos && (
        <div className="brush-cursor"
             style={{ left: cursorPos.x, top: cursorPos.y, width: brushSize, height: brushSize }} />
      )}

      <CoordsHud pos={worldPos} />
      <ViewportToolStrip state={state} setState={setState} />
      {state.showAxis && <AxisGizmo />}
      <NavWidget state={state} setState={setState} />

      <div className="viewport-status">
        <div className="chip panel-mini">RES <span className="v">2048²</span></div>
        <div className="chip panel-mini">HEIGHT <span className="v">512m</span></div>
        <div className="chip panel-mini">VERTS <span className="v">4.2M</span></div>
      </div>
    </div>
  );
}

window.Viewport = Viewport;
window.MiniMap = MiniMap;
