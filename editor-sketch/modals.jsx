/* Modals — Import Textures, Bake Popover, Resize Canvas */

const TEXTURE_LIBRARY = {
  pbr: [
    { id: "p1", name: "Forest Floor 01", k: "Albedo·Norm·Rough·AO", channels: 4, kind: "PBR",
      grad: "linear-gradient(135deg,#3a4a2a,#5a6f3a 50%,#3a4a2a)" },
    { id: "p2", name: "Granite Cliff",   k: "Albedo·Norm·Rough·Disp", channels: 4, kind: "PBR",
      grad: "linear-gradient(135deg,#5a5650,#7a7570 40%,#4a4540)" },
    { id: "p3", name: "Beach Sand",      k: "Albedo·Norm·Rough", channels: 3, kind: "PBR",
      grad: "linear-gradient(135deg,#c4b894,#9a8a6f)" },
    { id: "p4", name: "Wet Mud",         k: "Albedo·Norm·Rough·AO", channels: 4, kind: "PBR",
      grad: "linear-gradient(135deg,#3a2f25,#5a4a3a)" },
    { id: "p5", name: "Mountain Snow",   k: "Albedo·Norm·Rough", channels: 3, kind: "PBR",
      grad: "linear-gradient(135deg,#dde4ea,#a8b4c0)" },
    { id: "p6", name: "Mossy Stone",     k: "Albedo·Norm·Rough·Moss", channels: 4, kind: "PBR",
      grad: "linear-gradient(135deg,#4a5a3a,#6a7a5a 60%,#3a4a2a)" },
    { id: "p7", name: "Dry Grass",       k: "Albedo·Norm·Rough", channels: 3, kind: "PBR",
      grad: "linear-gradient(135deg,#8a7a3a,#a89a5a)" },
    { id: "p8", name: "Volcanic Rock",   k: "Albedo·Norm·Rough", channels: 3, kind: "PBR",
      grad: "linear-gradient(135deg,#2a2520,#4a4540)" },
  ],
  heights: [
    { id: "h1", name: "Alpine Range",   k: "16-bit·2048²",   channels: 1, kind: "HEIGHT",
      grad: "linear-gradient(135deg,#0e1418,#5a6f80,#dde4ea)" },
    { id: "h2", name: "Rolling Hills",  k: "16-bit·1024²",   channels: 1, kind: "HEIGHT",
      grad: "radial-gradient(circle at 30% 40%,#dde4ea,#5a6f80 60%,#0e1418)" },
    { id: "h3", name: "Eroded Mesa",    k: "16-bit·2048²",   channels: 1, kind: "HEIGHT",
      grad: "linear-gradient(135deg,#0e1418,#7a8a99,#aab8c4)" },
    { id: "h4", name: "Volcano Caldera",k: "16-bit·1024²",   channels: 1, kind: "HEIGHT",
      grad: "radial-gradient(circle at 50% 50%,#0e1418,#5a6f80 40%,#dde4ea)" },
  ],
  brushes: [
    { id: "b1", name: "Soft Round 64",   k: "Procedural",     channels: 1, kind: "BRUSH",
      grad: "radial-gradient(circle,#fff,#fff0 70%)" },
    { id: "b2", name: "Splatter",        k: "Procedural",     channels: 1, kind: "BRUSH",
      grad: "radial-gradient(circle at 30% 40%,#fff,#fff0 30%),radial-gradient(circle at 70% 60%,#fff,#fff0 30%)" },
    { id: "b3", name: "Cliff Stamp 02",  k: "Imported",       channels: 1, kind: "BRUSH",
      grad: "linear-gradient(135deg,#fff,#888 60%,#222)" },
    { id: "b4", name: "Crack Network",   k: "Procedural",     channels: 1, kind: "BRUSH",
      grad: "linear-gradient(45deg,#fff 0,#fff0 50%,#fff 100%)" },
  ],
};

const NAV_ITEMS = [
  { id: "all",    label: "All Assets", group: "Library", count: 16 },
  { id: "pbr",    label: "PBR Materials", group: "Library", count: 8 },
  { id: "heights",label: "Heightmaps", group: "Library", count: 4 },
  { id: "brushes",label: "Brushes & Stamps", group: "Library", count: 4 },
  { id: "imp",    label: "Imported", group: "Project", count: 3 },
  { id: "fav",    label: "Favorites", group: "Project", count: 0 },
  { id: "trash",  label: "Recently Deleted", group: "Project", count: 2 },
];

function ImportModal({ onClose }) {
  const [section, setSection] = useState("pbr");
  const [active, setActive] = useState("p2");

  const items = section === "all"
    ? [...TEXTURE_LIBRARY.pbr, ...TEXTURE_LIBRARY.heights, ...TEXTURE_LIBRARY.brushes]
    : (TEXTURE_LIBRARY[section] || []);

  const sel = [...TEXTURE_LIBRARY.pbr, ...TEXTURE_LIBRARY.heights, ...TEXTURE_LIBRARY.brushes].find(x => x.id === active);

  const navByGroup = useMemo(() => {
    const out = {};
    NAV_ITEMS.forEach(n => { (out[n.group] = out[n.group] || []).push(n); });
    return out;
  }, []);

  return (
    <div className="scrim" onClick={onClose}>
      <div className="modal" onClick={(e) => e.stopPropagation()}>
        <div className="mtitle">
          <I.Import />
          <span className="t">Import Textures & Heightmaps</span>
          <button className="x" onClick={onClose}><I.Close /></button>
        </div>
        <div className="mbody">
          <div className="nav">
            {Object.entries(navByGroup).map(([g, items]) => (
              <React.Fragment key={g}>
                <div className="group">{g}</div>
                {items.map(n => (
                  <div key={n.id}
                       className={`nitem ${section === n.id ? "active" : ""}`}
                       onClick={() => setSection(n.id)}>
                    {n.id === "trash" ? <I.Trash /> : n.id === "fav" ? <I.Mask2 /> : <I.Folder />}
                    <span>{n.label}</span>
                    <span className="count">{n.count}</span>
                  </div>
                ))}
              </React.Fragment>
            ))}
          </div>

          <div className="gallery">
            <div className="ghead">
              <div className="search">
                <I.Search />
                <span>Search assets…</span>
              </div>
              <button className="btn sm"><I.Plus /> Drop / Browse</button>
            </div>
            <div className="ggrid">
              {items.map(it => (
                <div key={it.id}
                     className={`gcard ${active === it.id ? "active" : ""}`}
                     onClick={() => setActive(it.id)}>
                  <div className="thumb" style={{ background: it.grad }} />
                  <div className="badge">{it.kind}</div>
                  <div className="dot" />
                  <div className="lbl">
                    <div className="n">{it.name}</div>
                    <div className="k">{it.k}</div>
                  </div>
                </div>
              ))}
            </div>
          </div>

          <div className="preview">
            <div className="pv" style={{ background: sel?.grad, backgroundColor: "#1d1f24" }} />
            <div className="pv-info">
              <div className="pk">{sel?.kind}</div>
              <div className="pn">{sel?.name}</div>
              <div style={{ color: "var(--text-dim)", fontFamily: "var(--font-mono)", fontSize: 10 }}>{sel?.k}</div>
            </div>
            <div style={{ padding: "0 12px 6px", fontSize: 9.5, color: "var(--text-faint)", textTransform: "uppercase", letterSpacing: ".08em" }}>Channels</div>
            <div className="pv-channels">
              {sel?.kind === "PBR" && (
                <>
                  <div className="ch"><span className="sw" style={{ background: "#6b8a4a" }} />Albedo · 2048²</div>
                  <div className="ch"><span className="sw" style={{ background: "#7a85b0" }} />Normal · 2048²</div>
                  <div className="ch"><span className="sw" style={{ background: "#888" }} />Roughness · 2048²</div>
                  {sel.channels === 4 && <div className="ch"><span className="sw" style={{ background: "#444" }} />AO · 2048²</div>}
                </>
              )}
              {sel?.kind === "HEIGHT" && (
                <>
                  <div className="ch"><span className="sw" style={{ background: "linear-gradient(#fff,#000)" }} />Height · 16-bit</div>
                  <div className="ch"><span className="sw" style={{ background: "#7fae8c" }} />Mask · 8-bit</div>
                </>
              )}
              {sel?.kind === "BRUSH" && (
                <div className="ch"><span className="sw" style={{ background: "#fff" }} />Alpha · 8-bit</div>
              )}
            </div>
          </div>
        </div>

        <div className="mfoot">
          <span className="hint">⌥ Drag to add as new layer · ⇧ Replace current layer</span>
          <div className="grow" />
          <button className="btn" onClick={onClose}>Cancel</button>
          <button className="btn primary" onClick={onClose}><I.Import /> Import Selected</button>
        </div>
      </div>
    </div>
  );
}

function BakePopover({ onClose }) {
  const [progress, setProgress] = useState(0);
  const [stepIdx, setStepIdx] = useState(0);
  const [cancelled, setCancelled] = useState(false);
  const steps = [
    "Sampling heightmap…",
    "Compositing texture layers…",
    "Generating normal map…",
    "Resolving slope masks…",
    "Baking AO + curvature…",
    "Scattering objects (4,452)…",
    "Packing mesh LODs…",
    "Writing project files…",
  ];
  // Kick the real bake (export composited tiles) once, alongside the progress UI.
  useEffect(() => {
    const B = window.ALandEditor;
    if (B && B.doBake) B.doBake()
      .then((n) => console.info("[a-land editor] baked " + n + " tile(s)"))
      .catch((err) => console.error("[a-land editor] bake failed:", err));
  }, []);

  useEffect(() => {
    if (cancelled) return;
    const t = setInterval(() => {
      setProgress(p => {
        const np = Math.min(100, p + (1 + Math.random() * 2.4));
        setStepIdx(Math.min(steps.length - 1, Math.floor((np / 100) * steps.length)));
        return np;
      });
    }, 140);
    return () => clearInterval(t);
  }, [cancelled]);

  const done = progress >= 100;

  return (
    <div className="scrim" onClick={() => done && onClose()}>
      <div className="bake-pop" onClick={(e) => e.stopPropagation()}>
        <div className="bh">
          <div className="ic">{done ? <I.Check /> : <I.Bake />}</div>
          <div className="t">
            {done ? "Bake complete" : cancelled ? "Bake cancelled" : "Baking project…"}
            <span className="s">a-land · v0.4.2 · 2048² · PBR</span>
          </div>
        </div>
        <div className="bb">
          <div className="row">
            <span>{cancelled ? "Partial" : (done ? "Complete" : steps[stepIdx])}</span>
            <span className="v">{Math.floor(progress)}%</span>
          </div>
          <div className="bar"><div className="fill" style={{ width: progress + "%" }} /></div>
          <div className="steps">
            {steps.map((s, i) => (
              <div key={i} className={`step ${i < stepIdx ? "done" : i === stepIdx ? "active" : "pending"}`}>
                <span className="mark">{i < stepIdx ? "✓" : i === stepIdx ? "›" : "·"}</span>
                <span>{s}</span>
              </div>
            ))}
          </div>
        </div>
        <div className="bf">
          {!done && !cancelled && <button className="btn" onClick={() => setCancelled(true)}>Cancel</button>}
          {(done || cancelled) && <button className="btn" onClick={onClose}>Close</button>}
          {done && <button className="btn primary"><I.Folder /> Reveal in Finder</button>}
        </div>
      </div>
    </div>
  );
}

function ResizePopover({ onClose, canvasSize, setCanvasSize }) {
  const [w, setW] = useState(canvasSize.w);
  const [h, setH] = useState(canvasSize.h);
  return (
    <div className="scrim" onClick={onClose}>
      <div className="bake-pop" style={{ width: 320 }} onClick={(e) => e.stopPropagation()}>
        <div className="bh">
          <div className="ic"><I.Frame /></div>
          <div className="t">Resize Canvas<span className="s">Hero viewport · drag edges to adjust live</span></div>
        </div>
        <div className="bb">
          <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 8 }}>
            <div className="field">
              <div className="lbl"><span>Width</span><span className="v">{w}px</span></div>
              <div className="slider" onMouseDown={(e) => {
                const r = e.currentTarget.getBoundingClientRect();
                const upd = (ev) => setW(Math.round(((Math.max(0, Math.min(r.width, ev.clientX - r.left))) / r.width) * (1400 - 280) + 280));
                upd(e);
                const m = (ev) => upd(ev);
                const u = () => { window.removeEventListener("mousemove", m); window.removeEventListener("mouseup", u); };
                window.addEventListener("mousemove", m); window.addEventListener("mouseup", u);
              }}>
                <div className="fill" style={{ width: ((w - 280) / (1400 - 280)) * 100 + "%" }} />
                <div className="thumb" style={{ left: `calc(${((w - 280) / (1400 - 280)) * 100}% - 1px)` }} />
              </div>
            </div>
            <div className="field">
              <div className="lbl"><span>Height</span><span className="v">{h}px</span></div>
              <div className="slider" onMouseDown={(e) => {
                const r = e.currentTarget.getBoundingClientRect();
                const upd = (ev) => setH(Math.round(((Math.max(0, Math.min(r.width, ev.clientX - r.left))) / r.width) * (900 - 200) + 200));
                upd(e);
                const m = (ev) => upd(ev);
                const u = () => { window.removeEventListener("mousemove", m); window.removeEventListener("mouseup", u); };
                window.addEventListener("mousemove", m); window.addEventListener("mouseup", u);
              }}>
                <div className="fill" style={{ width: ((h - 200) / (900 - 200)) * 100 + "%" }} />
                <div className="thumb" style={{ left: `calc(${((h - 200) / (900 - 200)) * 100}% - 1px)` }} />
              </div>
            </div>
          </div>
        </div>
        <div className="bf">
          <button className="btn" onClick={onClose}>Cancel</button>
          <button className="btn primary" onClick={() => { setCanvasSize({ w, h }); onClose(); }}>Apply</button>
        </div>
      </div>
    </div>
  );
}

function UndoLimitModal({ onClose }) {
  const B = window.ALandEditor;
  const cur = (B && B.history && B.history.maxCommands) || 200;
  const [val, setVal] = useState(cur);
  const apply = () => {
    if (B && B.history) {
      B.history.maxCommands = val;
      while (B.history.undoStack.length > val) B.history.undoStack.shift();
    }
    onClose();
  };
  return (
    <div className="scrim" onClick={onClose}>
      <div className="modal" style={{ width: 320 }} onClick={(e) => e.stopPropagation()}>
        <div className="mtitle">
          <span className="t">Undo History Limit</span>
          <button className="x" onClick={onClose}><I.Close /></button>
        </div>
        <div className="mbody" style={{ padding: "18px 20px", display: "flex", flexDirection: "column", gap: 14 }}>
          <p style={{ margin: 0, fontSize: 12, color: "var(--text-faint)", lineHeight: 1.5 }}>
            Higher limits let you step back further but keep more data in memory.
          </p>
          <select value={val} onChange={(e) => setVal(Number(e.target.value))}
                  style={{ background: "var(--bg2)", color: "var(--text)", border: "1px solid var(--border)",
                           borderRadius: 4, padding: "5px 8px", fontSize: 13, width: "100%" }}>
            <option value={25}>25 steps</option>
            <option value={50}>50 steps</option>
            <option value={100}>100 steps</option>
            <option value={200}>200 steps (default)</option>
            <option value={500}>500 steps</option>
          </select>
          <div style={{ display: "flex", gap: 8, justifyContent: "flex-end" }}>
            <button className="btn" onClick={onClose}>Cancel</button>
            <button className="btn primary" onClick={apply}>Apply</button>
          </div>
        </div>
      </div>
    </div>
  );
}

window.ImportModal = ImportModal;
window.BakePopover = BakePopover;
window.ResizePopover = ResizePopover;
window.UndoLimitModal = UndoLimitModal;
