/* Modals — Import Textures, Bake Popover, Resize Canvas */

// Cosmetic swatch per material name until real thumbnails exist (mirrors rightpanel).
const MAT_GRAD = {
  grass: "linear-gradient(135deg,#3a5a3a,#6b8a4a)",
  dirt:  "linear-gradient(135deg,#8a7a5a,#c4b894)",
  rock:  "linear-gradient(135deg,#4a4a48,#8a8580)",
  sand:  "linear-gradient(135deg,#5a4a3a,#c9b78f)",
};
function matGrad(name) { return MAT_GRAD[name] || "linear-gradient(135deg,#3a5a3a,#6b8a4a)"; }

/* Material picker + importer. Opened from a texture layer's thumbnail (double-click)
   with that layer as `layerId`; "Browse" lists the project's real materials and
   selecting one assigns it to the layer. "New Material" → Configure (the file-slot /
   ORM / name editor) lands in T3.2 — placeholder for now. */
function ImportModal({ onClose, layerId }) {
  const B = window.ALandEditor;
  const materials = (B && B.getMaterials) ? B.getMaterials() : [];
  const [active, setActive] = useState(materials[0] ? materials[0].name : null);
  const [step, setStep] = useState("browse"); // "browse" (pick) | "configure" (new, T3.2)
  const sel = materials.find(m => m.name === active) || null;

  const assign = () => {
    if (layerId && sel && B && B.layers && B.layers.setTextureMaterial) {
      B.layers.setTextureMaterial(layerId, sel.name);
    }
    onClose();
  };

  const browse = () => (
    <div className="mbody">
      <div className="nav">
        <div className="group">Project</div>
        <div className="nitem active"><I.Folder /><span>Materials</span><span className="count">{materials.length}</span></div>
        <div className="nitem"><I.Upload /><span>Imported</span><span className="count">0</span></div>
        <div style={{ flex: 1 }} />
        <button className="btn sm" style={{ margin: 8 }} onClick={() => setStep("configure")}><I.Plus /> New Material…</button>
      </div>

      <div className="gallery">
        <div className="ghead">
          <div className="search"><I.Search /><span>Search materials…</span></div>
          <button className="btn sm" onClick={() => setStep("configure")}><I.Plus /> New</button>
        </div>
        <div className="ggrid">
          {materials.map(m => (
            <div key={m.name}
                 className={`gcard ${active === m.name ? "active" : ""}`}
                 onClick={() => setActive(m.name)}
                 onDoubleClick={assign}>
              <div className="thumb" style={{ background: matGrad(m.name) }} />
              <div className="badge">PBR</div>
              <div className="dot" />
              <div className="lbl">
                <div className="n">{m.name}</div>
                <div className="k">tiling {m.tiling} m{m.hasHeight ? " · height" : ""}</div>
              </div>
            </div>
          ))}
          {materials.length === 0 && (
            <div style={{ padding: 16, color: "var(--text-faint)", fontSize: 12 }}>No materials loaded yet.</div>
          )}
        </div>
      </div>

      <div className="preview">
        <div className="pv" style={{ background: sel ? matGrad(sel.name) : "#1d1f24" }} />
        <div className="pv-info">
          <div className="pk">PBR Material</div>
          <div className="pn">{sel ? sel.name : "—"}</div>
        </div>
        <div style={{ padding: "0 12px 6px", fontSize: 9.5, color: "var(--text-faint)", textTransform: "uppercase", letterSpacing: ".08em" }}>Base stats</div>
        <div className="pv-channels">
          <div className="ch"><span className="sw" style={{ background: matGrad(sel ? sel.name : null) }} />{sel ? `Tiling · ${sel.tiling} m` : "no selection"}</div>
          {sel && <div className="ch"><span className="sw" style={{ background: "#7a85b0" }} />{sel.hasHeight ? "Height · POM" : "Flat height"}</div>}
        </div>
      </div>
    </div>
  );

  // T3.2 makes this the real editor: map slots (click → file dialog), ORM routing,
  // sRGB/Linear, GL↔DX normals, triplanar scale, Name → MaterialLibrary.addMaterial().
  const configure = () => (
    <div className="mbody" style={{ gridTemplateColumns: "1fr" }}>
      <div style={{ padding: 24, color: "var(--text-dim)", fontSize: 13, lineHeight: 1.6 }}>
        <div style={{ fontSize: 15, color: "var(--text)", marginBottom: 8 }}>New Material</div>
        The material editor — map slots (click to assign a file), ORM channel routing,
        sRGB/Linear, GL↔DX normals, triplanar scale, and a name — lands next (T3.2).
        For now, pick an existing material from <b>Browse</b>.
      </div>
    </div>
  );

  return (
    <div className="scrim" onClick={onClose}>
      <div className="modal" onClick={(e) => e.stopPropagation()}>
        <div className="mtitle">
          <I.Paint />
          <span className="t">{step === "browse" ? "Materials" : "New Material"}</span>
          <div className="grow" />
          <button className="x" onClick={onClose}><I.Close /></button>
        </div>

        {step === "browse" ? browse() : configure()}

        <div className="mfoot">
          {step === "browse" ? (
            <>
              <span className="hint">{layerId ? "Double-click a material, or Assign, to set this layer" : "Open from a texture layer to assign"}</span>
              <div className="grow" />
              <button className="btn" onClick={onClose}>Cancel</button>
              <button className="btn primary" disabled={!layerId || !sel} onClick={assign}><I.Check /> Assign to Layer</button>
            </>
          ) : (
            <>
              <span className="hint">Material import — coming in T3.2</span>
              <div className="grow" />
              <button className="btn" onClick={() => setStep("browse")}><I.Chev dir="left" /> Back</button>
            </>
          )}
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
