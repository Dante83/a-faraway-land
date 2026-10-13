/* Viewport — real a-land terrain with overlays + resize handles */

// HUD chip formatters. stats = { tris, patches, worldSize:[w,h] } | null.
//⚠ Named apart from startpage.jsx's fmtWorld([w,h]): the sketch's files share ONE global scope,
//so the later definition silently replaced this one and the HUD read "undefined × undefined m".
function fmtStatsWorld(stats) {
  if (!stats || !stats.worldSize) return "—";
  return stats.worldSize[0] + "×" + stats.worldSize[1] + "m";
}
function fmtTris(stats) {
  if (!stats || !stats.tris) return "—";
  const t = stats.tris;
  if (t >= 1e6) return (t / 1e6).toFixed(1) + "M";
  if (t >= 1e3) return (t / 1e3).toFixed(0) + "K";
  return String(t);
}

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

// Live orientation gizmo. Polls the camera and projects the world axes into screen
// space so it spins with the view; each axis dot is a click-to-snap orthographic view
// (the same ones the numpad triggers). +X right, -X left, +Y top, -Y bottom, +Z front,
// -Z back — matching bridge.setAxisView.
function AxisGizmo() {
  const [q, setQ] = useState(null);
  useEffect(() => {
    let alive = true, t = 0;
    const tick = () => {
      const B = window.ALandEditor, cam = B && B.cameraEl && B.cameraEl.object3D;
      if (cam && window.THREE) {
        const wq = new THREE.Quaternion(); cam.getWorldQuaternion(wq);
        setQ(wq.invert());   // world → camera-local
      }
      if (alive) t = setTimeout(tick, 120);
    };
    tick();
    return () => { alive = false; clearTimeout(t); };
  }, []);

  const cx = 32, cy = 32, R = 19;
  // Project a world axis to camera-local; screen x→right, y→up, depth = local z (toward viewer).
  const proj = (x, y, z) => {
    if (!q || !window.THREE) return { sx: cx, sy: cy, d: 0 };
    const p = new THREE.Vector3(x, y, z).applyQuaternion(q);
    return { sx: cx + p.x * R, sy: cy - p.y * R, d: p.z };
  };
  const pts = [
    { k: "x+", c: "#c47a72", t: "X", p: proj(1, 0, 0) },
    { k: "x-", c: "#c47a72", t: "",  p: proj(-1, 0, 0), neg: true },
    { k: "y+", c: "#7fae8c", t: "Y", p: proj(0, 1, 0) },
    { k: "y-", c: "#7fae8c", t: "",  p: proj(0, -1, 0), neg: true },
    { k: "z+", c: "#6f8aa6", t: "Z", p: proj(0, 0, 1) },
    { k: "z-", c: "#6f8aa6", t: "",  p: proj(0, 0, -1), neg: true },
  ].sort((a, b) => a.p.d - b.p.d);   // far first so near dots draw on top

  // Pure orientation indicator — shows which way the camera faces; not clickable
  // (axis snapping was more confusing than helpful for a heightfield).
  return (
    <svg className="axis-gizmo" viewBox="0 0 64 64" style={{ pointerEvents: "none" }}>
      {pts.map(o => (
        <g key={o.k}>
          {!o.neg && <line x1={cx} y1={cy} x2={o.p.sx} y2={o.p.sy} stroke={o.c} strokeWidth="1.6" strokeLinecap="round" opacity={0.5 + o.p.d * 0.5} />}
          <circle cx={o.p.sx} cy={o.p.sy} r={o.neg ? 4 : 6}
                  fill={o.neg ? "none" : o.c} stroke={o.c} strokeWidth="1.4"
                  opacity={o.neg ? (0.45 + o.p.d * 0.4) : 1} />
          {o.t && <text x={o.p.sx} y={o.p.sy + 2.6} textAnchor="middle" fontSize="7"
                        fill="#fff" fontFamily="Geist Mono, monospace" fontWeight="600">{o.t}</text>}
        </g>
      ))}
    </svg>
  );
}

// Camera-shutter click for the snapshot button. One lazily-created element, rewound each
// press so rapid clicks retrigger instead of queueing. Playback can be refused (autoplay
// policy, missing file) — a silent shutter must never block the actual save.
let _shutterAudio = null;
function playShutter() {
  try {
    if (!_shutterAudio) { _shutterAudio = new Audio("/editor-sketch/sounds/photo.ogg"); _shutterAudio.volume = 0.6; }
    _shutterAudio.currentTime = 0;
    const p = _shutterAudio.play();
    if (p && p.catch) p.catch(() => {});
  } catch (e) { /* no sound is fine */ }
}

function NavWidget({ state, setState, onFullscreen, isFullscreen }) {
  const set = (m) => setState(s => ({ ...s, navMode: m }));
  const B = window.ALandEditor;
  const [shot, setShot] = useState(null);   // "ok" | "err" | null — brief snapshot feedback
  const snapshot = () => {
    if (!B || !B.saveSnapshot) return;
    playShutter();
    B.saveSnapshot().then((path) => {
      setShot("ok"); setTimeout(() => setShot(null), 1200);
      if (window.ALandNotify) window.ALandNotify({ title: "Snapshot saved", detail: path });
    }).catch((e) => {
      setShot("err"); setTimeout(() => setShot(null), 1600);
      if (window.ALandNotify) window.ALandNotify({ kind: "err", title: "Snapshot failed", detail: (e && e.message) || String(e) });
    });
  };
  return (
    <div className="overlay nav-widget panel-mini">
      <button className={`nw-btn ${state.navMode === "orbit" ? "active" : ""}`} title="Fly — right/middle-drag to look around (WASD/QE to move)" onClick={() => set("orbit")}><I.Fly /></button>
      <button className={`nw-btn ${state.navMode === "pan" ? "active" : ""}`}   title="Pan — right/middle-drag to slide along the view plane"   onClick={() => set("pan")}><I.Pan /></button>
      <button className={`nw-btn ${state.navMode === "zoom" ? "active" : ""}`}  title="Zoom — right/middle-drag to dolly along the view axis"  onClick={() => set("zoom")}><I.Zoom /></button>
      <div className="sep" />
      <button className={`nw-btn ${shot === "ok" ? "active" : ""}`} title="Save snapshot to disk" onClick={snapshot}><I.Camera /></button>
      <button className="nw-btn" title={isFullscreen ? "Exit full screen (Esc)" : "Full screen viewport"} onClick={onFullscreen}>
        {isFullscreen ? <I.FullscreenExit /> : <I.Fullscreen />}
      </button>
    </div>
  );
}

// Live top-down minimap of the world. "All" renders the full composited relief.
// "Layer" isolates ONLY the selected layer/folder's own data in grayscale — terrain
// shows that node's heightfield in isolation, texture shows its paint coverage, objects
// show its instance dots — so you can clearly see what that node contains. Click flies
// the camera there; a marker tracks the current camera position.
const MM_N = 144;               // internal canvas resolution (CSS-upscaled)

// Paint a normalized-height grid into ImageData as a grayscale relief: contrast is
// auto-stretched to the heights present (the full 0..220m range leaves terrain flat),
// with a cheap +x/+z hillshade. Returns the ImageData.
function reliefImage(ctx, grid, N) {
  let hmin = Infinity, hmax = -Infinity;
  for (let k = 0; k < grid.length; k++) { const v = grid[k]; if (v < hmin) hmin = v; if (v > hmax) hmax = v; }
  const range = (hmax - hmin) || 1;
  const en = new Float32Array(grid.length);
  for (let k = 0; k < en.length; k++) en[k] = (grid[k] - hmin) / range;
  const img = ctx.createImageData(N, N);
  for (let j = 0; j < N; j++) {
    const jn = Math.min(N - 1, j + 1);
    for (let i = 0; i < N; i++) {
      const idx = j * N + i, e = en[idx];
      const slope = (e - en[j * N + Math.min(N - 1, i + 1)]) + (e - en[jn * N + i]);
      let lit = 0.5 + slope * 10; lit = lit < 0 ? 0 : lit > 1 ? 1 : lit;
      const t = e * 0.75 + lit * 0.25;
      const o = idx * 4;
      img.data[o] = 40 + t * 160; img.data[o + 1] = 52 + t * 163; img.data[o + 2] = 66 + t * 159; img.data[o + 3] = 255;
    }
  }
  return img;
}

// Paint bed-layer coverage into ImageData in each layer's own colour, TOP LAYER WINS — the
// same order the layers actually read, so what you see is what you hear. `regions` comes from
// B.sampleBedRegions (bottom-to-top); unpainted ground stays transparent so the caller can
// composite this over relief. `onlyId` isolates a single layer (Layer minimap mode).
// Shared by the minimap and the per-layer thumbnails so their colours can never disagree.
//
// A bed's colour comes from its PLAYLIST, as a hex. `hue` is the fallback for a bed with
// nothing assigned yet (and for a project saved before playlists existed) — it cannot express
// the desaturated half of the ambience palette, which is why the hex is preferred.
function bedRegionImage(ctx, regions, N, onlyId) {
  const img = ctx.createImageData(N, N);
  const d = img.data;
  for (const r of regions || []) {
    if (onlyId && r.id !== onlyId) continue;
    const [cr, cg, cb] = /^#[0-9a-fA-F]{6}$/.test(r.color || "")
      ? [parseInt(r.color.slice(1, 3), 16), parseInt(r.color.slice(3, 5), 16), parseInt(r.color.slice(5, 7), 16)]
      : hsvToRgb(r.hue / 360, 0.68, 1);
    const cov = r.coverage;
    for (let k = 0; k < N * N; k++) {
      const c = cov[k];
      if (c <= 0.004) continue;
      const o = k * 4;
      // Later layers overwrite earlier ones wherever they actually cover.
      d[o] = cr; d[o + 1] = cg; d[o + 2] = cb; d[o + 3] = Math.min(255, c * 235);
    }
  }
  return img;
}

function hsvToRgb(h, s, v) {
  const i = Math.floor(h * 6), f = h * 6 - i;
  const p = v * (1 - s), q = v * (1 - f * s), t = v * (1 - (1 - f) * s);
  let r, g, b;
  switch (i % 6) {
    case 0: r = v; g = t; b = p; break;
    case 1: r = q; g = v; b = p; break;
    case 2: r = p; g = v; b = t; break;
    case 3: r = p; g = q; b = v; break;
    case 4: r = t; g = p; b = v; break;
    default: r = v; g = p; b = q;
  }
  return [Math.round(r * 255), Math.round(g * 255), Math.round(b * 255)];
}

// Placement chunks: their layers' content is instances, drawn as dots.
const MM_PLACE = { objects: 1, sound: 1, water: 1, paths: 1, lighting: 1 };

// Max of EFFECTIVE texture visibility (paint × mask; fill/base = everywhere) across `ids`.
function mmTextureCoverage(B, ids, N) {
  let cov = null;
  for (const id of ids) {
    const g = B.sampleTextureVisible && B.sampleTextureVisible(id, N);
    if (!g) continue;
    if (!cov) cov = g.slice(); else for (let k = 0; k < cov.length; k++) if (g[k] > cov[k]) cov[k] = g[k];
  }
  return cov;
}

// Instance dots of every layer in `ids`, in canvas px. A dark under-dot keeps them legible
// on bright relief.
function mmDots(ctx, B, ids, N, size, light, dot) {
  if (!size) return;
  for (const pass of [0, 1]) {
    ctx.fillStyle = pass ? light : "rgba(10, 14, 20, 0.7)";
    const r = pass ? dot : dot + 1;
    for (const id of ids) {
      const insts = (B.getLayerInstances && B.getLayerInstances(id)) || [];
      for (let k = 0; k < insts.length; k++)
        ctx.fillRect(insts[k].x / size[0] * N - r / 2, insts[k].z / size[1] * N - r / 2, r, r);
    }
  }
}

// Alpha-composite a coverage grid over what's on the canvas in one colour (putImageData
// REPLACES, it does not blend — hence by hand).
function mmTint(ctx, cov, N, rgb, maxA) {
  if (!cov) return;
  const base = ctx.getImageData(0, 0, N, N);
  for (let k = 0; k < N * N; k++) {
    const a = Math.min(1, cov[k]) * maxA;
    if (a <= 0.004) continue;
    const o = k * 4;
    base.data[o] = base.data[o] * (1 - a) + rgb[0] * a;
    base.data[o + 1] = base.data[o + 1] * (1 - a) + rgb[1] * a;
    base.data[o + 2] = base.data[o + 2] * (1 - a) + rgb[2] * a;
  }
  ctx.putImageData(base, 0, 0);
}

function MiniMap({ inline }) {
  const canvasRef = useRef(null);
  const [mode, setMode] = useState("all");   // "layer" | "all"
  const [cam, setCam] = useState(null);      // camera marker {x,y} in % | null
  // The inline pane can be folded away (it is a big square); remembered across sessions. A folded
  // pane draws nothing — the canvas is unmounted, so the effect below bails and stops its timer.
  const [folded, setFoldedRaw] = useState(() => { try { return localStorage.getItem("aland.minimapFolded") === "1"; } catch (e) { return false; } });
  const setFolded = (f) => { setFoldedRaw(f); try { localStorage.setItem("aland.minimapFolded", f ? "1" : "0"); } catch (e) {} };
  const isFolded = !!inline && folded;

  // Active node + the chunk it lives in (terrain|texture|objects), from the live store.
  const snap = useStore();
  const layers = (snap && snap.layers) || [];
  const activeId = snap && snap.activeId;
  const rev = snap && snap.rev;
  const byId = {}; layers.forEach(l => { byId[l.id] = l; });
  const active = activeId ? byId[activeId] : null;
  const chunkOf = (l) => { let n = l, g = 0; while (n && g++ < 64) { if (n.chunk) return n.chunk; n = n.parentId ? byId[n.parentId] : null; } return null; };
  const activeChunk = active ? chunkOf(active) : null;

  useEffect(() => {
    const B = window.ALandEditor;
    const cv = canvasRef.current;
    if (!B || !cv) return;
    if (cv.width !== MM_N) { cv.width = MM_N; cv.height = MM_N; }
    const ctx = cv.getContext("2d");

    const showLayer = mode === "layer" && active;
    // Content layer ids the selected node isolates (the node itself, or a folder's
    // descendants) for its chunk.
    const ids = showLayer && B.contentLayerIds ? B.contentLayerIds(activeId, activeChunk) : [];
    // "All" still shows the ACTIVE node's own content on top of the relief (its paint tinted,
    // its instances as dots) — before, All was relief-only, so texture paint and object dots
    // never appeared there at all.
    const overlayIds = (activeId && B.contentLayerIds) ? B.contentLayerIds(activeId, activeChunk) : [];

    let alive = true, timer = 0;

    const draw = () => {
      const size = B.getWorldSize && B.getWorldSize();

      if (showLayer && activeChunk === "texture") {
        // Isolated texture: grayscale of EFFECTIVE visibility — paint × mask (and
        // fill layers show via their mask alone) — max across the node's texture layers.
        const cov = mmTextureCoverage(B, ids, MM_N);
        const img = ctx.createImageData(MM_N, MM_N);
        for (let k = 0; k < MM_N * MM_N; k++) {
          const c = cov ? cov[k] : 0, g = 22 + c * 226, o = k * 4;
          img.data[o] = g; img.data[o + 1] = g; img.data[o + 2] = g; img.data[o + 3] = 255;
        }
        ctx.putImageData(img, 0, 0);

      } else if (showLayer && MM_PLACE[activeChunk]) {
        // Isolated placements (objects, emitters, water bits, path nodes, lights): just the
        // node's instance dots on a dark field.
        ctx.fillStyle = "#16202c"; ctx.fillRect(0, 0, MM_N, MM_N);
        mmDots(ctx, B, ids, MM_N, size, "rgba(220, 230, 235, 0.95)", 1.6);

      } else {
        // Relief: isolated terrain (Layer mode), else the full world (All). In Layer mode
        // the base layer shows the pristine heightmap, a sculpt layer shows its delta, a
        // folder shows the composited relief.
        const tmode = (showLayer && active.kind !== "group") ? (active.isBase ? "base" : "delta") : "absolute";
        const grid = (showLayer && activeChunk === "terrain" && B.sampleTerrainIsolation)
          ? B.sampleTerrainIsolation(ids, MM_N, tmode)
          : (B.sampleHeightGrid && B.sampleHeightGrid(MM_N));
        if (!grid) { ctx.clearRect(0, 0, MM_N, MM_N); }
        else ctx.putImageData(reliefImage(ctx, grid, MM_N), 0, 0);

        // All: the active node's own content over the relief.
        if (!showLayer && activeChunk === "texture") mmTint(ctx, mmTextureCoverage(B, overlayIds, MM_N), MM_N, [214, 178, 110], 0.85);
        if (!showLayer && MM_PLACE[activeChunk]) mmDots(ctx, B, overlayIds, MM_N, size, "rgba(236, 214, 150, 0.98)", 1.8);

        // The Ambience chunk composites painted beds OVER that relief, so a region reads
        // against the terrain it belongs to instead of floating on a flat field. It follows
        // the SAME Layer/All rule as every other chunk — Layer isolates the active bed, All
        // shows every one in its own colour — so there is no third mode to learn.
        if (activeChunk === "bed" && B.sampleBedRegions) {
          const regions = B.sampleBedRegions(MM_N);
          if (regions && regions.length) {
            const only = (showLayer && active && active.kind === "bed") ? active.id : null;
            const overlay = bedRegionImage(ctx, regions, MM_N, only);
            // Alpha-composite by hand: putImageData REPLACES, it does not blend.
            const base = ctx.getImageData(0, 0, MM_N, MM_N);
            for (let k = 0; k < MM_N * MM_N; k++) {
              const o = k * 4, a = overlay.data[o + 3] / 255;
              if (a <= 0) continue;
              base.data[o] = base.data[o] * (1 - a) + overlay.data[o] * a;
              base.data[o + 1] = base.data[o + 1] * (1 - a) + overlay.data[o + 1] * a;
              base.data[o + 2] = base.data[o + 2] * (1 - a) + overlay.data[o + 2] * a;
            }
            ctx.putImageData(base, 0, 0);
          }
        }
      }

      // Camera marker (% of pane), drawn as a DOM dot over the canvas.
      const co = B.cameraEl && B.cameraEl.object3D;
      if (co && size) setCam({ x: co.position.x / size[0] * 100, y: co.position.z / size[1] * 100 });
    };

    const loop = () => { if (!alive) return; draw(); timer = setTimeout(loop, 450); };
    loop();
    return () => { alive = false; clearTimeout(timer); };
  }, [mode, activeId, activeChunk, rev, isFolded]);

  // Click → fly the camera to that world X/Z (keeps its altitude + look angle).
  const onClick = (e) => {
    const B = window.ALandEditor;
    const size = B && B.getWorldSize && B.getWorldSize();
    if (!size || !B.flyTo) return;
    const r = e.currentTarget.getBoundingClientRect();
    const fx = (e.clientX - r.left) / r.width, fz = (e.clientY - r.top) / r.height;
    B.flyTo(fx * size[0], fz * size[1]);
  };

  return (
    <div className={`minimap ${inline ? "inline" : "overlay panel-mini"}`}>
      {inline ? (
        <div className="label fold" style={{ marginBottom: folded ? 0 : 4 }} onClick={() => setFolded(!folded)} title={folded ? "Show preview" : "Hide preview"}>
          <span>PREVIEW</span>
          <span style={{ display: "inline-grid", transition: "transform .15s", transform: folded ? "rotate(-90deg)" : "rotate(0)" }}><I.Chev /></span>
        </div>
      ) : <div className="label"><span>PREVIEW</span></div>}
      {!isFolded && (
      <div className="mm-canvas">
        <canvas ref={canvasRef} className="mm-relief" onClick={onClick} title="Click to fly here" />
        {cam && <div className="cam-mark" style={{ left: cam.x + "%", top: cam.y + "%" }} />}
      </div>
      )}
      {inline && !isFolded && (
        <div className="mm-foot">
          <button className={`mm-btn ${mode === "layer" ? "active" : ""}`} title="Active layer"
                  onClick={() => setMode("layer")}>Layer</button>
          <button className={`mm-btn ${mode === "all" ? "active" : ""}`} title="All layers"
                  onClick={() => setMode("all")}>All</button>
        </div>
      )}
    </div>
  );
}

// Small dismiss-on-outside-click popover anchored under a viewport-tool button.
// `onClose` fires on an outside click; `onCancel` (falling back to onClose) on Escape. The two
// differ for Snap, where clicking away KEEPS what you set and only Escape throws it away.
// The handlers live in a ref because the listeners bind once: onClose closes over the Snap
// draft, and a stale closure there would commit the value the popover opened with.
function VPopover({ onClose, onCancel, children }) {
  const ref = useRef(null);
  const cbs = useRef(null);
  cbs.current = { onClose, onCancel };
  useEffect(() => {
    const off = (e) => { if (ref.current && !ref.current.contains(e.target)) cbs.current.onClose(); };
    const esc = (e) => { if (e.key === "Escape") (cbs.current.onCancel || cbs.current.onClose)(); };
    window.addEventListener("mousedown", off);
    window.addEventListener("keydown", esc, true);
    return () => { window.removeEventListener("mousedown", off); window.removeEventListener("keydown", esc, true); };
  }, []);
  return <div className="vt-pop panel-mini" ref={ref} onMouseDown={(e) => e.stopPropagation()}>{children}</div>;
}

// Ambience is a DATA view, not a shading one: it shades as Texture but pins the painted
// bed overlay on, which otherwise only appears while a bed tool is held. That's what makes
// it useful for painting — you can see every region while sculpting or placing objects.
const VIEW_MODES = [
  { id: "wire",     label: "Wireframe", hint: "All mesh edges" },
  { id: "solid",    label: "Solid",     hint: "Clay — untextured" },
  { id: "texture",  label: "Texture",   hint: "Materials, flat lit" },
  { id: "preview",  label: "Preview",   hint: "Full lighting + sky" },
  { id: "ambience", label: "Ambience",  hint: "Painted sound beds" },
  { id: "masks",    label: "Masks",     hint: "Selected mask in red over clay" },
];
const SNAP_PRESETS = [0, 0.5, 1, 5, 10];   // 0 = Free

function ViewportToolStrip({ state, setState }) {
  const [open, setOpen] = useState(null);   // "view" | "snap" | "cam" | null
  const toggle = (k) => setOpen(o => (o === k ? null : k));
  // Camera changes go straight to the bridge (never via load-time React state) so the
  // project's default fov is only ever touched when the user picks a focal/projection.
  const setCam = (p) => { const B = window.ALandEditor; if (B && B.setCameraProjection) B.setCameraProjection(p); };
  // Viewer preference held by the bridge (localStorage); mirrored here so the check redraws.
  const [displayWater, setDisplayWater] = useState(() => !!window.ALandEditor?.ui?.displayWater);
  const toggleWater = () => {
    const B = window.ALandEditor, on = !displayWater;
    setDisplayWater(on);
    if (B && B.setDisplayWater) B.setDisplayWater(on);
  };
  const [displayMasks, setDisplayMasks] = useState(() => !!window.ALandEditor?.ui?.displayMasks);
  const toggleMasks = () => {
    const B = window.ALandEditor, on = !displayMasks;
    setDisplayMasks(on);
    if (B && B.setDisplayMasks) B.setDisplayMasks(on);
  };

  const viewLabel = (VIEW_MODES.find(v => v.id === state.viewMode) || VIEW_MODES[3]).label;
  const snapLabel = (state.snapStep > 0) ? state.snapStep + "m" : "Free";
  const camLabel = (state.camType === "ortho") ? "Ortho" : ("Persp · " + state.focal + "mm");

  // Snap popover keeps a draft so Escape / Cancel can back out. Everything ELSE commits: the
  // preset chips apply on click (a chip is a decision, not a draft edit) and dismissing by
  // clicking the viewport keeps what you set. It used to discard on dismiss, which meant
  // clicking "Free" and going back to work silently left you on the old grid.
  const [draft, setDraft] = useState({ step: state.snapStep, offset: state.snapOffset });
  useEffect(() => { if (open === "snap") setDraft({ step: state.snapStep, offset: state.snapOffset }); }, [open]);
  const applySnap = (d) => setState(s => ({ ...s, snapStep: +d.step || 0, snapOffset: +d.offset || 0 }));
  const commitSnap = () => { applySnap(draft); setOpen(null); };
  const pickPreset = (p) => { const d = { ...draft, step: p }; setDraft(d); applySnap(d); setOpen(null); };

  return (
    <div className="overlay viewport-tools">
      {/* View mode */}
      <div className="vt-wrap">
        <button className={`vt panel-mini ${open === "view" ? "on" : ""}`} title="View mode" onClick={() => toggle("view")}>
          <I.Eye /><span><span className="v">{viewLabel}</span></span>
        </button>
        {open === "view" && (
          <VPopover onClose={() => setOpen(null)}>
            <div className="vt-pop-h">View Mode</div>
            {VIEW_MODES.map(v => (
              <div key={v.id} className={`vt-row ${state.viewMode === v.id ? "sel" : ""}`}
                   onClick={() => { setState(s => ({ ...s, viewMode: v.id })); setOpen(null); }}>
                <span className="ck">{state.viewMode === v.id ? <I.Check /> : null}</span>
                <span className="l">{v.label}</span><span className="h">{v.hint}</span>
              </div>
            ))}
            {/* An overlay, not a shading mode: it stays open on click so you can flip it and
                watch. Water mode ignores it (the Water panel's Preview owns water there). */}
            <div className="vt-sep" />
            <div className="vt-row" title="Draw the sea level and solved water outside Water mode"
                 onClick={toggleWater}>
              <span className="ck">{displayWater ? <I.Check /> : null}</span>
              <span className="l">Display water</span><span className="h">Sea level + solved water</span>
            </div>
            {/* Masks always show while you work on one (and in the Masks view); this adds a faint
                one for the selected layer's linked mask while working on anything else. */}
            <div className="vt-row" title="Show the selected layer's mask in faint red outside the Masks tools"
                 onClick={toggleMasks}>
              <span className="ck">{displayMasks ? <I.Check /> : null}</span>
              <span className="l">Display masks</span><span className="h">Selected layer's mask</span>
            </div>
          </VPopover>
        )}
      </div>

      {/* Snap */}
      <div className="vt-wrap">
        <button className={`vt panel-mini ${open === "snap" ? "on" : ""}`} title="Snap to grid" onClick={() => toggle("snap")}>
          <I.Snap /><span>Snap: <span className="v">{snapLabel}</span></span>
        </button>
        {open === "snap" && (
          <VPopover onClose={commitSnap} onCancel={() => setOpen(null)}>
            <div className="vt-pop-h">Snap to Grid</div>
            <div className="vt-chips">
              {SNAP_PRESETS.map(p => (
                <button key={p} className={`chip ${(+draft.step === p) ? "on" : ""}`}
                        onClick={() => pickPreset(p)}>{p === 0 ? "Free" : p + "m"}</button>
              ))}
            </div>
            <label className="vt-field">
              <span>Step</span>
              <input type="range" min="0" max="20" step="0.5" value={draft.step}
                     onChange={(e) => setDraft(d => ({ ...d, step: +e.target.value }))} />
              <input type="number" min="0" step="0.5" value={draft.step}
                     onKeyDown={(e) => { if (e.key === "Enter") commitSnap(); }}
                     onChange={(e) => setDraft(d => ({ ...d, step: e.target.value }))} />
            </label>
            <label className="vt-field">
              <span>Offset</span>
              <input type="number" step="0.5" value={draft.offset}
                     onKeyDown={(e) => { if (e.key === "Enter") commitSnap(); }}
                     onChange={(e) => setDraft(d => ({ ...d, offset: e.target.value }))} />
            </label>
            <div className="vt-actions">
              <button className="btn ghost" onClick={() => setOpen(null)}>Cancel</button>
              <button className="btn primary" onClick={commitSnap}>Save</button>
            </div>
          </VPopover>
        )}
      </div>

      {/* Camera */}
      <div className="vt-wrap">
        <button className={`vt panel-mini ${open === "cam" ? "on" : ""}`} title="Camera" onClick={() => toggle("cam")}>
          <I.Camera /><span className="v">{camLabel}</span>
        </button>
        {open === "cam" && (
          <VPopover onClose={() => setOpen(null)}>
            <div className="vt-pop-h">Camera</div>
            <div className="vt-seg">
              <button className={state.camType === "persp" ? "on" : ""}
                      onClick={() => setCam({ type: "persp", focal: 50 })}><I.Persp /> Persp · 50mm</button>
              <button className={state.camType === "ortho" ? "on" : ""}
                      onClick={() => setCam({ type: "ortho" })}><I.Ortho /> Ortho</button>
            </div>
            {state.camType === "ortho" && (
              <div className="vt-note">Position the ortho view with the nav tools (pan / zoom / look). It stays until you switch back to perspective.</div>
            )}
          </VPopover>
        )}
      </div>
    </div>
  );
}

function CoordsHud({ pos }) {
  // pos is in world-space meters (mocked from cursor)
  const fmt = (n) => (n >= 0 ? "+" : "-") + Math.abs(n).toFixed(2).padStart(7, "0");
  return (
    <div className="overlay coords-hud panel-mini">
      <div className="grp"><span className="ax">X</span><span className="v x">{fmt(pos.x)}</span><span className="unit">m</span></div>
      <div className="grp"><span className="ax">Z</span><span className="v z">{fmt(pos.z)}</span><span className="unit">m</span></div>
      <div className="grp"><span className="ax">H</span><span className="v y">{fmt(pos.y)}</span><span className="unit">m</span></div>
    </div>
  );
}

function Viewport({ state, setState, onAction }) {
  const stageRef = useRef(null);
  const vpRef = useRef(null);
  const [cursorPos, setCursorPos] = useState(null);
  const [worldPos, setWorldPos] = useState({ x: 0, y: 0, z: 0 });
  const [hovering, setHovering] = useState(false);
  const [stats, setStats] = useState(null);
  const [isFull, setIsFull] = useState(false);

  // Full-screen the editing viewport (real Fullscreen API → Esc exits for free). A-Frame
  // resizes its canvas to the element, so the terrain fills the screen and snaps back on exit.
  useEffect(() => {
    const onFsChange = () => {
      const on = !!document.fullscreenElement;
      setIsFull(on);
      // Nudge A-Frame to resize its canvas to the new bounds.
      requestAnimationFrame(() => window.dispatchEvent(new Event("resize")));
    };
    document.addEventListener("fullscreenchange", onFsChange);
    return () => document.removeEventListener("fullscreenchange", onFsChange);
  }, []);
  const toggleFull = () => {
    const el = vpRef.current;
    if (!document.fullscreenElement) { if (el && el.requestFullscreen) el.requestFullscreen(); }
    else if (document.exitFullscreen) document.exitFullscreen();
  };

  // Mount the real a-land terrain into the viewport once, and receive live
  // raycast hover positions for the coordinate HUD. The mock SVG TerrainPreview
  // is retained in this file only as a design reference; it is no longer rendered.
  useEffect(() => {
    if (!stageRef.current || !window.ALandEditor) return;
    window.ALandEditor.mountScene(stageRef.current);
    window.ALandEditor.onHover = (point) => {
      setHovering(!!point);
      if (point) setWorldPos({ x: point.x, y: point.y, z: point.z });
    };
    // Poll live viewport stats (triangle count, world size) for the HUD chips.
    const poll = setInterval(() => {
      if (window.ALandEditor && window.ALandEditor.getStats) {
        setStats(window.ALandEditor.getStats());
      }
    }, 500);
    return () => {
      clearInterval(poll);
      if (window.ALandEditor) window.ALandEditor.onHover = null;
    };
  }, []);

  const onMove = (e) => {
    const r = e.currentTarget.getBoundingClientRect();
    setCursorPos({ x: e.clientX - r.left, y: e.clientY - r.top });
  };
  const onLeave = () => { setCursorPos(null); };

  const brushSize = (state.toolValues[state.tool] && state.toolValues[state.tool].size) || 80;
  const isBrushy = !!TOOL_OPTS[state.tool]?.fields?.includes("size");

  // World workspace: the flat whole-map canvas sits over the 3D stage. The stage is HIDDEN,
  // never unmounted — the A-Frame scene (and every tile cache under it) has to survive the trip.
  if (state.workspace === "world") {
    return (
      <div className="viewport" ref={vpRef}>
        <div className="terrain-stage" ref={stageRef} style={{ visibility: "hidden" }} />
        <WorldCanvas state={state} setState={setState} />
      </div>
    );
  }

  return (
    <div className={`viewport ${isFull ? "is-full" : ""}`} ref={vpRef} onMouseMove={onMove} onMouseLeave={onLeave}>
      <div className="terrain-stage" ref={stageRef} />

      {/* The brush cursor is now a 3D ring drawn in the scene by bridge.js (it
          hugs the terrain surface), so no screen-space circle here. */}

      <CoordsHud pos={worldPos} />
      <ViewportToolStrip state={state} setState={setState} />
      {state.showAxis && <AxisGizmo />}
      <NavWidget state={state} setState={setState} onFullscreen={toggleFull} isFullscreen={isFull} />

      <div className="viewport-status">
        <div className="chip panel-mini">WORLD <span className="v">{fmtStatsWorld(stats)}</span></div>
        <div className="chip panel-mini">HEIGHT <span className="v">{hovering ? worldPos.y.toFixed(1) + "m" : "—"}</span></div>
        <div className="chip panel-mini">TRIS <span className="v">{fmtTris(stats)}</span></div>
      </div>
    </div>
  );
}

window.Viewport = Viewport;
window.MiniMap = MiniMap;
