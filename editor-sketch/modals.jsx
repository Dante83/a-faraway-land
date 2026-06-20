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
// Per-map slots in the New Material editor (the mockup's slot list). Each is optional; the
// runtime substitutes a neutral default. `cs` is the color space chip; `normal` adds a
// GL/DX Y-flip toggle; `orm` adds R/G/B channel-routing chips; `emissive` is captured for
// later (the shader doesn't light it yet).
const MAT_SLOTS = [
  { key: "albedo",       label: "Albedo",       hint: "base color",         cs: "sRGB"   },
  { key: "normal",       label: "Normal",       hint: "tangent-space",      cs: "Linear", flip: true },
  { key: "orm",          label: "ORM packed",   hint: "AO · Rough · Metal", cs: "Linear", routing: true },
  { key: "displacement", label: "Displacement", hint: "height, for POM",    cs: "Linear" },
  { key: "emissive",     label: "Emissive",     hint: "glow / self-illum",  cs: "sRGB" },
];

function ImportModal({ onClose, layerId }) {
  const B = window.ALandEditor;
  const materials = (B && B.getMaterials) ? B.getMaterials() : [];
  const [active, setActive] = useState(materials[0] ? materials[0].name : null);
  const [step, setStep] = useState("browse"); // "browse" (pick) | "configure" (New Material editor)
  const sel = materials.find(m => m.name === active) || null;

  // New Material form state.
  const [matName, setMatName] = useState("");
  const [matTiling, setMatTiling] = useState(4);
  const [slots, setSlots] = useState({});   // key -> { file, url }
  const [normalFlipY, setNormalFlipY] = useState(false);  // GL(+Y) default; true = DX(-Y) source
  const [ormRouting, setOrmRouting] = useState({ ao: "r", rough: "g", metal: "b" });
  const [preview, setPreview] = useState(null);   // { preview, maps, megabytes, width, height, channels }
  const [busy, setBusy] = useState(false);

  // Live material-ball preview + stats: re-render (debounced) whenever the assigned maps,
  // the normal flip, or ORM routing change, while the Configure editor is open.
  useEffect(() => {
    if (step !== "configure" || !B || !B.renderMaterialPreview) return;
    const files = {};
    Object.keys(slots).forEach(k => { if (slots[k]) files[k] = slots[k].file; });
    let cancelled = false;
    const t = setTimeout(() => {
      B.renderMaterialPreview(files, { normalFlipY }).then(r => { if (!cancelled) setPreview(r); }).catch(() => {});
    }, 160);
    return () => { cancelled = true; clearTimeout(t); };
  }, [slots, step, normalFlipY, ormRouting]);
  const fileRef = useRef(null);
  const pickTarget = useRef(null);
  const slotsRef = useRef(slots); slotsRef.current = slots;
  useEffect(() => () => {   // revoke preview object-URLs on unmount
    Object.keys(slotsRef.current).forEach(k => slotsRef.current[k] && URL.revokeObjectURL(slotsRef.current[k].url));
  }, []);

  const setSlot = (key, file) => {
    setSlots(p => {
      if (p[key]) URL.revokeObjectURL(p[key].url);
      const next = { ...p };
      if (file) next[key] = { file, url: URL.createObjectURL(file) };
      else delete next[key];
      return next;
    });
  };
  const canCreate = Object.keys(slots).length > 0 && !busy;
  const create = () => {
    setBusy(true);
    const files = {};
    Object.keys(slots).forEach(k => { if (slots[k]) files[k] = slots[k].file; });
    const finish = (res) => {
      setBusy(false);
      if (res && layerId && B && B.layers && B.layers.setTextureMaterial) B.layers.setTextureMaterial(layerId, res.name);
      onClose();
    };
    if (B && B.importMaterial) {
      B.importMaterial({ name: matName || "Imported Material", tiling: matTiling, files,
                         normalFlipY, ormRouting })
        .then(finish).catch((err) => { console.error("[a-land editor] material import failed:", err); finish(null); });
    } else finish(null);
  };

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

  // New Material editor (add-new only): per-map slot list. Click a slot → file dialog;
  // maps are decoded + injected live into the MaterialLibrary on Create. Configure once;
  // afterwards the material lives in the library and you just pick it from Browse.
  const csChip = (cs) => (
    <span style={{ fontSize: 9, padding: "1px 5px", borderRadius: 3, color: "var(--text-faint)",
                   border: "1px solid var(--border)", letterSpacing: ".04em" }}>{cs}</span>
  );
  const RGB = ["r", "g", "b"];
  const routeChip = (label, key) => (
    <button key={key} title={`${label} source channel`}
            onClick={(e) => { e.stopPropagation();
              setOrmRouting(p => ({ ...p, [key]: RGB[(RGB.indexOf(p[key]) + 1) % 3] })); }}
            style={{ fontSize: 9, padding: "2px 6px", borderRadius: 3, cursor: "pointer",
                     border: "1px solid var(--border)", background: "var(--bg2)", color: "var(--text)" }}>
      {ormRouting[key].toUpperCase()}▸{label}
    </button>
  );
  const stat = (label, value) => (
    <div style={{ border: "1px solid var(--border)", borderRadius: 5, padding: "5px 8px" }}>
      <div style={{ fontSize: 9, color: "var(--text-faint)", textTransform: "uppercase", letterSpacing: ".06em" }}>{label}</div>
      <div style={{ fontSize: 12, color: "var(--text)" }}>{value}</div>
    </div>
  );
  const configure = () => (
    <div className="mbody" style={{ gridTemplateColumns: "1fr" }}>
      <div style={{ padding: 16, display: "grid", gridTemplateColumns: "260px 1fr", gap: 16, overflowY: "auto" }}>
        {/* Preview ball + stats + name/tiling */}
        <div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
          <div style={{ aspectRatio: "1 / 1", borderRadius: 6, border: "1px solid var(--border)", background: "#0e1014",
                        display: "flex", alignItems: "center", justifyContent: "center", overflow: "hidden" }}>
            {preview && preview.preview
              ? <img src={preview.preview} alt="material preview" style={{ width: "100%", height: "100%", objectFit: "contain" }} />
              : <span style={{ color: "var(--text-faint)", fontSize: 11 }}>assign maps to preview</span>}
          </div>
          <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 6 }}>
            {stat("Maps", preview ? String(preview.maps) : "0")}
            {stat("Est. VRAM", preview && preview.megabytes ? `~${preview.megabytes.toFixed(1)} MB` : "—")}
            {stat("Resolution", preview && preview.width ? `${preview.width}²` : "—")}
            {stat("Format", "PBR · array")}
          </div>
          {/* Detected channels */}
          <div style={{ display: "flex", flexWrap: "wrap", gap: 4 }}>
            {MAT_SLOTS.map(s => {
              const on = preview && preview.channels && preview.channels[s.key === "displacement" ? "height" : s.key];
              return (
                <span key={s.key} style={{ fontSize: 9, padding: "2px 6px", borderRadius: 3,
                       border: "1px solid var(--border)", color: on ? "var(--text)" : "var(--text-faint)",
                       background: on ? "var(--bg2)" : "transparent" }}>
                  {on ? "●" : "○"} {s.label.replace(" packed", "")}
                </span>
              );
            })}
          </div>
          <label style={{ display: "flex", flexDirection: "column", gap: 4, fontSize: 11, color: "var(--text-dim)" }}>
            <span>Name</span>
            <input value={matName} onChange={(e) => setMatName(e.target.value)} placeholder="Imported Material"
                   style={{ background: "var(--bg2)", color: "var(--text)", border: "1px solid var(--border)",
                            borderRadius: 4, padding: "5px 8px", fontSize: 13 }} />
          </label>
          <label style={{ display: "flex", flexDirection: "column", gap: 4, fontSize: 11, color: "var(--text-dim)" }}>
            <span>Tiling — metres / repeat (triplanar)</span>
            <input type="number" min="0.1" step="0.1" value={matTiling}
                   onChange={(e) => setMatTiling(parseFloat(e.target.value) || 4)}
                   style={{ background: "var(--bg2)", color: "var(--text)", border: "1px solid var(--border)",
                            borderRadius: 4, padding: "5px 8px", fontSize: 13 }} />
          </label>
        </div>

        {/* Map slot list */}
        <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
          <div style={{ fontSize: 9.5, color: "var(--text-faint)", textTransform: "uppercase", letterSpacing: ".08em" }}>
            Material maps — {Object.keys(slots).length} assigned
          </div>
          {MAT_SLOTS.map(s => {
            const slot = slots[s.key];
            return (
              <div key={s.key}
                   style={{ display: "flex", alignItems: "center", gap: 10, padding: 7, borderRadius: 6,
                            border: "1px solid var(--border)", background: slot ? "var(--bg2)" : "transparent",
                            cursor: "pointer", opacity: s.future && !slot ? 0.7 : 1 }}
                   onClick={() => { pickTarget.current = s.key; if (fileRef.current) fileRef.current.click(); }}>
                <div style={{ width: 40, height: 40, borderRadius: 4, flex: "0 0 auto",
                              background: slot ? `center/cover no-repeat url(${slot.url})` : "#0e1014",
                              border: "1px solid var(--border)", display: "flex", alignItems: "center",
                              justifyContent: "center", color: "var(--text-faint)" }}>
                  {!slot && <I.Plus />}
                </div>
                <div style={{ minWidth: 0, flex: 1 }}>
                  <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
                    <span style={{ fontSize: 12, color: "var(--text)" }}>{s.label}</span>
                    {csChip(s.cs)}
                    {s.future && <span style={{ fontSize: 9, color: "var(--text-faint)" }}>soon</span>}
                  </div>
                  <div style={{ fontSize: 10, color: "var(--text-faint)", whiteSpace: "nowrap",
                                overflow: "hidden", textOverflow: "ellipsis" }}>
                    {slot ? slot.file.name : (s.future ? "captured for later — not lit yet" : s.hint)}
                  </div>
                  {/* Normal Y-flip toggle */}
                  {s.flip && (
                    <div style={{ marginTop: 4, display: "flex", gap: 4 }} onClick={(e) => e.stopPropagation()}>
                      {[["GL +Y", false], ["DX −Y", true]].map(([lbl, val]) => (
                        <button key={lbl} onClick={() => setNormalFlipY(val)}
                                style={{ fontSize: 9, padding: "2px 7px", borderRadius: 3, cursor: "pointer",
                                         border: "1px solid var(--border)", color: "var(--text)",
                                         background: normalFlipY === val ? "var(--accent,#6f8aa6)" : "transparent" }}>{lbl}</button>
                      ))}
                    </div>
                  )}
                  {/* ORM channel routing */}
                  {s.routing && slot && (
                    <div style={{ marginTop: 4, display: "flex", gap: 4 }}>
                      {routeChip("AO", "ao")}{routeChip("Rough", "rough")}{routeChip("Metal", "metal")}
                    </div>
                  )}
                </div>
                {slot && (
                  <button className="x" title="Remove" style={{ flex: "0 0 auto" }}
                          onClick={(e) => { e.stopPropagation(); setSlot(s.key, null); }}><I.Close /></button>
                )}
              </div>
            );
          })}
          <div title="More channel types are coming"
               style={{ fontSize: 10.5, color: "var(--text-faint)", padding: "4px 2px", cursor: "default" }}>
            + Add map channel <span style={{ opacity: 0.6 }}>(more types soon)</span>
          </div>
          <div style={{ fontSize: 11, color: "var(--text-faint)", lineHeight: 1.5, marginTop: 4 }}>
            Albedo is sRGB; the rest are linear. ORM packs AO·Rough·Metal (click the R/G/B
            chips to remap a non-standard channel order). Use DX −Y if a normal map renders
            inverted. Missing maps use neutral defaults. Configure once — the material then
            lives in the library to reuse.
          </div>
        </div>
      </div>
      <input ref={fileRef} type="file" accept="image/*" style={{ display: "none" }}
             onChange={(e) => {
               const f = e.target.files && e.target.files[0];
               if (f && pickTarget.current) setSlot(pickTarget.current, f);
               e.target.value = "";
             }} />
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
              <span className="hint">{busy ? "Importing…" : (canCreate ? "Maps ready — Create injects it live" : "Assign at least one map")}</span>
              <div className="grow" />
              <button className="btn" onClick={() => setStep("browse")}><I.Chev dir="left" /> Back</button>
              <button className="btn primary" disabled={!canCreate} onClick={create}>
                <I.Check /> Create{layerId ? " & Assign" : ""}
              </button>
            </>
          )}
        </div>
      </div>
    </div>
  );
}

// Shared browse-first library modal for Objects + Heightmaps. Same shell/CSS as the
// material modal (nav · gallery · preview · footer). Browse is the default and only step:
// pick from the library or Import a new asset. Per the agreed UX, there's no per-pick
// Configure here — heavy one-time setup (LOD/collider for objects) is captured at import
// later; placement/apply is deferred.
const ASSET_KINDS = {
  object: {
    title: "Objects", icon: "Objects", noun: "object", primary: "Use Object",
    accept: ".glb,.gltf,model/gltf-binary,model/gltf+json",
    lib: () => window.ALandEditor && window.ALandEditor.objects,
    meta: (a) => a.tris != null ? `${(a.tris/1000).toFixed(1)}k tris` : (a._failed ? "failed" : "loading…"),
    sub: (a) => a.size ? `${a.size.x.toFixed(1)}×${a.size.y.toFixed(1)}×${a.size.z.toFixed(1)} m` : "glTF",
    thumb: (a) => a.thumbnail,
  },
  heightmap: {
    title: "Heightmaps", icon: "Mountain", noun: "heightmap", primary: "Add Heightmap",
    accept: ".png,.tif,.tiff,.raw,.exr,image/*",
    lib: () => window.ALandEditor && window.ALandEditor.heightmaps,
    meta: (a) => a.width ? `${a.width}×${a.height}` : (a._failed ? "failed" : "loading…"),
    sub: () => "24-bit relief",
    thumb: (a) => a.preview,
  },
};

// Small labelled stat / control helpers for the object inspector.
const aStat = (label, value) => (
  <div style={{ border: "1px solid var(--border)", borderRadius: 5, padding: "5px 8px" }}>
    <div style={{ fontSize: 9, color: "var(--text-faint)", textTransform: "uppercase", letterSpacing: ".06em" }}>{label}</div>
    <div style={{ fontSize: 12, color: "var(--text)" }}>{value}</div>
  </div>
);
const aField = (label, control) => (
  <label style={{ display: "flex", flexDirection: "column", gap: 4, fontSize: 11, color: "var(--text-dim)" }}>
    <span>{label}</span>{control}
  </label>
);
const selStyle = { background: "var(--bg2)", color: "var(--text)", border: "1px solid var(--border)", borderRadius: 4, padding: "5px 8px", fontSize: 12 };

function AssetBrowseModal({ kind, onClose, onSelect }) {
  const cfg = ASSET_KINDS[kind] || ASSET_KINDS.object;
  const lib = cfg.lib();
  const [, force] = React.useReducer((x) => x + 1, 0);
  useEffect(() => { if (lib && lib.subscribe) return lib.subscribe(force); }, []);
  const assets = (lib && lib.getAssets) ? lib.getAssets() : [];
  const [activeId, setActiveId] = useState(null);
  const [view, setView] = useState("browse");     // "browse" | "inspect" (objects only)
  const [draftCfg, setDraftCfg] = useState({});
  const fileRef = useRef(null);
  const sel = assets.find(a => a.id === activeId) || null;
  const Ico = I[cfg.icon] || I.Folder;
  const canInspect = kind === "object";

  const onFiles = (e) => {
    const files = e.target.files;
    if (lib && files && files.length) lib.importFiles(files);
    e.target.value = "";
  };
  const use = () => { if (sel && onSelect) onSelect(sel.id, sel); onClose(); };
  const openInspect = () => { if (!sel) return; setDraftCfg({ ...(sel.config || {}) }); setView("inspect"); };
  const saveInspect = () => {
    if (sel && lib.setConfig) lib.setConfig(sel.id, draftCfg);
    if (sel && onSelect) onSelect(sel.id, sel);
    onClose();
  };
  const setCfg = (k, v) => setDraftCfg(p => ({ ...p, [k]: v }));
  const importedCount = assets.filter(a => a.kind === "Imported").length;

  // LOD rows: the embedded mesh (LOD0) plus auto placeholders when useLOD is on.
  const lodRows = (a, useLOD) => {
    const base = (a.lods && a.lods[0]) || { name: "LOD0", source: "mesh", tris: a.tris || 0, screen: 100 };
    const rows = [base];
    if (useLOD && base.tris) {
      [[1, 0.45, 45], [2, 0.18, 18], [3, 0.07, 7]].forEach(([i, f, s]) =>
        rows.push({ name: `LOD${i}`, source: "auto", tris: Math.round(base.tris * f), screen: s }));
    }
    return rows;
  };

  const browseBody = () => (
    <div className="mbody">
      <div className="nav">
        <div className="group">Library</div>
        <div className="nitem active"><I.Folder /><span>All {cfg.title}</span><span className="count">{assets.length}</span></div>
        <div className="group">Project</div>
        <div className="nitem"><I.Upload /><span>Imported</span><span className="count">{importedCount}</span></div>
        <div style={{ flex: 1 }} />
        <button className="btn sm" style={{ margin: 8 }} onClick={() => fileRef.current && fileRef.current.click()}>
          <I.Plus /> Import {cfg.noun}…
        </button>
        <input ref={fileRef} type="file" accept={cfg.accept} multiple style={{ display: "none" }} onChange={onFiles} />
      </div>

      <div className="gallery">
        <div className="ghead">
          <div className="search"><I.Search /><span>Search {cfg.title.toLowerCase()}…</span></div>
          <button className="btn sm" onClick={() => fileRef.current && fileRef.current.click()}><I.Plus /> Import</button>
        </div>
        <div className="ggrid">
          {assets.map(a => {
            const t = cfg.thumb(a);
            return (
              <div key={a.id} className={`gcard ${activeId === a.id ? "active" : ""}`}
                   onClick={() => setActiveId(a.id)} onDoubleClick={use}>
                <div className="thumb" style={{ background: "#0e1014", display: "flex", alignItems: "center", justifyContent: "center" }}>
                  {t ? <img src={t} alt={a.name} style={{ width: "100%", height: "100%", objectFit: "contain" }} />
                     : <span style={{ color: "var(--text-faint)", fontSize: 10 }}>{a._failed ? "✕" : "…"}</span>}
                </div>
                <div className="badge">{kind === "object" ? (a.format || "glTF").split(" ")[0] : "HM"}</div>
                <div className="lbl">
                  <div className="n">{a.name}</div>
                  <div className="k">{cfg.meta(a)}</div>
                </div>
              </div>
            );
          })}
          {assets.length === 0 && (
            <div style={{ padding: 16, color: "var(--text-faint)", fontSize: 12 }}>
              No {cfg.title.toLowerCase()} yet — Import to add to the library.
            </div>
          )}
        </div>
      </div>

      <div className="preview">
        <div className="pv" style={{ background: "#0e1014", display: "flex", alignItems: "center", justifyContent: "center" }}>
          {sel && cfg.thumb(sel)
            ? <img src={cfg.thumb(sel)} alt={sel.name} style={{ width: "100%", height: "100%", objectFit: "contain" }} />
            : <span style={{ color: "var(--text-faint)", fontSize: 11 }}>{sel ? "no preview" : "select an asset"}</span>}
        </div>
        <div className="pv-info">
          <div className="pk">{kind === "object" ? `Object · ${sel ? (sel.format || "glTF") : "glTF"}` : "Terrain · Heightmap"}</div>
          <div className="pn">{sel ? sel.name : "—"}</div>
        </div>
        <div style={{ padding: "0 12px 6px", fontSize: 9.5, color: "var(--text-faint)", textTransform: "uppercase", letterSpacing: ".08em" }}>Details</div>
        <div className="pv-channels">
          <div className="ch"><span className="sw" style={{ background: "#7a85b0" }} />{sel ? cfg.meta(sel) : "no selection"}</div>
          {sel && <div className="ch"><span className="sw" style={{ background: "#6f8aa6" }} />{cfg.sub(sel)}</div>}
          {sel && kind === "object" && sel.materials != null &&
            <div className="ch"><span className="sw" style={{ background: "#a68a6f" }} />{sel.materials} material{sel.materials === 1 ? "" : "s"} · {sel.verts || 0} verts</div>}
        </div>
        {canInspect && sel &&
          <button className="btn sm" style={{ margin: "8px 12px" }} onClick={openInspect}><I.Cog /> Configure import…</button>}
      </div>
    </div>
  );

  const inspect = () => {
    const a = sel || {};
    const useLOD = draftCfg.useLOD !== false;
    return (
      <div className="mbody" style={{ gridTemplateColumns: "1fr" }}>
        <div style={{ padding: 16, display: "grid", gridTemplateColumns: "240px 1fr", gap: 16, overflowY: "auto" }}>
          {/* Preview + mesh stats */}
          <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
            <div style={{ aspectRatio: "1 / 1", borderRadius: 6, border: "1px solid var(--border)", background: "#0e1014",
                          display: "flex", alignItems: "center", justifyContent: "center", overflow: "hidden" }}>
              {a.thumbnail ? <img src={a.thumbnail} alt={a.name} style={{ width: "100%", height: "100%", objectFit: "contain" }} />
                           : <span style={{ color: "var(--text-faint)", fontSize: 11 }}>no preview</span>}
            </div>
            <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 6 }}>
              {aStat("Triangles", a.tris != null ? a.tris.toLocaleString() : "—")}
              {aStat("Vertices", a.verts != null ? a.verts.toLocaleString() : "—")}
              {aStat("Materials", a.materials != null ? String(a.materials) : "—")}
              {aStat("Format", a.format || "glTF")}
              {aStat("Bounds", a.size ? `${a.size.x.toFixed(1)}×${a.size.y.toFixed(1)}×${a.size.z.toFixed(1)} m` : "—")}
              {aStat("Source", a.kind || "—")}
            </div>
          </div>

          {/* Import options + LOD table */}
          <div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
            <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 10 }}>
              {aField("Collider", (
                <select style={selStyle} value={draftCfg.collider || "box"} onChange={(e) => setCfg("collider", e.target.value)}>
                  {["none", "box", "sphere", "capsule", "convex", "mesh"].map(o => <option key={o} value={o}>{o[0].toUpperCase() + o.slice(1)}</option>)}
                </select>
              ))}
              {aField("Pivot", (
                <select style={selStyle} value={draftCfg.pivot || "center"} onChange={(e) => setCfg("pivot", e.target.value)}>
                  {["center", "bottom", "origin"].map(o => <option key={o} value={o}>{o[0].toUpperCase() + o.slice(1)}</option>)}
                </select>
              ))}
              {aField("Up axis", (
                <div style={{ display: "flex", gap: 4 }}>
                  {["y", "z"].map(o => (
                    <button key={o} onClick={() => setCfg("upAxis", o)}
                            style={{ ...selStyle, cursor: "pointer", flex: 1,
                                     background: (draftCfg.upAxis || "y") === o ? "var(--accent,#6f8aa6)" : "var(--bg2)" }}>{o.toUpperCase()}</button>
                  ))}
                </div>
              ))}
              {aField("Level of detail", (
                <button onClick={() => setCfg("useLOD", !useLOD)}
                        style={{ ...selStyle, cursor: "pointer", textAlign: "left",
                                 background: useLOD ? "var(--accent,#6f8aa6)" : "var(--bg2)" }}>
                  {useLOD ? "Auto-generate LODs" : "Single LOD"}
                </button>
              ))}
            </div>

            {/* LOD table */}
            <div style={{ border: "1px solid var(--border)", borderRadius: 6, overflow: "hidden" }}>
              <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr 1fr 1fr", fontSize: 9.5, color: "var(--text-faint)",
                            padding: "5px 10px", textTransform: "uppercase", letterSpacing: ".06em", borderBottom: "1px solid var(--border)" }}>
                <span>LOD</span><span>Source</span><span>Tris</span><span>Screen</span>
              </div>
              {lodRows(a, useLOD).map((r, i) => (
                <div key={r.name} style={{ display: "grid", gridTemplateColumns: "1fr 1fr 1fr 1fr", fontSize: 12, color: "var(--text)",
                                           padding: "6px 10px", background: i % 2 ? "transparent" : "var(--bg2)" }}>
                  <span>{r.name}</span>
                  <span style={{ color: r.source === "auto" ? "var(--text-faint)" : "var(--text)" }}>{r.source === "auto" ? "auto (decimate)" : "embedded"}</span>
                  <span>{(r.tris / 1000).toFixed(1)}k</span>
                  <span>{r.screen}%</span>
                </div>
              ))}
            </div>
            <div style={{ fontSize: 11, color: "var(--text-faint)", lineHeight: 1.5 }}>
              Set up once at import — collider, pivot, orientation and LOD policy are stored on
              the asset and reused wherever you place it. (LOD decimation + placement run later.)
            </div>
          </div>
        </div>
      </div>
    );
  };

  const inspecting = view === "inspect" && canInspect && sel;

  return (
    <div className="scrim" onClick={onClose}>
      <div className="modal" onClick={(e) => e.stopPropagation()}>
        <div className="mtitle">
          <Ico />
          <span className="t">{inspecting ? `Configure · ${sel.name}` : cfg.title}</span>
          <div className="grow" />
          <button className="x" onClick={onClose}><I.Close /></button>
        </div>

        {inspecting ? inspect() : browseBody()}

        <div className="mfoot">
          {inspecting ? (
            <>
              <span className="hint">One-time import setup</span>
              <div className="grow" />
              <button className="btn" onClick={() => setView("browse")}><I.Chev dir="left" /> Back</button>
              <button className="btn primary" onClick={saveInspect}><I.Check /> Save & Use</button>
            </>
          ) : (
            <>
              <span className="hint">{sel ? sel.name : `Pick a ${cfg.noun}, or Import a new one`}</span>
              <div className="grow" />
              <button className="btn" onClick={onClose}>Cancel</button>
              {canInspect && <button className="btn" disabled={!sel} onClick={openInspect}><I.Cog /> Configure</button>}
              <button className="btn primary" disabled={!sel} onClick={use}><I.Check /> {cfg.primary}</button>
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
window.AssetBrowseModal = AssetBrowseModal;
window.BakePopover = BakePopover;
window.ResizePopover = ResizePopover;
window.UndoLimitModal = UndoLimitModal;
