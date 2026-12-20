/* Modals — Import Textures, Bake Popover, Resize Canvas */

// matGrad (material swatch fallback) is shared from leftrail.jsx.

/* Material picker + importer. Opened from a texture layer's thumbnail (double-click)
   with that layer as `layerId`; "Browse" lists the project's real materials and
   selecting one assigns it to the layer. "New Material" → Configure (the file-slot /
   ORM / name editor) lands in T3.2 — placeholder for now. */
// Per-map slots in the New Material editor (the mockup's slot list). Each is optional; the
// runtime substitutes a neutral default. `cs` is the color space chip; `normal` adds a
// GL/DX Y-flip toggle; `orm` adds R/G/B channel-routing chips; `emissive` adds a Glow (nits)
// field — the terrain lights it (packed into the height array's spare channels).
// Per-map slots in the OBJECT inspector's Materials tab — the channels you can hand-assign to
// an imported mesh's material slot. Deliberately NOT the same list (or the same renderer) as
// MAT_SLOTS above: terrain materials are library objects with ORM channel routing and a
// {current:true} "already saved" state, and folding the two together would mean reworking a
// working modal for the sake of shared markup. `prop` names the three.js slot(s) this lands in.
// ONE surface slot, not two. ORM packed and a lone greyscale roughness map are the same thing
// to three — a texture read for AO in R, roughness in G, metalness in B — so two rows just asked
// which of two identical-looking slots to drop the same file into. Which channels a given map
// supplies is a property OF the map (auto-detected on assign, overridable), and anything it does
// not supply falls back to a flat slider.
import React, { useEffect, useRef, useState } from "react";
import { I } from "./icons.jsx";
import { intlLocale, rich, t as T, tn, tp } from "./i18n.js";
import { InfoTip, Seg, Slider, matGrad } from "./leftrail.jsx";
import { TextureCompressionSelect } from "./texture-compression.jsx";
import { useTranslation } from "react-i18next";

const OBJ_MAT_SLOTS = [
  { key: "albedo",   label: tn("Albedo"),   hint: tn("base colour — alpha carries the cutout shape"), cs: "sRGB"   },
  { key: "normal",   label: tn("Normal"),   hint: tn("tangent-space"),                                cs: "Linear", flip: true },
  { key: "orm",      label: tn("Surface"),  hint: tn("AO · Roughness · Metalness"),                   cs: "Linear", orm: true },
  { key: "emissive", label: tn("Emissive"), hint: tn("glow / self-illum"),                            cs: "sRGB"   },
];
// Which ORM channel each routing chip drives, and the flat fallback it hides when it's on.
// AO has no scalar in three (only aoMapIntensity), so it is map-or-nothing with no slider.
const ORM_CHANNELS = [
  { key: "ormAo",    label: tn("AO"),        src: "R", value: null },
  { key: "ormRough", label: tn("Roughness"), src: "G", value: "roughnessValue", dflt: 1 },
  { key: "ormMetal", label: tn("Metalness"), src: "B", value: "metalnessValue", dflt: 0 },
];
// No .tga: the importer's file pool accepts it, but TextureLoader hands it to the browser's
// image decoder, which has no TGA support — it would fail silently at assign time.
const OBJ_TEX_ACCEPT = ".png,.jpg,.jpeg,.webp,.bmp,.gif";

// Colour-space chip (ImportModal has its own local copy for the terrain slot grid).
const csChip = (cs) => (
  <span style={{ fontSize: 9, padding: "1px 5px", borderRadius: 3, color: "var(--text-faint)",
                 border: "1px solid var(--border)", letterSpacing: ".04em" }}>{cs}</span>
);

// A 48² preview drawn off whatever texture is actually on the live material, so the row shows
// the mesh's current state rather than what the config claims. Returns null for an undecoded or
// canvas-tainted image, which the caller renders as an empty slot.
//
// CACHED BY TEXTURE IDENTITY. Dragging the roughness slider re-renders this pane on every tick,
// and a fresh drawImage + toDataURL per slot per tick (5 slots × N materials) is enough to make
// the drag stutter. The key is the texture object itself: assigning a new map mints a new
// Texture, so the cache invalidates exactly when the picture changes. WeakMap so a replaced
// texture doesn't pin its data URL forever.
const _objTexThumbs = new WeakMap();
function objTexThumb(tex) {
  const img = tex && tex.image;
  if (!img || !img.width) return null;
  if (_objTexThumbs.has(tex)) return _objTexThumbs.get(tex);
  let out = null;
  try {
    const cv = document.createElement("canvas");
    cv.width = 48; cv.height = 48;
    cv.getContext("2d").drawImage(img, 0, 0, 48, 48);
    out = cv.toDataURL();
  } catch (e) { out = null; }
  _objTexThumbs.set(tex, out);
  return out;
}

// Show the "Movement — underfoot" section in the material editor (see the note where it is used).
const SHOW_MOVEMENT_EDITOR = false;

const MAT_SLOTS = [
  { key: "albedo",       label: tn("Albedo"),       hint: tn("base color"),         cs: "sRGB"   },
  { key: "normal",       label: tn("Normal"),       hint: tn("tangent-space"),      cs: "Linear", flip: true },
  { key: "orm",          label: tn("ORM packed"), short: tn("ORM"),   hint: tn("AO · Rough · Metal"), cs: "Linear", routing: true },
  { key: "displacement", label: tn("Displacement"), hint: tn("height, for POM"),    cs: "Linear" },
  { key: "emissive",     label: tn("Emissive"),     hint: tn("glow / self-illum"),  cs: "sRGB" },
];

function ImportModal({ onClose, layerId, onPick, pickLabel }) {
  // Two ways to PICK rather than browse: a texture layer (layerId) or any caller that just wants a
  // material name back (onPick — the road tool's Surface Material strip).
  const picking = !!(layerId || onPick);
  const { t } = useTranslation();
  const B = window.ALandEditor;
  const [version, setVersion] = useState(0);            // bump to re-read the (non-reactive) library
  const bumpVersion = () => setVersion(v => v + 1);
  const materials = (B && B.getMaterials) ? B.getMaterials() : [];
  const folders = (B && B.materialFolders) ? B.materialFolders.getFolders() : [];
  const [active, setActive] = useState(materials[0] ? materials[0].name : null);
  const [step, setStep] = useState("browse"); // "browse" (pick) | "configure" (new/edit editor)
  const [activeFolder, setActiveFolder] = useState("all"); // nav filter: "all" | folder id
  const [query, setQuery] = useState("");
  const [thumbs, setThumbs] = useState({});   // material NAME -> preview-ball dataURL (indices shift when one is deleted)
  const sel = materials.find(m => m.name === active) || null;

  // Configure-form state.
  const [editingIndex, setEditingIndex] = useState(null);  // null = New; else editing that material
  const [matName, setMatName] = useState("");
  const [matTilingStr, setMatTilingStr] = useState("4");   // raw string so the field can be cleared
  const [matDispStr, setMatDispStr] = useState("0.15");    // displacement relief depth (m), raw string
  // Height-blend strength. BLANK = auto: on at 0.3 for a material that ships a height map,
  // off for one that doesn't, so this normally needs no attention at all. A number pins it
  // (including 0, which forces a plain cross-fade on a material that does have relief).
  const [matHBStr, setMatHBStr] = useState("");
  // Emissive strength in nits. BLANK = the library default (MaterialLibrary.DEFAULT_EMISSIVE_NITS).
  const [matEmisStr, setMatEmisStr] = useState("");
  const [matFolder, setMatFolder] = useState(null);
  const [slots, setSlots] = useState({});   // key -> { file, url } (new pick) | { current:true } (existing)
  const [normalFlipY, setNormalFlipY] = useState(false);   // GL(+Y) default; true = DX(-Y) source
  const [matStochastic, setMatStochastic] = useState(true);   // stochastic tiling: on unless the pattern must line up
  const [ormRouting, setOrmRouting] = useState({ ao: "r", rough: "g", metal: "b" });
  // Acoustic profile — lives ON the material (the painted splat spatializes it; nothing to
  // paint twice). surfaceType picks a preset row; the custom toggles override per property:
  // absorption {low,mid,high} (energy eaten per reflection), scattering (specular slapback ↔
  // diffuse wash — auto-derivable from the displacement map's macro roughness), transmission
  // {low,mid,high} (through ~1 m of the surface; bass leaks first). Consumed by the sound
  // probe bake + soundscape export.
  const [matSurface, setMatSurface] = useState("");        // "" = default
  const [matCredit, setMatCredit] = useState(null);        // {author, url, license} | null
  const [matAcousticOn, setMatAcousticOn] = useState(false);
  const [matAbs, setMatAbs] = useState({ low: 30, mid: 30, high: 30 });
  const [matScatterAuto, setMatScatterAuto] = useState(true);   // derive from displacement at save
  const [matScatter, setMatScatter] = useState(null);      // % | null = preset/underived
  const [matTransOn, setMatTransOn] = useState(false);
  const [matTrans, setMatTrans] = useState({ low: 10, mid: 5, high: 2 });
  const [deriving, setDeriving] = useState(false);
  // Preset row for the picked surface type (scattering/transmission placeholders + trans seeds).
  const acousticPreset = (type) => {
    const AC = (typeof ALand !== "undefined") && ALand.core && ALand.core.acoustics;
    return (AC && AC.TABLE && (AC.TABLE[type] || AC.TABLE["default"])) ||
           { scattering: 0.4, transmission: { low: 0.1, mid: 0.05, high: 0.02 } };
  };
  // Movement profile — the same painted surface's response to a BODY (the navmesh/avatar
  // side): friction (walk/slide), sink + print deformation, drag/suction (mud squelch),
  // avatar wet/dirt accrual. The shared surfaceType above picks the preset row; the
  // custom toggle overrides the whole block (seeded from the preset for editing).
  const [matMoveOn, setMatMoveOn] = useState(false);
  const [matMove, setMatMove] = useState(null);   // full struct in native units | null
  const movementPreset = (type) => {
    const MV = (typeof ALand !== "undefined") && ALand.core && ALand.core.movement;
    return (MV && MV.TABLE && (MV.TABLE[type] || MV.TABLE["default"])) ||
           { staticFriction: 0.75, kineticFriction: 0.55, sinkDepthM: 0.01, maxSinkM: 0.05,
             drag: 0.2, suction: 0.1, restitution: 0.15, squish: 0.3, reboundTimeS: 30,
             wetnessRate: 0.02, soilingRate: 0.02, animTag: "default" };
  };
  const [preview, setPreview] = useState(null);
  const [busy, setBusy] = useState(false);
  const [attempted, setAttempted] = useState(false);       // show validation marks after a submit try
  const isEdit = editingIndex != null;

  const previewHostRef = useRef(null);   // live MaterialPreview canvas mounts here (Configure)
  const browsePreviewRef = useRef(null); // …and here (Browse preview pane)
  const fileRef = useRef(null);
  const pickTarget = useRef(null);
  const slotsRef = useRef(slots); slotsRef.current = slots;
  const revokeAll = () => Object.keys(slotsRef.current).forEach(k =>
    slotsRef.current[k] && slotsRef.current[k].url && URL.revokeObjectURL(slotsRef.current[k].url));

  // Live folder list: re-render when folders change elsewhere.
  useEffect(() => {
    if (!B || !B.materialFolders) return;
    return B.materialFolders.subscribe(bumpVersion);
  }, []);

  // Lazily render a preview ball per material for the gallery cards + preview pane.
  useEffect(() => {
    if (step !== "browse" || !B || !B.getMaterialThumb) return;
    const next = {};
    materials.forEach(m => { const t = m.thumb || B.getMaterialThumb(m.index); if (t) next[m.name] = t; });
    setThumbs(next);
  }, [step, version, materials.map(m => m.name).join("\n")]); // eslint-disable-line

  // Mount the interactive material-ball viewport into the Configure pane (drag to orbit,
  // scroll to zoom). One persistent canvas lives in the bridge; we just attach/detach it.
  useEffect(() => {
    if (step !== "configure" || !B || !B.materialPreview || !previewHostRef.current) return;
    B.materialPreview.mount(previewHostRef.current);
    return () => { if (B && B.materialPreview) B.materialPreview.unmount(); };
  }, [step]);

  // Live preview + stats: swap the ball's maps (debounced) on any map/flip/route change. In
  // Edit mode, baseIndex feeds the material's retained sources so unchanged maps still show.
  useEffect(() => {
    if (step !== "configure" || !B || !B.materialPreview) return;
    const files = {};
    Object.keys(slots).forEach(k => { if (slots[k] && slots[k].file) files[k] = slots[k].file; });
    let cancelled = false;
    const t = setTimeout(() => {
      B.materialPreview.update(files, { normalFlipY, baseIndex: isEdit ? editingIndex : null })
        .then(r => { if (!cancelled) setPreview(r); }).catch(() => {});
    }, 160);
    return () => { cancelled = true; clearTimeout(t); };
  }, [slots, step, normalFlipY, ormRouting, editingIndex]);

  // Browse preview pane: mount the SAME interactive ball (one shared canvas) so you can
  // rotate/zoom the selected material here too. Mount on entering Browse; swap maps when the
  // selection changes (baseIndex feeds the material's retained sources).
  useEffect(() => {
    if (step !== "browse" || !B || !B.materialPreview || !browsePreviewRef.current) return;
    B.materialPreview.mount(browsePreviewRef.current);
    return () => { if (B && B.materialPreview) B.materialPreview.unmount(); };
  }, [step]);
  useEffect(() => {
    if (step !== "browse" || !B || !B.materialPreview || !sel) return;
    B.materialPreview.update({}, { baseIndex: sel.index }).catch(() => {});
  }, [step, sel ? sel.index : null, sel ? sel.name : null, version]);

  useEffect(() => revokeAll, []);   // revoke object-URLs on unmount

  const setSlot = (key, file) => {
    setSlots(p => {
      if (p[key] && p[key].url) URL.revokeObjectURL(p[key].url);
      const next = { ...p };
      if (file) next[key] = { file, url: URL.createObjectURL(file) };
      else delete next[key];
      return next;
    });
  };

  const DANGER = "var(--danger, #d9655f)";

  // Material delete. The library's ids are baked into every splat texel, so removing one
  // renumbers the world: B.removeMaterial rewrites every index tile at every LOD and only
  // then compacts the library. That sweep must not be interrupted, hence the hard confirm and
  // the busy lock (delBusy holds a "n/total" progress string while it runs).
  const [delBusy, setDelBusy] = useState(null);
  const removeSelected = (m) => {
    if (!m || delBusy) return;
    if (!B || !B.removeMaterial) { console.warn("[a-faraway-land editor] removeMaterial unavailable"); return; }
    const msg = t("Delete \"{name}\"?\n\nThis rewrites every splat tile in the world to renumber the remaining materials. Anywhere this material was painted falls back to whatever is underneath.\n\nIt cannot be interrupted and cannot be undone.", { name: m.name });
    if (!window.confirm(msg)) return;
    setDelBusy("0%");
    B.removeMaterial(m.index, (done, total) => setDelBusy(Math.round(done / total * 100) + "%"))
      .then((res) => {
        setDelBusy(null);
        if (!res) return;   // refused (e.g. the project has no index tiles yet) — bridge logged why
        if (active === m.name) setActive(null);
        bumpVersion();
      })
      .catch((err) => { console.error("[a-faraway-land editor] material delete failed:", err); setDelBusy(null); });
  };

  const resetForm = () => {
    revokeAll();
    setSlots({}); setMatName(""); setMatTilingStr("4"); setMatDispStr("0.15"); setMatHBStr(""); setMatEmisStr("");
    setNormalFlipY(false); setMatStochastic(true);
    setOrmRouting({ ao: "r", rough: "g", metal: "b" }); setMatFolder(null);
    setMatSurface(""); setMatCredit(null); setMatAcousticOn(false); setMatAbs({ low: 30, mid: 30, high: 30 });
    setMatScatterAuto(true); setMatScatter(null); setMatTransOn(false); setMatTrans({ low: 10, mid: 5, high: 2 });
    setMatMoveOn(false); setMatMove(null);
    setEditingIndex(null); setAttempted(false); setPreview(null);
  };

  const openNew = () => {
    resetForm();
    setMatFolder(activeFolder !== "all" ? activeFolder : null);  // land new material in the open folder
    setStep("configure");
  };

  // Re-open Configure for an existing material: seed the form from its stored config + maps.
  const openEdit = (m) => {
    if (!m) return;
    revokeAll();
    const seed = {};
    const mapThumbs = (B && B.getMaterialMapThumbs) ? B.getMaterialMapThumbs(m.index) : {};
    [["albedo", "albedo"], ["normal", "normal"], ["orm", "orm"], ["displacement", "height"], ["emissive", "emissive"]]
      .forEach(([slotKey, mapKey]) => {
        if (m.maps && m.maps[mapKey]) seed[slotKey] = { current: true, thumb: mapThumbs[mapKey] || null };
      });
    setSlots(seed);
    setMatName(m.name);
    setMatTilingStr(String(m.tiling));
    setMatStochastic(m.stochasticTiling !== false);
    setMatDispStr(String(m.displacementScale != null ? m.displacementScale : 0.15));
    setMatHBStr(m.heightBlendExplicit ? String(m.heightBlend) : "");
    setMatEmisStr(m.emissiveIntensity != null ? String(m.emissiveIntensity) : "");
    setNormalFlipY(!!m.normalFlipY);
    setOrmRouting(m.ormRouting || { ao: "r", rough: "g", metal: "b" });
    setMatFolder(m.folder || null);
    setMatSurface(m.surfaceType || "");
    setMatCredit(m.credit || null);
    //Seed from either acoustic shape: v2 nested { absorption, scattering, transmission,
    //scatterAuto } or the original flat { low, mid, high } (absorption-only override).
    const ac = m.acoustic || {};
    const abs = ac.absorption || ((ac.low != null || ac.mid != null || ac.high != null) ? ac : null);
    setMatAcousticOn(!!abs);
    setMatAbs(abs
      ? { low: Math.round((abs.low || 0) * 100), mid: Math.round((abs.mid || 0) * 100), high: Math.round((abs.high || 0) * 100) }
      : { low: 30, mid: 30, high: 30 });
    setMatScatterAuto(ac.scattering == null || ac.scatterAuto !== false);
    setMatScatter(ac.scattering != null ? Math.round(ac.scattering * 100) : null);
    setMatTransOn(!!ac.transmission);
    setMatTrans(ac.transmission
      ? { low: Math.round((ac.transmission.low || 0) * 100), mid: Math.round((ac.transmission.mid || 0) * 100), high: Math.round((ac.transmission.high || 0) * 100) }
      : { low: 10, mid: 5, high: 2 });
    //Movement: seed the full struct preset-first so partial stored overrides display complete.
    const mv = m.movement || null;
    setMatMoveOn(!!mv);
    setMatMove(mv ? { ...movementPreset(m.surfaceType || "default"), ...mv } : null);
    setEditingIndex(m.index);
    setAttempted(false); setPreview(null);
    setStep("configure");
  };

  // Validation: a material needs an albedo map; a NEW one also needs a name (edit keeps its).
  const hasAlbedo = !!slots.albedo;
  const nameOk = isEdit || matName.trim().length > 0;
  const errName = !nameOk, errAlbedo = !hasAlbedo;
  const canSubmit = hasAlbedo && nameOk && !busy;

  const submit = () => {
    setAttempted(true);
    if (!canSubmit) return;
    setBusy(true);
    const files = {};
    Object.keys(slots).forEach(k => { if (slots[k] && slots[k].file) files[k] = slots[k].file; });
    const tn = parseFloat(matTilingStr);
    const tiling = (isFinite(tn) && tn > 0) ? tn : 8;
    const dn = parseFloat(matDispStr);
    const displacementScale = (isFinite(dn) && dn >= 0) ? dn : 0.15;
    // Blank = auto: send NULL, not undefined. updateMaterial reads undefined as "this edit
    // didn't touch the field", so undefined could set the explicit flag but never clear it —
    // a material handed a strength by hand could never be given back to the automatic default.
    const hn = parseFloat(matHBStr);
    const heightBlend = (matHBStr.trim() !== "" && isFinite(hn) && hn >= 0) ? Math.min(1, hn) : null;
    // Same blank-means-default rule for the glow. And a removed Emissive slot on an edit really
    // removes the map: a missing pick otherwise means "keep what it had".
    const en = parseFloat(matEmisStr);
    const emissiveIntensity = (matEmisStr.trim() !== "" && isFinite(en) && en >= 0) ? en : null;
    const clearEmissive = isEdit && !slots.emissive;
    const done = (res) => {
      setBusy(false); bumpVersion();
      if (res) setActive(res.name);
      setStep("browse"); resetForm();   // back to the library; assign from there if you want
    };
    const fail = (err) => { console.error("[a-faraway-land editor] material save failed:", err); done(null); };
    // Acoustics: per-property overrides win; else the surface-type preset row; null clears
    // everything back to the preset (update path). Auto scattering derives from the
    // displacement map at save time (the table can't know THIS material's roughness).
    const surfaceType = matSurface || null;
    const buildAcoustic = (derivedS) => {
      const a = {};
      if (matAcousticOn) a.absorption = { low: matAbs.low / 100, mid: matAbs.mid / 100, high: matAbs.high / 100 };
      if (matScatterAuto) {
        if (derivedS != null) { a.scattering = derivedS; a.scatterAuto = true; }
      } else if (matScatter != null) {
        a.scattering = matScatter / 100;
      }
      if (matTransOn) a.transmission = { low: matTrans.low / 100, mid: matTrans.mid / 100, high: matTrans.high / 100 };
      return Object.keys(a).length ? a : null;
    };
    const hasHeightSource = !!(files.displacement || (isEdit && slots.displacement));
    const deriveP = (matScatterAuto && hasHeightSource && B && B.deriveMaterialScattering)
      ? B.deriveMaterialScattering({
          file: files.displacement || null,
          index: (!files.displacement && isEdit) ? editingIndex : null,
          displacementScale, tiling
        })
      : Promise.resolve(null);
    // Movement: the custom toggle serializes the whole block (preset-seeded); off = null
    // clears back to the surface-type row (update path).
    const movement = (matMoveOn && matMove) ? { ...matMove } : null;
    deriveP.then((derivedS) => {
      const acoustic = buildAcoustic(derivedS);
      if (isEdit && B && B.updateMaterial) {
        B.updateMaterial({ index: editingIndex, tiling, stochasticTiling: matStochastic, displacementScale, heightBlend, emissiveIntensity, clearEmissive, folder: matFolder, normalFlipY, ormRouting, surfaceType, acoustic, movement, credit: matCredit, files }).then(done).catch(fail);
      } else if (B && B.importMaterial) {
        B.importMaterial({ name: matName.trim() || "Imported Material", tiling, stochasticTiling: matStochastic, displacementScale, heightBlend, emissiveIntensity, folder: matFolder, normalFlipY, ormRouting, surfaceType, acoustic, movement, credit: matCredit, files }).then(done).catch(fail);
      } else done(null);
    }).catch(fail);
  };

  const assign = () => {
    if (onPick && sel) onPick(sel.name);
    else if (layerId && sel && B && B.layers && B.layers.setTextureMaterial) {
      B.layers.setTextureMaterial(layerId, sel.name);
    }
    onClose();
  };

  const newFolder = () => {
    const name = window.prompt(t("Folder name"), t("New Folder"));
    if (name && B && B.materialFolders) { B.materialFolders.createFolder(name.trim() || t("New Folder")); bumpVersion(); }
  };
  const renameFolder = (f) => {
    const name = window.prompt(t("Rename folder"), f.name);
    if (name && B && B.materialFolders) { B.materialFolders.renameFolder(f.id, name.trim() || f.name); bumpVersion(); }
  };
  const deleteFolder = (f) => {
    if (B && B.materialFolders) { B.materialFolders.deleteFolder(f.id); if (activeFolder === f.id) setActiveFolder("all"); bumpVersion(); }
  };

  // Visible cards: a folder filter normally, but a search query goes GLOBAL (across folders).
  const q = query.trim().toLowerCase();
  const visible = materials.filter(m =>
    q ? m.name.toLowerCase().includes(q) : (activeFolder === "all" || (m.folder || null) === activeFolder));

  const thumbBg = (m) => thumbs[m.name]
    ? `#0e1014 center/cover no-repeat url(${thumbs[m.name]})`
    : matGrad(m.name);

  const browse = () => (
    <div className="mbody">
      <div className="nav">
        <div className="group">{t("Library")}</div>
        <div className={`nitem ${activeFolder === "all" ? "active" : ""}`} onClick={() => setActiveFolder("all")}>
          <I.Folder /><span>{t("All Materials")}</span><span className="count">{materials.length}</span>
        </div>
        {folders.map(f => {
          const c = materials.filter(m => m.folder === f.id).length;
          return (
            <div key={f.id} className={`nitem ${activeFolder === f.id ? "active" : ""}`}
                 onClick={() => setActiveFolder(f.id)} onDoubleClick={() => renameFolder(f)}>
              <I.Folder /><span style={{ flex: 1, minWidth: 0, overflow: "hidden", textOverflow: "ellipsis" }}>{f.name}</span>
              <span className="count">{c}</span>
              <button className="x" title={t("Delete folder")} style={{ marginLeft: 2 }}
                      onClick={(e) => { e.stopPropagation(); deleteFolder(f); }}><I.Close /></button>
            </div>
          );
        })}
        <div style={{ flex: 1 }} />
        <button className="btn sm" style={{ margin: 8 }} onClick={newFolder}><I.Plus /> {t("Folder")}</button>
      </div>

      <div className="gallery">
        <div className="ghead">
          <div className="search">
            <I.Search />
            <input value={query} onChange={(e) => setQuery(e.target.value)} placeholder={t("Search all materials…")}
                   style={{ background: "transparent", border: "none", outline: "none", color: "var(--text)", fontSize: 12, width: "100%" }} />
          </div>
          <button className="btn sm" onClick={openNew}><I.Plus /> {t("New")}</button>
        </div>
        <div className="ggrid" data-pickgrid tabIndex={0}>
          {visible.map(m => (
            <div key={m.name} data-pick={active === m.name ? "on" : "off"}
                 className={`gcard ${active === m.name ? "active" : ""}`}
                 onClick={() => setActive(m.name)}
                 onDoubleClick={() => (picking ? assign() : openEdit(m))}>
              <div className="thumb" style={{ background: thumbBg(m) }} />
              <div className="badge">{t("PBR")}</div>
              <div className="dot" />
              <div className="lbl">
                <div className="n">{m.name}</div>
                <div className="k">{m.hasHeight ? t("tiling {tiling} m · height", { tiling: m.tiling }) : t("tiling {tiling} m", { tiling: m.tiling })}</div>
              </div>
            </div>
          ))}
          {visible.length === 0 && (
            <div style={{ gridColumn: "1 / -1", minHeight: 160, padding: 24, color: "var(--text-faint)", fontSize: 12,
                          display: "flex", alignItems: "center", justifyContent: "center", textAlign: "center" }}>
              {materials.length === 0 ? t("No materials loaded yet.") : (q ? t("No materials match your search.") : t("This folder is empty."))}
            </div>
          )}
        </div>
      </div>

      <div className="preview">
        <div className="pv">
          <div ref={browsePreviewRef} style={{ position: "absolute", inset: 0 }} />
          {!sel && <span style={{ position: "absolute", inset: 0, display: "flex", alignItems: "center",
                    justifyContent: "center", color: "var(--text-faint)", fontSize: 11, pointerEvents: "none" }}>{t("select a material")}</span>}
          {sel && <span style={{ position: "absolute", left: 6, bottom: 6, fontSize: 8.5, color: "var(--text-faint)",
                    pointerEvents: "none", letterSpacing: ".04em" }}>{t("drag · scroll")}</span>}
        </div>
        <div className="pv-info">
          <div className="pk">{t("PBR Material")}</div>
          <div className="pn">{sel ? sel.name : "—"}</div>
        </div>
        <div style={{ padding: "0 12px 6px", fontSize: 9.5, color: "var(--text-faint)", textTransform: "uppercase", letterSpacing: ".08em" }}>{t("Base stats")}</div>
        <div className="pv-channels">
          <div className="ch"><span className="sw" style={{ background: matGrad(sel ? sel.name : null) }} />{sel ? t("Tiling · {tiling} m", { tiling: sel.tiling }) : t("no selection")}</div>
          {sel && <div className="ch"><span className="sw" style={{ background: "#7a85b0" }} />{sel.hasHeight ? t("Height · POM") : t("Flat height")}</div>}
          {sel && <div className="ch"><span className="sw" style={{ background: "#6f8aa6" }} />{(folders.find(f => f.id === sel.folder) || {}).name || "Unfiled"}</div>}
        </div>
        {sel && (
          <div style={{ padding: "8px 12px", marginTop: "auto", display: "flex", flexDirection: "column", gap: 6 }}>
            <button className="btn sm" style={{ width: "100%" }} onClick={() => openEdit(sel)}><I.Edit /> {t("Edit Material…")}</button>
            {/* Deleting renumbers every material above this one, and those numbers are
                written into every splat texel on disk — so it rewrites the whole world's
                index tiles. Confirm hard, then block the UI until the sweep finishes. */}
            <button className="btn sm" style={{ width: "100%", color: DANGER }} disabled={!!delBusy}
                    onClick={() => removeSelected(sel)}>
              {delBusy ? `Deleting… ${delBusy}` : t("Delete Material…")}
            </button>
          </div>
        )}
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
    <button key={key} title={t("{channel} source channel", { channel: label })}
            onClick={(e) => { e.stopPropagation();
              setOrmRouting(p => ({ ...p, [key]: RGB[(RGB.indexOf(p[key]) + 1) % 3] })); }}
            style={{ fontSize: 9, padding: "2px 6px", borderRadius: 3, cursor: "pointer",
                     border: "1px solid var(--border)", background: "var(--bg-panel-2)", color: "var(--text)" }}>
      {ormRouting[key].toUpperCase()}▸{label}
    </button>
  );
  const stat = (label, value) => (
    <div style={{ border: "1px solid var(--border)", borderRadius: 5, padding: "5px 8px" }}>
      <div style={{ fontSize: 9, color: "var(--text-faint)", textTransform: "uppercase", letterSpacing: ".06em" }}>{label}</div>
      <div style={{ fontSize: 12, color: "var(--text)" }}>{value}</div>
    </div>
  );
  const bandLabel = (band) => band === "low" ? t("Low (rumble)") : band === "mid" ? t("Mid (voices)") : t("High (hiss)");
  const configure = () => (
    <div className="mbody" style={{ gridTemplateColumns: "1fr", gridTemplateRows: "auto 1fr" }}>
      {/* Prominent identity bar — name (required), tiling, folder, up top where they're seen */}
      <div style={{ display: "flex", gap: 12, alignItems: "flex-end", padding: "12px 16px",
                    borderBottom: "1px solid var(--border)", flexWrap: "wrap" }}>
        <label style={{ display: "flex", flexDirection: "column", gap: 4, fontSize: 11, color: "var(--text-dim)", flex: "2 1 220px" }}>
          <span>{t("Name")} {!isEdit && <span style={{ color: DANGER }}>*</span>}{isEdit && <span style={{ color: "var(--text-faint)" }}> {t("— fixed")}</span>}</span>
          <input value={matName} disabled={isEdit} onChange={(e) => setMatName(e.target.value)} placeholder={t("e.g. Mossy Rock")}
                 style={{ background: isEdit ? "var(--bg-app)" : "var(--bg-panel-2)", color: "var(--text)",
                          border: `1px solid ${attempted && errName ? DANGER : "var(--border)"}`,
                          borderRadius: 4, padding: "7px 10px", fontSize: 14, opacity: isEdit ? 0.65 : 1 }} />
        </label>
        <label style={{ display: "flex", flexDirection: "column", gap: 4, fontSize: 11, color: "var(--text-dim)", flex: "1 1 110px" }}>
          <span>{t("Tiling — m / repeat")}</span>
          <input type="number" min="0.1" step="0.1" value={matTilingStr}
                 onChange={(e) => setMatTilingStr(e.target.value)}
                 onBlur={() => { const n = parseFloat(matTilingStr); if (!isFinite(n) || n <= 0) setMatTilingStr("4"); }}
                 style={{ background: "var(--bg-panel-2)", color: "var(--text)", border: "1px solid var(--border)",
                          borderRadius: 4, padding: "7px 10px", fontSize: 14 }} />
        </label>
        <label style={{ display: "flex", alignItems: "center", gap: 6, fontSize: 11, color: "var(--text-dim)", cursor: "pointer",
                        flex: "1 1 130px", paddingBottom: 9 }}
               title={t("Hides the repeat by showing the texture at a different random offset in each small patch. Leave it on for natural ground (grass, dirt, rock). Turn it off for patterns that must line up — floor tiles, bricks, paving, a prototype grid — which it would chop apart. Off is also a little cheaper to draw.")}>
          <input type="checkbox" checked={matStochastic} onChange={(e) => setMatStochastic(e.target.checked)} />
          <span>{t("Stochastic tiling")}</span>
        </label>
        <label style={{ display: "flex", flexDirection: "column", gap: 4, fontSize: 11, color: "var(--text-dim)", flex: "1 1 110px" }}>
          <span>{t("Relief — m deep")}</span>
          <input type="number" min="0" step="0.05" value={matDispStr}
                 onChange={(e) => setMatDispStr(e.target.value)}
                 onBlur={() => { const n = parseFloat(matDispStr); if (!isFinite(n) || n < 0) setMatDispStr("0.15"); }}
                 style={{ background: "var(--bg-panel-2)", color: "var(--text)", border: "1px solid var(--border)",
                          borderRadius: 4, padding: "7px 10px", fontSize: 14 }} />
        </label>
        <label style={{ display: "flex", flexDirection: "column", gap: 4, fontSize: 11, color: "var(--text-dim)", flex: "1 1 110px" }}
               title={t("How strongly this material's transitions fade by its own height map instead of cross-fading — cobbles rise out of dirt, mortar sinks under it. Leave blank for auto: on when the material has a height map, off when it doesn't.")}>
          <span>{t("Height blend — auto")}</span>
          <input type="number" min="0" max="1" step="0.05" value={matHBStr} placeholder={t("auto")}
                 onChange={(e) => setMatHBStr(e.target.value)}
                 onBlur={() => { const n = parseFloat(matHBStr); if (matHBStr.trim() !== "" && (!isFinite(n) || n < 0)) setMatHBStr(""); }}
                 style={{ background: "var(--bg-panel-2)", color: "var(--text)", border: "1px solid var(--border)",
                          borderRadius: 4, padding: "7px 10px", fontSize: 14 }} />
        </label>
        <label style={{ display: "flex", flexDirection: "column", gap: 4, fontSize: 11, color: "var(--text-dim)", flex: "1 1 140px" }}>
          <span>{t("Folder")}</span>
          <select value={matFolder || ""} onChange={(e) => setMatFolder(e.target.value || null)}
                  className="dd">
            <option value="">{t("Unfiled")}</option>
            {folders.map(f => <option key={f.id} value={f.id}>{f.name}</option>)}
          </select>
        </label>
      </div>

      <div style={{ padding: 16, display: "grid", gridTemplateColumns: "260px 1fr", gap: 16, overflowY: "auto" }}>
        {/* Preview ball + stats */}
        <div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
          <div style={{ position: "relative", aspectRatio: "1 / 1", borderRadius: 6, border: "1px solid var(--border)",
                        background: "#0e1014", overflow: "hidden" }}>
            <div ref={previewHostRef} style={{ position: "absolute", inset: 0 }} />
            {!preview && <span style={{ position: "absolute", inset: 0, display: "flex", alignItems: "center",
                          justifyContent: "center", color: "var(--text-faint)", fontSize: 11, pointerEvents: "none" }}>{t("assign maps to preview")}</span>}
            <button title={t("Reset view")} onClick={() => B && B.materialPreview && B.materialPreview.resetView()}
                    style={{ position: "absolute", right: 6, bottom: 6, fontSize: 9, padding: "2px 7px", borderRadius: 3,
                             cursor: "pointer", border: "1px solid var(--border)", background: "rgba(14,16,20,.7)", color: "var(--text-dim)" }}>{t("⟲ reset")}</button>
            <span style={{ position: "absolute", left: 6, bottom: 6, fontSize: 8.5, color: "var(--text-faint)",
                           pointerEvents: "none", letterSpacing: ".04em" }}>{t("drag · scroll")}</span>
          </div>
          <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 6 }}>
            {stat(t("Maps"), preview ? String(preview.maps) : "0")}
            {stat(t("Est. VRAM"), preview && preview.megabytes ? `~${preview.megabytes.toFixed(1)} MB` : "—")}
            {stat(t("Resolution"), preview && preview.width ? `${preview.width}²` : "—")}
            {stat(t("Format"), t("PBR · array"))}
          </div>
          {/* Detected channels */}
          <div style={{ display: "flex", flexWrap: "wrap", gap: 4 }}>
            {MAT_SLOTS.map(s => {
              const on = preview && preview.channels && preview.channels[s.key === "displacement" ? "height" : s.key];
              return (
                <span key={s.key} style={{ fontSize: 9, padding: "2px 6px", borderRadius: 3,
                       border: "1px solid var(--border)", color: on ? "var(--text)" : "var(--text-faint)",
                       background: on ? "var(--bg-panel-2)" : "transparent" }}>
                  {on ? "●" : "○"} {t(s.short || s.label)}
                </span>
              );
            })}
          </div>
        </div>

        {/* Map slot list */}
        <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
          <div style={{ fontSize: 9.5, color: "var(--text-faint)", textTransform: "uppercase", letterSpacing: ".08em" }}>
            {t("Material maps — {count} assigned", { count: Object.keys(slots).length })}
          </div>
          {MAT_SLOTS.map(s => {
            const slot = slots[s.key];
            const isAlbedoErr = s.key === "albedo" && attempted && errAlbedo;
            return (
              <div key={s.key}
                   style={{ display: "flex", alignItems: "center", gap: 10, padding: 7, borderRadius: 6,
                            border: `1px solid ${isAlbedoErr ? DANGER : "var(--border)"}`,
                            background: slot ? "var(--bg-panel-2)" : (isAlbedoErr ? "rgba(217,101,95,.08)" : "transparent"),
                            cursor: "pointer" }}
                   onClick={() => { pickTarget.current = s.key; if (fileRef.current) fileRef.current.click(); }}>
                <div style={{ width: 40, height: 40, borderRadius: 4, flex: "0 0 auto",
                              background: slot && (slot.url || slot.thumb) ? `center/cover no-repeat url(${slot.url || slot.thumb})` : "#0e1014",
                              border: "1px solid var(--border)", display: "flex", alignItems: "center",
                              justifyContent: "center", color: "var(--text-faint)", fontSize: 15 }}>
                  {!slot && <I.Plus />}
                  {slot && slot.current && !slot.thumb && "✓"}
                </div>
                <div style={{ minWidth: 0, flex: 1 }}>
                  <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
                    <span style={{ fontSize: 12, color: "var(--text)" }}>{t(s.label)}</span>
                    {s.key === "albedo" && !isEdit && <span style={{ color: DANGER, fontSize: 11 }}>*</span>}
                    {csChip(s.cs)}
                  </div>
                  <div style={{ fontSize: 10, color: isAlbedoErr ? DANGER : "var(--text-faint)", whiteSpace: "nowrap",
                                overflow: "hidden", textOverflow: "ellipsis" }}>
                    {slot ? (slot.file ? slot.file.name : t("current map — click to replace")) : (isAlbedoErr ? t("required — assign an albedo map") : t(s.hint))}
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
                  {/* Emissive strength, in nits (cd/m²) */}
                  {s.key === "emissive" && slot && (
                    <label style={{ marginTop: 4, display: "flex", gap: 6, alignItems: "center", fontSize: 10, color: "var(--text-dim)" }}
                           onClick={(e) => e.stopPropagation()}
                           title={t("How bright the glow is, in nits. A phone screen is a few hundred; glowing lava a few thousand. Blank = 100.")}>{t("Glow")}<input type="number" min="0" step="50" value={matEmisStr} placeholder="100"
                             onChange={(e) => setMatEmisStr(e.target.value)}
                             onBlur={() => { const n = parseFloat(matEmisStr); if (matEmisStr.trim() !== "" && (!isFinite(n) || n < 0)) setMatEmisStr(""); }}
                             style={{ width: 70, background: "var(--bg-panel)", color: "var(--text)", border: "1px solid var(--border)",
                                      borderRadius: 3, padding: "2px 6px", fontSize: 11 }} />{t("nits")}</label>
                  )}
                  {/* ORM channel routing */}
                  {s.routing && slot && (
                    <div style={{ marginTop: 4, display: "flex", gap: 4 }}>
                      {routeChip("AO", "ao")}{routeChip("Rough", "rough")}{routeChip("Metal", "metal")}
                    </div>
                  )}
                </div>
                {slot && (
                  <button className="x" title={t("Remove")} style={{ flex: "0 0 auto" }}
                          onClick={(e) => { e.stopPropagation(); setSlot(s.key, null); }}><I.Close /></button>
                )}
              </div>
            );
          })}
          <div title={t("More channel types are coming")}
               style={{ fontSize: 10.5, color: "var(--text-faint)", padding: "4px 2px", cursor: "default" }}>
            {t("+ Add map channel")} <span style={{ opacity: 0.6 }}>{t("(more types soon)")}</span>
          </div>
          <div style={{ fontSize: 11, color: "var(--text-faint)", lineHeight: 1.5, marginTop: 4 }}>{t("Albedo is sRGB; the rest are linear. ORM packs AO·Rough·Metal (click the R/G/B chips to remap a non-standard channel order). Use DX −Y if a normal map renders inverted. Missing maps use neutral defaults. Configure once — the material then lives in the library to reuse.")}</div>

          {/* Sound — the surface's acoustic response (ABRDF-lite). On the MATERIAL so the
              painted splat spatializes it: wherever this material is painted, the world
              sounds like it. Feeds the acoustic probe bake + the soundscape export. */}
          <div style={{ fontSize: 9.5, color: "var(--text-faint)", textTransform: "uppercase", letterSpacing: ".08em", marginTop: 10 }}>{t("Sound — surface acoustics")}</div>
          <div style={{ display: "flex", flexDirection: "column", gap: 8, padding: 10, border: "1px solid var(--border)", borderRadius: 6 }}>
            <label style={{ display: "flex", flexDirection: "column", gap: 4, fontSize: 11, color: "var(--text-dim)" }}>
              <span>{t("Surface type")}</span>
              <select value={matSurface} onChange={(e) => setMatSurface(e.target.value)}
                      className="dd">
                <option value="">{t("Default (neutral)")}</option>
                {/* Two names spelt out: `foliage` is PLANTS in a-land (canopy acoustics), `leaves` the dry
                    leaf litter on the ground that crunches underfoot (David, 2026-11-09). */}
                {/* Movement's list is the superset (adds mud/ice/gravel); acoustics falls
                    back to 'default' for rows it doesn't know, so one shared tag is safe. */}
                {(((typeof ALand !== "undefined") && ALand.core && ALand.core.movement && ALand.core.movement.SURFACE_TYPES) ||
                  ((typeof ALand !== "undefined") && ALand.core && ALand.core.acoustics && ALand.core.acoustics.SURFACE_TYPES) ||
                  ["rock", "stone", "sand", "soil", "grass", "moss", "snow", "wood", "foliage", "water", "leaves"])
                  .filter(t => t !== "default")
                  .map(st => <option key={st} value={st}>{st === "leaves" ? t("Leaves (dry, crunchy)") : st === "foliage" ? t("Foliage (plants)") : st[0].toUpperCase() + st.slice(1)}</option>)}
              </select>
            </label>

            {/* Absorption — energy the surface eats per reflection. */}
            <label style={{ display: "flex", alignItems: "center", gap: 6, fontSize: 11, color: "var(--text-dim)", cursor: "pointer" }}>
              <input type="checkbox" checked={matAcousticOn} onChange={(e) => setMatAcousticOn(e.target.checked)} />
              <span>{t("Custom absorption (overrides the type)")}</span>
            </label>
            {matAcousticOn && ["low", "mid", "high"].map(band => (
              <label key={band} style={{ fontSize: 10, color: "var(--text-dim)", display: "flex", flexDirection: "column", gap: 3 }}>
                <span>{t("{band} · {pct}% absorbed", { band: bandLabel(band), pct: matAbs[band] })}</span>
                <input type="range" min={0} max={100} step={1} value={matAbs[band]}
                       onChange={(e) => setMatAbs(p => ({ ...p, [band]: +e.target.value }))} />
              </label>
            ))}

            {/* Scattering — specular slapback ↔ diffuse wash. Auto derives from the
                displacement map's macro roughness (the relief the probe grid can't see). */}
            <div style={{ borderTop: "1px solid var(--border)", paddingTop: 8, display: "flex", flexDirection: "column", gap: 6 }}>
              <label style={{ display: "flex", alignItems: "center", gap: 6, fontSize: 11, color: "var(--text-dim)", cursor: "pointer" }}>
                <input type="checkbox" checked={matScatterAuto} onChange={(e) => setMatScatterAuto(e.target.checked)} />
                <span>{t("Scattering: auto from displacement map")}{matScatterAuto && matScatter != null ? ` (≈${matScatter}%)` : ""}</span>
              </label>
              {matScatterAuto ? (
                <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                  <button type="button" className="btn sm" disabled={deriving || !(slots.displacement)}
                          title={slots.displacement ? t("Analyse the displacement map's roughness now (also runs at save)") : t("Needs a displacement map")}
                          onClick={() => {
                            setDeriving(true);
                            const f = slots.displacement && slots.displacement.file;
                            const tn = parseFloat(matTilingStr), dn = parseFloat(matDispStr);
                            B.deriveMaterialScattering({
                              file: f || null, index: (!f && isEdit) ? editingIndex : null,
                              displacementScale: (isFinite(dn) && dn >= 0) ? dn : 0.15,
                              tiling: (isFinite(tn) && tn > 0) ? tn : 4
                            }).then(s => { setDeriving(false); if (s != null) setMatScatter(Math.round(s * 100)); })
                              .catch(() => setDeriving(false));
                          }}>
                    {deriving ? t("Analysing…") : t("Derive now")}
                  </button>
                  <span style={{ fontSize: 10, color: "var(--text-faint)" }}>
                    {slots.displacement ? t("runs on Save too") : t("no displacement map — preset used")}
                  </span>
                </div>
              ) : (
                <label style={{ fontSize: 10, color: "var(--text-dim)", display: "flex", flexDirection: "column", gap: 3 }}>
                  <span>{t("Scattering · {pct}% diffuse", { pct: matScatter != null ? matScatter : Math.round(acousticPreset(matSurface || "default").scattering * 100) })}
                    <span style={{ color: "var(--text-faint)" }}> {t("(0 = mirror slapback, 100 = smeared wash)")}</span></span>
                  <input type="range" min={0} max={100} step={1}
                         value={matScatter != null ? matScatter : Math.round(acousticPreset(matSurface || "default").scattering * 100)}
                         onChange={(e) => setMatScatter(+e.target.value)} />
                </label>
              )}
            </div>

            {/* Transmission — what passes THROUGH ~1 m of the surface (bass leaks first). */}
            <div style={{ borderTop: "1px solid var(--border)", paddingTop: 8, display: "flex", flexDirection: "column", gap: 6 }}>
              <label style={{ display: "flex", alignItems: "center", gap: 6, fontSize: 11, color: "var(--text-dim)", cursor: "pointer" }}>
                <input type="checkbox" checked={matTransOn} onChange={(e) => setMatTransOn(e.target.checked)} />
                <span>{t("Custom transmission (through the surface)")}</span>
              </label>
              {matTransOn && ["low", "mid", "high"].map(band => (
                <label key={band} style={{ fontSize: 10, color: "var(--text-dim)", display: "flex", flexDirection: "column", gap: 3 }}>
                  <span>{t("{band} · {pct}% passes / m", { band: bandLabel(band), pct: matTrans[band] })}</span>
                  <input type="range" min={0} max={100} step={1} value={matTrans[band]}
                         onChange={(e) => setMatTrans(p => ({ ...p, [band]: +e.target.value }))} />
                </label>
              ))}
            </div>

            <div style={{ fontSize: 10.5, color: "var(--text-faint)", lineHeight: 1.45 }}>{t("Soft surfaces (snow, moss, foliage) swallow echoes; hard ones throw them back — flat stone as a distinct slap, broken rock as a diffuse wash. Transmission lets muffled sound leak through thin walls (a wooden hut passes bass). Where you paint this material, the acoustic bake hears it — no separate painting pass.")}</div>
          </div>

          {/* Movement editor hidden for now (kept, not deleted): the fields are baked and handed to
              the character, but only a-loveable-avatar will use most of them. Flip SHOW_MOVEMENT_EDITOR
              to bring it back. Existing materials keep whatever movement they already carry. */}
          {SHOW_MOVEMENT_EDITOR && (<>
          {/* Movement — the surface's response to a BODY (navmesh/avatar side). Same shared
              surface type; the navmesh bake + avatar queries resolve it wherever this
              material is painted. See core/movement.js for the laws. */}
          <div style={{ fontSize: 9.5, color: "var(--text-faint)", textTransform: "uppercase", letterSpacing: ".08em", marginTop: 10 }}>{t("Movement — underfoot")}</div>
          <div style={{ display: "flex", flexDirection: "column", gap: 8, padding: 10, border: "1px solid var(--border)", borderRadius: 6 }}>
            <label style={{ display: "flex", alignItems: "center", gap: 6, fontSize: 11, color: "var(--text-dim)", cursor: "pointer" }}>
              <input type="checkbox" checked={matMoveOn}
                     onChange={(e) => {
                       const on = e.target.checked;
                       setMatMoveOn(on);
                       if (on && !matMove) setMatMove({ ...movementPreset(matSurface || "default") });
                     }} />
              <span>{t("Custom movement (overrides the type)")}</span>
            </label>
            {matMoveOn && matMove && (() => {
              const upd = (k, v) => setMatMove(p => ({ ...p, [k]: v }));
              const slider = (k, label, min, max, step, fmt) => (
                <label key={k} style={{ fontSize: 10, color: "var(--text-dim)", display: "flex", flexDirection: "column", gap: 3 }}>
                  <span>{label} · {fmt(matMove[k])}</span>
                  <input type="range" min={min} max={max} step={step} value={matMove[k]}
                         onChange={(e) => upd(k, +e.target.value)} />
                </label>
              );
              const pct = (v) => Math.round(v * 100) + "%";
              const cm = (v) => Math.round(v * 100) + " cm";
              const slopeDeg = Math.round(Math.atan(matMove.staticFriction) * 180 / Math.PI);
              return (
                <>
                  {slider("staticFriction", t("Grip — walkable up to ≈{deg}°", { deg: slopeDeg }), 0, 1.5, 0.01, (v) => "μ " + v.toFixed(2))}
                  {slider("kineticFriction", t("Slide friction (braking while sliding)"), 0, 1.5, 0.01, (v) => "μ " + v.toFixed(2))}
                  {slider("sinkDepthM", t("Foot sink (75 kg reference)"), 0, 0.6, 0.005, cm)}
                  {slider("maxSinkM", t("Sink bottoms out at"), 0, 1.0, 0.01, cm)}
                  {slider("drag", t("Drag — speed lost to the sink"), 0, 1, 0.01, pct)}
                  {slider("suction", t("Suction — resistance to lifting a foot"), 0, 1, 0.01, pct)}
                  {slider("restitution", t("Impact bounce on landing"), 0, 1, 0.01, pct)}
                  {slider("squish", t("Print depth (plastic fraction of the sink)"), 0, 1, 0.01, pct)}
                  <label style={{ fontSize: 10, color: "var(--text-dim)", display: "flex", alignItems: "center", gap: 6 }}>
                    <span style={{ flex: 1 }}>{t("Print recovery (s) — 0 rigid, snow ≈ 3600")}</span>
                    <input type="number" min={0} step={1} value={matMove.reboundTimeS}
                           onChange={(e) => upd("reboundTimeS", Math.max(0, +e.target.value || 0))}
                           style={{ width: 70, background: "var(--bg-panel-2)", color: "var(--text)", border: "1px solid var(--border)",
                                    borderRadius: 4, padding: "4px 6px", fontSize: 11 }} />
                  </label>
                  {slider("wetnessRate", t("Wets the avatar (per s of contact)"), 0, 1, 0.01, pct)}
                  {slider("soilingRate", t("Dirties the avatar (negative cleans)"), -1, 1, 0.01, pct)}
                  <label style={{ fontSize: 10, color: "var(--text-dim)", display: "flex", alignItems: "center", gap: 6 }}>
                    <span style={{ flex: 1 }}>{t("Animation / foley tag")}</span>
                    <input type="text" value={matMove.animTag || ""} placeholder={matSurface || "default"}
                           onChange={(e) => upd("animTag", e.target.value)}
                           style={{ width: 110, background: "var(--bg-panel-2)", color: "var(--text)", border: "1px solid var(--border)",
                                    borderRadius: 4, padding: "4px 6px", fontSize: 11 }} />
                  </label>
                </>
              );
            })()}
            <div style={{ fontSize: 10.5, color: "var(--text-faint)", lineHeight: 1.45 }}>{t("How a body moves over this surface: grip sets the steepest restful slope, sliding starts beyond it; sink + drag slow you in mud and snow; squish × sink is the footprint that stays. Ice = low grip, mud = deep sink + suction. Where you paint this material, the navmesh bake and the avatar feel it — no separate painting pass.")}</div>
          </div>
          </>)}

          {/* Credit last: who made it, not how it renders. */}
          <div style={{ marginTop: 14, paddingTop: 12, borderTop: "1px solid var(--border-soft)" }}>
            <CreditFields credit={matCredit} onChange={setMatCredit} />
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
          <span className="t">{step === "browse" ? t("Materials") : (isEdit ? matName : t("New Material"))}</span>
          <div className="grow" />
          <button className="x" onClick={onClose}><I.Close /></button>
        </div>

        {step === "browse" ? browse() : configure()}

        <div className="mfoot">
          {step === "browse" ? (
            <>
              <span className="hint">{onPick ? t("Double-click a material (or select + Use) to pick it") : layerId ? t("Double-click a material (or select + Assign) to set this layer") : t("Double-click a material to edit it, or New to add one")}</span>
              <div className="grow" />
              <button className="btn" onClick={onClose}>{picking ? t("Cancel") : t("Close")}</button>
              {picking && <button className="btn primary" disabled={!sel} onClick={assign}><I.Check /> {onPick ? (pickLabel || t("Use Material")) : t("Assign to Layer")}</button>}
            </>
          ) : (
            <>
              <span className="hint">{busy ? t("Saving…") : (canSubmit
                ? (isEdit ? t("Update re-injects it live") : t("Ready — Create adds it to the library"))
                : (errAlbedo ? t("Albedo map required") : t("Name your material")))}</span>
              <div className="grow" />
              <button className="btn" onClick={() => { setStep("browse"); resetForm(); }}><I.Chev dir="left" /> {t("Back")}</button>
              <button className="btn primary" disabled={busy} onClick={submit}>
                <I.Check /> {isEdit ? t("Update") : t("Create")}
              </button>
            </>
          )}
        </div>
      </div>
    </div>
  );
}

// Shared browse-first library modal for Objects (and the other asset kinds below). Same shell/CSS as the
// material modal (nav · gallery · preview · footer). Browse is the default and only step:
// pick from the library or Import a new asset. Per the agreed UX, there's no per-pick
// Configure here — heavy one-time setup (LOD/collider for objects) is captured at import
// later; placement/apply is deferred.
const ASSET_KINDS = {
  object: {
    title: tn("Objects"), icon: "Objects", noun: tn("object"), primary: tn("Use Object"),
    // .obj needs its sibling .mtl (+ referenced textures) picked in the SAME multi-select —
    // OBJ text carries no materials of its own. See ObjectLibrary.importFiles' grouping pass.
    accept: ".glb,.gltf,.fbx,.obj,.mtl,.png,.jpg,.jpeg,.webp,.bmp,.tga,.gif,model/gltf-binary,model/gltf+json",
    lib: () => window.ALandEditor && window.ALandEditor.objects,
    folders: () => window.ALandEditor && window.ALandEditor.objectFolders,
    groups: () => window.ALandEditor && window.ALandEditor.objectGroups,
    preview: () => window.ALandEditor && window.ALandEditor.objectPreview,
    meta: (a) => a.tris != null ? T("{count}k tris", { count: (a.tris/1000).toFixed(1) }) : (a._failed ? T("failed") : T("loading…")),
    sub: (a) => a.size ? `${a.size.x.toFixed(1)}×${a.size.y.toFixed(1)}×${a.size.z.toFixed(1)} m` : "glTF",
    thumb: (a) => a.thumbnail,
  },
  sound: {
    title: tn("Sounds"), icon: "Sound", noun: tn("sound"), primary: tn("Use Sound"),
    accept: ".ogg,.oga,.mp3,.wav,.m4a,.aac,.flac,.webm,.opus,audio/*",
    lib: () => window.ALandEditor && window.ALandEditor.sounds,
    folders: () => window.ALandEditor && window.ALandEditor.soundFolders,
    meta: (a) => a.duration != null ? `${a.duration.toFixed(1)}s` : (a._failed ? T("failed") : T("loading…")),
    sub: (a) => (a.format || "audio").toUpperCase(),
    thumb: (a) => a.thumbnail,
  },
  cookie: {
    title: tn("Cookies"), icon: "Lighting", noun: tn("cookie"), primary: tn("Use Cookie"),
    accept: ".png,.jpg,.jpeg,.webp,.gif,image/*",
    lib: () => window.ALandEditor && window.ALandEditor.cookies,
    meta: (a) => a.width ? `${a.width}×${a.height}` : (a._failed ? T("failed") : T("loading…")),
    sub: () => T("spot projection"),
    thumb: (a) => a.thumbnail,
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
const selStyle = { background: "var(--bg-panel-2)", color: "var(--text)", border: "1px solid var(--border)", borderRadius: 4, padding: "5px 8px", fontSize: 12 };
// Reference heights (metres) for the import-scale helper — pick one and the slider seeds a sane
// real-world size, so a tree authored at 137 units imports at ~8 m instead of swallowing the map.
const REF_SIZES = { box: 1, human: 1.8, tree: 8, house: 5 };
// Who made an asset and where it came from — one block, shared by objects, sounds and the
// material importer. `credit` is {authors[], url, license} or absent; empty fields are dropped so a
// cleared credit leaves nothing behind.
//
// Authors are FREE TEXT with suggestions: everything already used anywhere in the project's
// libraries is offered again, so a name typed once is a pick from then on. Licenses work the
// same way but start from a BLANK list: none ship with the editor, working out which one
// applies is the user's job, and only ones they have typed are offered again. Several
// people can share one asset (a pack with no studio), hence a list.
//
// Older credits stored one `author` string; it reads through creditAuthors, and the next edit
// rewrites it in the new shape.
const creditAuthors = (c) => (c && Array.isArray(c.authors)) ? c.authors.filter(Boolean)
  : (c && String(c.author || "").trim()) ? [String(c.author).trim()] : [];
const creditLicense = (c) => (c && c.license) || "";
const cleanCredit = (c) => {
  const out = {};
  const seen = new Set();
  const authors = creditAuthors(c).map(a => String(a).trim()).filter(a => a && !seen.has(a.toLowerCase()) && seen.add(a.toLowerCase()));
  if (authors.length) out.authors = authors;
  if (c && String(c.url || "").trim()) out.url = String(c.url).trim();
  // Not trimmed while editing — that would eat the space in "CC BY" as it's typed. Compile trims.
  const lic = String(creditLicense(c));
  if (lic.trim()) out.license = lic;
  return Object.keys(out).length ? out : null;
};
// Every author and license already used in this project (objects, sounds, terrain materials),
// for the suggestion lists. Sorted case-insensitively; read fresh each time a pane opens.
function creditVocab() {
  const B = window.ALandEditor || {};
  const credits = [];
  [B.objects, B.sounds, B.cookies].forEach(lib => {
    ((lib && lib.getAssets) ? lib.getAssets() : []).forEach(a => { if (a && a.config && a.config.credit) credits.push(a.config.credit); });
  });
  (B.getMaterials ? B.getMaterials() : []).forEach(m => { if (m && m.credit) credits.push(m.credit); });
  const authors = new Map(), licenses = new Map();
  credits.forEach(c => {
    creditAuthors(c).forEach(a => { if (!authors.has(a.toLowerCase())) authors.set(a.toLowerCase(), a); });
    const l = creditLicense(c).trim();
    if (l && !licenses.has(l.toLowerCase())) licenses.set(l.toLowerCase(), l);
  });
  const sorted = (m) => [...m.values()].sort((x, y) => x.localeCompare(y, undefined, { sensitivity: "base" }));
  return { authors: sorted(authors), licenses: sorted(licenses) };
}
function CreditFields({ credit, onChange }) {
  const { t } = useTranslation();
  const c = credit || {};
  const authors = creditAuthors(c);
  const listId = React.useId();
  const vocab = React.useMemo(creditVocab, []);
  const [draft, setDraft] = useState("");
  const set = (k, v) => onChange(cleanCredit({ ...c, authors, license: creditLicense(c), [k]: v }));
  const addAuthor = (name) => {
    const n = String(name || "").trim();
    setDraft("");
    if (n) set("authors", [...authors, n]);
  };
  const badUrl = !!c.url && !/^https?:\/\/\S+$/i.test(c.url.trim());
  const offered = vocab.authors.filter(a => !authors.some(x => x.toLowerCase() === a.toLowerCase()));
  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
      <div style={{ display: "flex", alignItems: "center", gap: 6, fontSize: 9.5, color: "var(--text-faint)", textTransform: "uppercase", letterSpacing: ".06em" }}>
        {t("Credit")}
        <InfoTip>{t("Who made this and where it came from. Listed on the loading screen's Credits when that's switched on in Project Properties. Authors and licenses you've used before are offered again as you type.")}</InfoTip>
      </div>
      <div style={{ display: "grid", gridTemplateColumns: "repeat(2, minmax(0, 1fr))", gap: 10 }}>
        <div style={{ display: "flex", flexDirection: "column", gap: 4, fontSize: 11, color: "var(--text-dim)" }}>
          <span>{tp("Author", "Authors", Math.max(1, authors.length))}</span>
          {authors.length > 0 && (
            <div style={{ display: "flex", flexWrap: "wrap", gap: 4 }}>
              {authors.map((a, i) => (
                <span key={a} style={{ display: "inline-flex", alignItems: "center", gap: 4, padding: "2px 4px 2px 8px", borderRadius: 10,
                                        background: "var(--bg-panel-2)", border: "1px solid var(--border)", color: "var(--text)", fontSize: 11, maxWidth: "100%" }}>
                  <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{a}</span>
                  <button type="button" title={t("Remove {name}", { name: a })} aria-label={t("Remove {name}", { name: a })}
                          onClick={() => set("authors", authors.filter((_, j) => j !== i))}
                          style={{ width: 14, height: 14, padding: 0, display: "grid", placeItems: "center", border: 0, borderRadius: "50%", background: "transparent", color: "var(--text-dim)", cursor: "pointer" }}><I.Close /></button>
                </span>
              ))}
            </div>
          )}
          <div style={{ display: "flex", gap: 4 }}>
            <input type="text" list={listId + "-a"} style={{ ...selStyle, flex: 1, minWidth: 0 }} value={draft} maxLength={200}
                   placeholder={authors.length ? t("Add another…") : t("Name")}
                   onChange={(e) => {
                     // Picking a suggestion (not typing) adds it straight away.
                     const picked = e.nativeEvent && e.nativeEvent.inputType === "insertReplacementText";
                     if (picked || (!e.nativeEvent.inputType && offered.includes(e.target.value))) addAuthor(e.target.value);
                     else setDraft(e.target.value);
                   }}
                   onKeyDown={(e) => {
                     if (e.key === "Enter" || e.key === ",") { e.preventDefault(); e.stopPropagation(); addAuthor(draft); }
                     else if (e.key === "Backspace" && !draft && authors.length) set("authors", authors.slice(0, -1));
                   }}
                   onBlur={() => { if (draft.trim()) addAuthor(draft); }} />
            <button type="button" className="btn sm" disabled={!draft.trim()} onClick={() => addAuthor(draft)}>{t("Add")}</button>
          </div>
          <datalist id={listId + "-a"}>{offered.map(a => <option key={a} value={a} />)}</datalist>
        </div>
        {aField(t("License"), (
          <>
            <input type="text" list={listId + "-l"} style={selStyle} value={creditLicense(c)} maxLength={200}
                   onChange={(e) => set("license", e.target.value)} />
            <datalist id={listId + "-l"}>{vocab.licenses.map(l => <option key={l} value={l} />)}</datalist>
          </>
        ))}
      </div>
      {aField(badUrl ? t("Source link — needs http:// or https:// to be shown") : t("Source link"), (
        <input type="url" aria-invalid={badUrl ? true : undefined}
               style={{ ...selStyle, fontFamily: "var(--font-mono)", fontSize: 11, ...(badUrl ? { borderColor: "var(--danger, #d65)" } : null) }} value={c.url || ""} maxLength={500}
               placeholder="https://example.com/…" onChange={(e) => set("url", e.target.value)} />
      ))}
    </div>
  );
}

// Collision rules (ObjectLibrary.collidesOf), as named on folders and in Configure.
const COLLIDES_LABEL = { auto: tn("Auto"), solid: tn("Solid"), phantom: tn("Phantom") };

function AssetBrowseModal({ kind, onClose, onSelect, onPickLinkedSet }) {
  const { t } = useTranslation();
  const cfg = ASSET_KINDS[kind] || ASSET_KINDS.object;
  const lib = cfg.lib();
  const foldersApi = cfg.folders && cfg.folders();
  const groupsApi = cfg.groups && cfg.groups();   // reusable named asset-sets (objects only)
  const prev = cfg.preview && cfg.preview();      // live interactive viewport (objects)
  const [, force] = React.useReducer((x) => x + 1, 0);
  useEffect(() => { if (lib && lib.subscribe) return lib.subscribe(force); }, []);
  useEffect(() => { if (foldersApi && foldersApi.subscribe) return foldersApi.subscribe(force); }, []);
  useEffect(() => { if (groupsApi && groupsApi.subscribe) return groupsApi.subscribe(force); }, []);
  // Saved linked objects (Objects ▸ Link ▸ Save to Library) — objects only. Stamps: picking one
  // arms Single with it; deleting one never touches copies already placed.
  const linkedApi = kind === "object" ? (window.ALandEditor && window.ALandEditor.linkedSets) : null;
  useEffect(() => { if (linkedApi && linkedApi.subscribe) return linkedApi.subscribe(force); }, []);
  const linkedSets = linkedApi ? linkedApi.getSets() : [];
  const assets = (lib && lib.getAssets) ? lib.getAssets() : [];
  const folders = (foldersApi && foldersApi.getFolders) ? foldersApi.getFolders() : [];
  const groups = (groupsApi && groupsApi.getGroups) ? groupsApi.getGroups() : [];
  const [activeId, setActiveId] = useState(null);
  const [view, setView] = useState("browse");     // "browse" | "inspect" (objects only)
  const [draftCfg, setDraftCfg] = useState({});
  const [draftFolder, setDraftFolder] = useState(null);
  const [activeFolder, setActiveFolder] = useState("all"); // nav filter: "all" | folder id
  const [activeGroup, setActiveGroup] = useState(null);    // when set, gallery shows this group's members
  const [selectMode, setSelectMode] = useState(false);     // multi-select for building/editing a group
  const [selectedIds, setSelectedIds] = useState(() => new Set());
  const [editingGroupId, setEditingGroupId] = useState(null); // null = creating a new group; else editing members
  const [query, setQuery] = useState("");
  const [splitInfo, setSplitInfo] = useState(null);
  const [splitMode, setSplitMode] = useState("grid");
  const [splitRows, setSplitRows] = useState(2);
  const [splitCols, setSplitCols] = useState(2);
  const [clipIdx, setClipIdx] = useState(0);
  const [playing, setPlaying] = useState(false);
  const [lodBusy, setLodBusy] = useState(false);   // an attach is parsing
  const [cfgTab, setCfgTab] = useState("setup");   // Configure pane: "setup" | "materials" | "buoyancy" | "collision"
  const [collDesc, setCollDesc] = useState(null);  // Collision tab: what ObjectPhysics would build (describeAsset)
  const [collSel, setCollSel] = useState(0);       // …the selected primitive (index into colliderParts)
  const [genMethod, setGenMethod] = useState("pieces"); // …Generate: "box" | "hull" | "pieces" | "deck" | "branches"
  const [genDetail, setGenDetail] = useState(8);   // …V-HACD's piece count (a hint) / the deck's stations
  const [genDepth, setGenDepth] = useState(1);     // …Branches: deepest branch order kept (0 = trunk)
  const [genMinR, setGenMinR] = useState(0);       // …Branches: thinner than this (m radius) is a twig (0: depth alone decides)
  const [genTris, setGenTris] = useState(2500);    // …Branches: the bark mesh's triangle budget
  const [genAxis, setGenAxis] = useState("auto");  // …Deck: span along "auto" | "x" | "z"
  const [genThick, setGenThick] = useState(0.25);  // …Deck: slab thickness (m)
  const [genSpan, setGenSpan] = useState([0, 100]); // …Deck: the stretch of the model's length searched, %
  const [genInfo, setGenInfo] = useState("");      // …what the last Generate found (where branches came from)
  const [collMode, setCollMode] = useState("size"); // …gizmo: "size" | "rotate" (R over the preview flips it)
  const [collXray, setCollXray] = useState(false); // …X-ray: nothing hides anything
  const [genBusy, setGenBusy] = useState(false);
  const [buoyWind, setBuoyWind] = useState(false); // Buoyancy tab: the wind preview is running
  const [buoySea, setBuoySea] = useState(false);   // Buoyancy tab: Sea view (opaque hull + sea, to check the water mask)
  const [windSpeed, setWindSpeed] = useState(8);   // …at this wind (m/s). Preview-only, never saved.
  const [matBusy, setMatBusy] = useState(false);   // a map is decoding
  const [matLevel, setMatLevel] = useState(0);     // which LOD level the Materials tab is editing
  const matFileRef = useRef(null);                 // hidden input for a hand-assigned PBR map
  const matPick = useRef(null);                    // { matKey, channel } the input was opened for
  const fileRef = useRef(null);
  const objPreviewRef = useRef(null);
  const inspectPreviewRef = useRef(null);   // live ObjectPreview canvas mounts here (Configure)
  const lodFileRef = useRef(null);          // hidden input for hand-authored LOD meshes
  const colliderFileRef = useRef(null);     // hidden input for a separate collision mesh
  const sel = assets.find(a => a.id === activeId) || null;
  const Ico = I[cfg.icon] || I.Folder;
  const canInspect = kind === "object";

  // Live preview: mount the interactive viewport while browsing; point it at the selection.
  useEffect(() => {
    if (view !== "browse" || !prev || !objPreviewRef.current) return;
    prev.mount(objPreviewRef.current);
    return () => prev.unmount();
  }, [view]);
  useEffect(() => {
    if (view !== "browse" || !prev) return;
    setPlaying(false); setClipIdx(0);
    prev.setObject(activeId);
  }, [activeId, view]);

  // Configure inspector reuses the same singleton viewport (only one view is live at a time).
  // Mount it into the inspector pane, point it at the selection, and seed the up-axis.
  //
  //The Buoyancy and Collision tabs host it in a DIFFERENT, bigger pane (same ref, other element),
  //so moving onto or off them has to remount it — hence `bigTab` in the deps.
  const BUm = (typeof ALand !== "undefined") && ALand.core && ALand.core.buoyancy;
  const buoyTab = kind === "object" && cfgTab === "buoyancy" && !!draftCfg.buoyant && !!BUm;
  const collTab = kind === "object" && cfgTab === "collision";
  const bigTab = buoyTab ? "buoyancy" : collTab ? "collision" : "";
  useEffect(() => {
    if (view !== "inspect" || !prev || !inspectPreviewRef.current || !sel) return;
    prev.mount(inspectPreviewRef.current);
    prev.setObject(sel.id);
    prev.setUpAxis(draftCfg.upAxis || "y");
    return () => prev.unmount();
  }, [view, activeId, bigTab]);
  // Live-reflect the up-axis radio in the preview so orientation can be eyeballed.
  useEffect(() => {
    if (view === "inspect" && prev) prev.setUpAxis(draftCfg.upAxis || "y");
  }, [draftCfg.upAxis, view]);
  // Overlay the uploaded collision mesh (wireframe) only while Collider=mesh; clear otherwise.
  // Not on the Buoyancy tab: there the collider IS the box being edited, and a second cage
  // around the hull would only confuse which one floats. Not on the Collision tab either: that
  // draws the mesh's HULLS, which is what collides — the raw triangles are not.
  useEffect(() => {
    if (view !== "inspect" || !prev) return;
    if (draftCfg.collider === "mesh" && !bigTab) prev.setCollider(activeId);
    else prev.clearCollider();
  }, [draftCfg.collider, view, activeId, bigTab]);

  // COLLISION TAB → the preview (after the mount effect, for the same reason as Buoyancy's).
  // It draws ObjectPhysics.describeAsset(asset, draft) and hands back what it drew; handle drags
  // patch the draft ({colliderParts} / {colliderRadiusM}), and Save commits it like anything else.
  const collKey = collTab ? JSON.stringify([draftCfg.collider, draftCfg.colliderParts, draftCfg.colliderPartsScale, draftCfg.colliderRadiusM, draftCfg.walkSlopeDeg,
    draftCfg.collides, draftCfg.upAxis, draftCfg.scale, draftCfg.wind, draftCfg.occlusion, draftCfg.colliderMesh, draftCfg.colliderTris, collSel]) : "";
  useEffect(() => {
    if (!collTab || view !== "inspect" || !prev || !prev.setCollision || !sel) { if (!collTab && collDesc) setCollDesc(null); return; }
    setCollDesc(prev.setCollision(sel.id, { cfg: draftCfg, scale: draftCfg.scale != null ? +draftCfg.scale : 1, sel: collSel, onSelect: setCollSel, onMode: setCollMode },
      (patch) => setDraftCfg(p => ({ ...p, ...patch }))));
  }, [collKey, view, activeId, collTab]);
  useEffect(() => { setCollSel(0); setGenInfo(""); }, [activeId]);
  useEffect(() => { if (collTab && prev && prev.setCollisionMode) prev.setCollisionMode(collMode); }, [collMode, collTab, activeId]);
  useEffect(() => { if (collTab && prev && prev.setCollisionXray) prev.setCollisionXray(collXray); }, [collXray, collTab, activeId]);

  // BUOYANCY TAB → the preview. Declared AFTER the mount effect on purpose: effects run in
  // declaration order, so on a (re)mount the model is borrowed before the ghost is cloned from it.
  // Handle drags write straight back into the draft (the box IS the draft); Save commits it.
  const buoyRes = (buoyTab && sel) ? BUm.resolve(draftCfg, sel.size) : null;
  const buoyMask = (draftCfg.buoyancy && draftCfg.buoyancy.mask) || null;
  const buoyKey = buoyRes ? JSON.stringify([buoyRes, draftCfg.scale, draftCfg.upAxis, buoyMask]) : "";
  useEffect(() => {
    if (!buoyRes || view !== "inspect" || !prev || !prev.setBuoyancy) return;
    prev.setBuoyancy({ size: buoyRes.size, offset: buoyRes.offset, density: buoyRes.density,
                       scale: draftCfg.scale != null ? +draftCfg.scale : 1,
                       // The whole draft, so the preview builds the water mask the world will.
                       cfg: { ...draftCfg, buoyant: true } },
      (box) => setDraftCfg(p => ({ ...p, buoyancy: { ...(p.buoyancy || {}), ...BUm.resolve(p, sel.size), size: box.size, offset: box.offset } })));
  }, [buoyKey, view, activeId, buoyTab]);
  useEffect(() => {
    if (!buoyTab) { if (buoyWind) setBuoyWind(false); return; }
    if (prev && prev.setBuoyancyWind) prev.setBuoyancyWind(buoyWind, windSpeed);
  }, [buoyTab, buoyWind, windSpeed, activeId]);
  useEffect(() => {
    if (!buoyTab) { if (buoySea) setBuoySea(false); return; }
    if (prev && prev.setBuoyancySeaView) prev.setBuoyancySeaView(buoySea);
  }, [buoyTab, buoySea, activeId, draftCfg.buoyancy && draftCfg.buoyancy.mask]);
  // Spread the stored block first: resolve() returns only size/offset/density, so building the
  // block from it alone would wipe anything else kept there (the water mask) on every slider move.
  const setBuoy = (patch) => setDraftCfg(p => ({ ...p, buoyancy: { ...(p.buoyancy || {}), ...BUm.resolve(p, sel && sel.size), ...patch } }));
  // Ticking "Is buoyant" seeds the box from the model's bounds the first time; unticking keeps the
  // box, so ticking it again does not throw away a box someone sized by hand.
  const toggleBuoyant = () => setDraftCfg(p => {
    const on = !p.buoyant;
    const next = { ...p, buoyant: on };
    if (on && !p.buoyancy && BUm) next.buoyancy = BUm.resolve(p, sel && sel.size);
    return next;
  });

  const onFiles = (e) => {
    const files = e.target.files;
    // Imports land in the open folder, so its Collision rule (and filing) applies at once.
    if (lib && files && files.length) lib.importFiles(files, { folder: (foldersApi && activeFolder !== "all") ? activeFolder : null });
    e.target.value = "";
  };
  const use = () => { if (sel && onSelect) onSelect(sel.id, sel); onClose(); };
  // Open the Configure inspector for an asset (defaults to the current selection). Accepts a
  // target so a double-click can configure that card directly without a prior single-click.
  // Declared above openInspect because that is where they are first USED — see the block below
  // setCfg for why the alpha group commits live and why the commit is debounced.
  const alphaTimer = useRef(null);
  const alphaOrig = useRef(null);   // what the alpha keys were when Configure opened; Back restores it
  const flushAlpha = () => { if (alphaTimer.current) { clearTimeout(alphaTimer.current); alphaTimer.current = null; } };
  const openInspect = (a) => {
    const t = a || sel;
    if (!t) return;
    setActiveId(t.id);
    const c = t.config || {};
    setDraftCfg({ ...c });
    // Snapshot for Back. The defaults are RESOLVED here rather than at revert time so the restore
    // patch never writes `undefined` into asset.config — setConfig assigns every key it is given,
    // and those keys ride straight out to objects.json.
    flushAlpha();
    alphaOrig.current = {
      alphaMode: c.alphaMode || "auto",
      alphaTest: c.alphaTest != null ? +c.alphaTest : 0.5,
      alphaEdge: c.alphaEdge === "hard" ? "hard" : "coverage",
    };
    // Seed from what the asset actually has. Defaulting to "auto" (as this used to) hid the
    // upload control behind a dropdown change for every asset ever imported, since the upload
    // row only renders in "custom".
    setLodBusy(false);
    setCfgTab("setup"); setMatBusy(false); setMatLevel(0); matPick.current = null;
    setBuoyWind(false);
    setDraftFolder(t.folder || null);
    if (canInspect && lib.analyzeSplit) {
      const info = lib.analyzeSplit(t.id);
      setSplitInfo(info);
      setSplitMode(info.suggested || "grid");
      setSplitRows(info.grid.rows || 2); setSplitCols(info.grid.cols || 2);
    } else setSplitInfo(null);
    setView("inspect");
  };
  // Attach LOD meshes. These are REALLY LOADED — the library parses each file, normalizes its
  // materials and keeps the scene, which is what gets rendered at distance and exported as a
  // per-level GLB on save. (It used to call countMeshTris, which explicitly discards the scene,
  // so the levels were nothing but filenames in a table.)
  //
  // The picker is multi-select and accepts images alongside the meshes, so an impostor can be
  // brought in together with its own billboard atlas in one go.
  const onLodFiles = (e) => {
    const files = Array.from(e.target.files || []);
    e.target.value = "";
    if (!files.length || !sel || !lib.loadLodMesh) return;
    setLodBusy(true);
    lib.loadLodMesh(sel.id, files, () => {
      setLodBusy(false);
      const c = (lib.getAsset ? lib.getAsset(sel.id) : null);
      // The library owns the ranking (by triangle count) and the default switch thresholds, so
      // pull its result back into the draft rather than re-deriving it here.
      if (c && c.config) setDraftCfg(p => ({ ...p, customLods: (c.config.customLods || []).slice() }));
    });
  };
  const clearLods = () => {
    if (sel && lib.clearLodMeshes) lib.clearLodMeshes(sel.id);
    setDraftCfg(p => ({ ...p, customLods: [] }));
  };
  // Edit one level's switch threshold. `_screenEdited` stops the library re-seeding it from the
  // level's rank the next time something is attached.
  const setLodScreen = (i, v) => setDraftCfg(p => {
    const list = (p.customLods || []).slice();
    if (!list[i]) return p;
    list[i] = { ...list[i], screen: Math.max(1, Math.min(99, v)), _screenEdited: true };
    if (sel && lib.setConfig) lib.setConfig(sel.id, { customLods: list });
    return { ...p, customLods: list };
  });
  const onColliderFile = (e) => {
    const f = e.target.files && e.target.files[0];
    e.target.value = "";
    if (!f || !sel || !lib.loadColliderMesh) return;
    lib.loadColliderMesh(sel.id, f, (ok) => {
      if (!ok) { window.alert(t("Couldn't read that collision mesh (need .glb/.gltf).")); return; }
      const s = lib.getAssets().find(a => a.id === sel.id);
      setDraftCfg(p => ({ ...p, collider: "mesh", colliderMesh: f.name, colliderTris: (s && s.config && s.config.colliderTris) || 0 }));
      if (prev && !collTab) prev.setCollider(sel.id);
    });
  };
  const setCfg = (k, v) => setDraftCfg(p => ({ ...p, [k]: v }));

  // THE ALPHA CONTROLS APPLY LIVE. They are the one group in this tab whose whole purpose is to
  // change how the asset LOOKS, and staging them in draftCfg meant you could not see what you
  // were choosing until you left the pane — the cut-off slider in particular appeared dead.
  // `lib.setConfig` re-runs the cutout policy over asset.scene + _lodScenes, and those materials
  // are the same objects the preview has reparented, so the change lands on screen.
  //
  // DEBOUNCED, and that is load-bearing rather than polish: each commit runs through
  // ObjectMaterial.prepareCutoutTexture, which rebuilds a full CPU mip chain over (for the grass
  // pack) a 2048² image. The rebuild is guarded against moves under 0.02 and the slider steps
  // 0.01, so an undebounced drag across the range would still fire ~45 chain rebuilds.
  const setAlphaCfg = (k, v) => {
    setDraftCfg(p => ({ ...p, [k]: v }));
    if (!sel || !lib.setConfig) return;
    const id = sel.id;
    flushAlpha();
    alphaTimer.current = setTimeout(() => { alphaTimer.current = null; lib.setConfig(id, { [k]: v }); }, 120);
  };
  // Leaving the pane by any route must not let a queued commit land afterwards — on Back that
  // would re-apply the very edit the revert just undid.
  useEffect(() => flushAlpha, []);

  // MATERIAL MAPS APPLY IMMEDIATELY, not through draftCfg — same as the collision mesh and LOD
  // uploads above, and for the same reason: the library mutates the live material objects
  // (which ObjectInstancer and ObjectPreview both hold by reference), so the change is already
  // on screen. Staging it as "draft" state would be a lie about what has happened.
  const pickMatTexture = (matKey, channel) => {
    matPick.current = { matKey, channel };
    if (matFileRef.current) matFileRef.current.click();
  };
  const onMatFile = (e) => {
    const f = e.target.files && e.target.files[0];
    e.target.value = "";
    const pick = matPick.current;
    matPick.current = null;
    if (!f || !pick || !sel || !lib.setMaterialTexture) return;
    setMatBusy(true);
    lib.setMaterialTexture(sel.id, matLevel, pick.matKey, pick.channel, f, (ok) => {
      setMatBusy(false);
      if (!ok) window.alert(t("Couldn't decode \"{name}\" as an image.", { name: f.name }));
    });
  };
  const setMatParam = (matKey, key, value) => lib.setMaterialParam(sel.id, matLevel, matKey, key, value);
  const removeAsset = (a) => {
    if (!a || !lib.remove) return;
    if (!window.confirm(t("Delete \"{name}\" from the library?", { name: a.name }))) return;
    if (activeId === a.id) setActiveId(null);
    lib.remove(a.id);
    if (view === "inspect") setView("browse");
  };
  const importedCount = assets.filter(a => a.kind === "Imported").length;

  // Folders (objects only) — same prompt-based create/rename/delete as the material modal.
  const newFolder = () => { const n = window.prompt(t("New folder name:"), "Folder"); if (n && foldersApi) { foldersApi.createFolder(n.trim() || "Folder"); force(); } };
  const renameFolder = (f) => { const n = window.prompt(t("Rename folder:"), f.name); if (n && foldersApi) { foldersApi.renameFolder(f.id, n.trim() || f.name); force(); } };
  const deleteFolder = (f) => { if (foldersApi) { foldersApi.deleteFolder(f.id); if (activeFolder === f.id) setActiveFolder("all"); force(); } };

  // Groups (objects only) — reusable named asset-sets, built by multi-selecting cards. A group can
  // be added to a scatter palette as one entry (resolves to a random member when drawn).
  const activeGroupObj = activeGroup ? groups.find(g => g.id === activeGroup) : null;
  const pickGroupNav = (g) => { setActiveGroup(g.id); setActiveFolder("all"); cancelSelect(); };
  const renameGroup = (g) => { const n = window.prompt(t("Rename group:"), g.name); if (n && groupsApi) { groupsApi.renameGroup(g.id, n.trim() || g.name); force(); } };
  const deleteGroup = (g) => {
    if (!groupsApi || !window.confirm(t("Delete group \"{name}\"? (the objects themselves stay)", { name: g.name }))) return;
    groupsApi.deleteGroup(g.id);
    if (activeGroup === g.id) setActiveGroup(null);
    cancelSelect(); force();
  };
  const toggleSelect = (id) => setSelectedIds(prev => { const n = new Set(prev); n.has(id) ? n.delete(id) : n.add(id); return n; });
  const enterSelectCreate = () => { setEditingGroupId(null); setSelectedIds(new Set()); setSelectMode(true); };
  const enterSelectEdit = (g) => { setEditingGroupId(g.id); setSelectedIds(new Set(g.assetIds || [])); setSelectMode(true); };
  function cancelSelect() { setSelectMode(false); setSelectedIds(new Set()); setEditingGroupId(null); }
  const confirmSelect = () => {
    if (!groupsApi || !selectedIds.size) return;
    if (editingGroupId) { groupsApi.setGroupMembers(editingGroupId, [...selectedIds]); }
    else { const n = window.prompt(t("Group name:"), "Group"); if (!n) return; groupsApi.createGroup(n.trim() || "Group", [...selectedIds]); }
    cancelSelect(); force();
  };

  // Visible cards: a group filter (its members) takes precedence; else folder filter, but a search
  // query goes GLOBAL (across folders/groups).
  const q = query.trim().toLowerCase();
  const visible = assets.filter(a => {
    if (q) return (a.name || "").toLowerCase().includes(q);
    if (activeGroupObj) return (activeGroupObj.assetIds || []).indexOf(a.id) >= 0;
    return activeFolder === "all" || (a.folder || null) === activeFolder;
  });

  // Whether this asset actually has multiple separable parts (vs a single welded object).
  const splittable = !!splitInfo && !(sel && sel.skinned) && !(sel && sel.compressedTextures) && splitInfo.meshes > 0 &&
    (splitInfo.connected.count > 1 || splitInfo.grid.cells > 1 || splitInfo.node.count > 1);
  // Split: estimated child count for the chosen mode (grid shows its rows×cols target).
  const splitCount = splitInfo
    ? (splitMode === "node" ? splitInfo.node.count : splitMode === "connected" ? splitInfo.connected.count : (splitRows * splitCols))
    : 0;
  // COMMIT THE DRAFT BEFORE SPLITTING. Everything the inspector edits lives in `draftCfg`, local
  // React state, and `saveInspect` is the only thing that ever pushes it into the library. Split
  // used to skip that and go straight to splitAsset — which reads the asset's LAST SAVED config —
  // so sizing an asset and then hitting Split gave every child the PRE-EDIT scale and discarded
  // the edit on the parent too. The visible symptom is the children springing back to their
  // original size, one resize per child to undo.
  // No picker: an asset is Single LOD until a mesh is attached, then Custom (clearing goes back).
  const lodMode = (draftCfg.customLods && draftCfg.customLods.length) ? "custom" : "none";
  const commitDraft = () => {
    if (!sel || !lib.setConfig) return;
    flushAlpha();   //draftCfg already carries the alpha keys; a queued commit would only repeat it
    lib.setConfig(sel.id, kind === "object"
      ? { ...draftCfg, lodMode, useLOD: lodMode !== "none" }
      : { ...draftCfg });
    if (lib.setFolder) lib.setFolder(sel.id, draftFolder);
  };
  const saveInspect = () => { commitDraft(); setView("browse"); };
  // Back discards the draft — and the alpha group is the one part of it that has ALREADY been
  // applied to the live materials, so discarding it means actively putting it back. Everything
  // else in this pane that applies immediately (collider uploads, LOD attaches, material maps)
  // deliberately survives Back; alpha does not, because it is a look you were trying out.
  const cancelInspect = () => {
    flushAlpha();
    if (kind === "object" && sel && lib.setConfig && alphaOrig.current) lib.setConfig(sel.id, alphaOrig.current);
    setView("browse");
  };
  const doSplit = () => {
    if (!sel || !lib.splitAsset) return;
    commitDraft();   //setConfig merges synchronously, so the split below sees the new values
    lib.splitAsset(sel.id, { mode: splitMode, rows: splitRows, cols: splitCols });
    setView("browse");
  };

  // Clip playback in the preview pane.
  const clips = (sel && sel.animations) ? sel.animations : [];
  const togglePlay = () => {
    if (!prev) return;
    if (playing) { prev.pause(); setPlaying(false); }
    else { prev.playClip(clipIdx); setPlaying(true); }
  };

  // Sound audition (browse + configure panes) — one preview at a time via the library.
  const [auditioning, setAuditioning] = useState(false);
  const toggleAudition = () => {
    if (kind !== "sound" || !sel || !lib.preview) return;
    if (auditioning) { lib.stopPreview(); return; }          // stop fires onEnd → resets state
    setAuditioning(true);
    // Configure auditions its unsaved draft level; browsing uses the clip's saved one.
    const level = view === "browse" ? undefined : draftCfg.gain;
    if (!lib.preview(sel.id, () => setAuditioning(false), level)) setAuditioning(false);
  };
  useEffect(() => { if (kind === "sound" && auditioning && view !== "browse" && lib.setPreviewGain) lib.setPreviewGain(draftCfg.gain != null ? +draftCfg.gain : 1); }, [draftCfg.gain]); // eslint-disable-line

  // Target level (sounds): the clip's gain follows from its measured loudness.
  const [measuring, setMeasuring] = useState(null);   // id of the clip being measured
  const [measureFailed, setMeasureFailed] = useState(null);
  const draftIdRef = useRef(null);
  draftIdRef.current = activeId;
  const setTargetLevel = (target) => {
    const SL = ALand.runtime.SoundLibrary, id = sel.id;
    // Back to manual keeps the level, up to what the manual slider can show.
    if (target == null) { setDraftCfg(p => ({ ...p, targetLufs: null, gain: Math.min(2, p.gain != null ? +p.gain : 1) })); return; }
    setDraftCfg(p => SL.applyTarget({ ...p, targetLufs: target }));
    if (draftCfg.levels || measuring === id) return;
    setMeasuring(id); setMeasureFailed(null);
    lib.measureLevels(id, (levels) => {
      setMeasuring(m => (m === id ? null : m));
      if (!levels || levels.lufs == null) setMeasureFailed(id);
      if (levels && draftIdRef.current === id) setDraftCfg(p => SL.applyTarget({ ...p, levels }));
    });
  };
  useEffect(() => { if (auditioning && lib.stopPreview) lib.stopPreview(); }, [activeId, view]); // eslint-disable-line
  useEffect(() => () => { if (kind === "sound" && lib && lib.stopPreview) lib.stopPreview(); }, []);

  // LOD rows: the embedded mesh (LOD0) plus the hand-authored meshes attached to this asset.
  // NO FABRICATED ROWS — this used to invent three "auto (decimate)" levels from hardcoded
  // ratios, which read as a working feature when there is no decimator and never has been.
  // The table now shows exactly what will render.
  const lodRows = (a, mode, custom) => {
    const base = (a.lods && a.lods[0]) || { name: "LOD0", source: "mesh", tris: a.tris || 0, screen: 100 };
    const rows = [base];
    if (mode === "custom" && custom && custom.length) {
      custom.forEach((c, i) =>
        rows.push({ name: `LOD${i + 1}`, source: "custom", label: c.name, tris: c.tris || 0,
                    screen: c.screen != null ? c.screen : ALand.runtime.ObjectLibrary.lodScreenDefault(i) }));
    }
    return rows;
  };

  // Distance (m) at which a level with this screen % takes over, for this asset's height at its
  // base scale: coverage = h/d · k · 100, k = 1/(2·tan(fov/2)). Null when the height is unknown.
  const lodMetres = (a, screen) => {
    const h = (a && a.size && a.size.y) * ((draftCfg && draftCfg.scale) || 1);
    if (!(h > 0) || !(screen > 0)) return null;
    const cam = document.querySelector("a-scene")?.camera;
    const fov = (cam && cam.isPerspectiveCamera && cam.fov) || 80;
    const k = 1 / (2 * Math.tan(fov * Math.PI / 360));
    return Math.round(h * k * 100 / screen);
  };

  const browseBody = () => (
    <div className="mbody">
      <div className="nav">
        <div className="group">{t("Library")}</div>
        <div className={`nitem ${activeFolder === "all" && !activeGroup ? "active" : ""}`} onClick={() => { setActiveFolder("all"); setActiveGroup(null); }}>
          <I.Folder /><span>{t("All {things}", { things: t(cfg.title) })}</span><span className="count">{assets.length}</span>
        </div>
        {foldersApi ? (
          folders.map(f => {
            const c = assets.filter(a => a.folder === f.id).length;
            return (
              <div key={f.id} className={`nitem ${activeFolder === f.id && !activeGroup ? "active" : ""}`}
                   onClick={() => { setActiveFolder(f.id); setActiveGroup(null); }} onDoubleClick={() => renameFolder(f)}>
                <I.Folder /><span style={{ flex: 1, minWidth: 0, overflow: "hidden", textOverflow: "ellipsis" }}>{f.name}</span>
                {kind === "object" && foldersApi.setCollision && (() => {
                  // The folder's Collision rule: the default for every asset in it that has not
                  // picked its own. Click cycles Auto → Solid → Phantom.
                  const rule = f.collision || "auto";
                  const next = { auto: "solid", solid: "phantom", phantom: "auto" }[rule];
                  return (
                    <button className={`colltag ${rule}`} title={t("Collision: {rule} — click for {next}", { rule: t(COLLIDES_LABEL[rule]), next: t(COLLIDES_LABEL[next]) })}
                            onClick={(e) => { e.stopPropagation(); foldersApi.setCollision(f.id, next); force(); }}>
                      {t(COLLIDES_LABEL[rule])}
                    </button>
                  );
                })()}
                <span className="count">{c}</span>
                <button className="x" title={t("Delete folder")} style={{ marginLeft: 2 }}
                        onClick={(e) => { e.stopPropagation(); deleteFolder(f); }}><I.Close /></button>
              </div>
            );
          })
        ) : (
          <>
            <div className="group">{t("Project")}</div>
            <div className="nitem"><I.Import /><span>{t("Imported")}</span><span className="count">{importedCount}</span></div>
          </>
        )}
        {groupsApi && groups.length > 0 && (
          <>
            <div className="group">{t("Groups")}</div>
            {groups.map(g => (
              <div key={g.id} className={`nitem ${activeGroup === g.id ? "active" : ""}`}
                   onClick={() => pickGroupNav(g)} onDoubleClick={() => renameGroup(g)} title={tp("{name} — {count} object", "{name} — {count} objects", (g.assetIds || []).length, { name: g.name })}>
                <I.Objects /><span style={{ flex: 1, minWidth: 0, overflow: "hidden", textOverflow: "ellipsis" }}>{g.name}</span>
                <span className="count">{(g.assetIds || []).length}</span>
                <button className="x" title={t("Delete group")} style={{ marginLeft: 2 }}
                        onClick={(e) => { e.stopPropagation(); deleteGroup(g); }}><I.Close /></button>
              </div>
            ))}
          </>
        )}
        {linkedApi && linkedSets.length > 0 && (
          <>
            <div className="group">{t("Linked objects")}</div>
            {linkedSets.map(s => (
              <div key={s.id} className="nitem"
                   onClick={() => { if (onPickLinkedSet) { onPickLinkedSet(s.id); onClose(); } }}
                   onDoubleClick={(e) => { e.stopPropagation(); const n = window.prompt(t("Rename linked object:"), s.name); if (n && n.trim()) { linkedApi.rename(s.id, n.trim()); force(); } }}
                   title={t("{name}: {count} parts, {lights} lights. Click to place it with Single; double-click to rename.",
                            { name: s.name, count: (s.parts || []).length, lights: (s.lights || []).length })}>
                <I.Link /><span style={{ flex: 1, minWidth: 0, overflow: "hidden", textOverflow: "ellipsis" }}>{s.name}</span>
                <span className="count">{(s.parts || []).length}</span>
                <button className="x" title={t("Delete this saved linked object")} style={{ marginLeft: 2 }}
                        onClick={(e) => {
                          e.stopPropagation();
                          if (!window.confirm(t("Delete the saved linked object \"{name}\"? Copies already placed stay as they are.", { name: s.name }))) return;
                          linkedApi.remove(s.id); force();
                        }}><I.Close /></button>
              </div>
            ))}
          </>
        )}
        <div style={{ flex: 1 }} />
        {foldersApi && <button className="btn sm" style={{ margin: 8 }} onClick={newFolder}><I.Plus /> {t("Folder")}</button>}
        <input ref={fileRef} type="file" accept={cfg.accept} multiple style={{ display: "none" }} onChange={onFiles} />
      </div>

      <div className="gallery">
        <div className="ghead">
          <div className="search">
            <I.Search />
            <input value={query} onChange={(e) => setQuery(e.target.value)} placeholder={t("Search all {things}…", { things: t(cfg.title).toLowerCase() })}
                   style={{ background: "transparent", border: "none", outline: "none", color: "var(--text)", fontSize: 12, width: "100%" }} />
          </div>
          {canInspect && groupsApi && (selectMode ? (
            <>
              <button className="btn sm" style={{ whiteSpace: "nowrap", flexShrink: 0 }} disabled={!selectedIds.size} onClick={confirmSelect}>
                {editingGroupId ? t("Save ({count})", { count: selectedIds.size }) : t("Create Group ({count})", { count: selectedIds.size })}
              </button>
              <button className="btn sm" style={{ whiteSpace: "nowrap", flexShrink: 0 }} onClick={cancelSelect}>{t("Cancel")}</button>
            </>
          ) : (
            <>
              {activeGroupObj && <button className="btn sm" style={{ whiteSpace: "nowrap", flexShrink: 0 }} onClick={() => enterSelectEdit(activeGroupObj)}><I.Objects /> {t("Edit")}</button>}
              <button className="btn sm" style={{ whiteSpace: "nowrap", flexShrink: 0 }} disabled={!assets.length}
                      title={assets.length ? t("Build a group from selected objects") : t("Import objects first")} onClick={enterSelectCreate}><I.Plus /> {t("Group")}</button>
            </>
          ))}
          {/* A live stream is a clip whose "file" is a URL — an internet radio station, an
              Icecast/HLS endpoint. Any emitter (point, line, ambient bed) can reference it,
              because the stream-ness lives on the ASSET, not the emitter. */}
          {kind === "sound" && (
            <button className="btn sm" style={{ whiteSpace: "nowrap", flexShrink: 0 }}
                    title={t("Add an internet radio / streaming URL as a clip. Plays live instead of being loaded into memory — the endpoint must allow cross-origin access (CORS) or it will be silent.")}
                    onClick={() => {
                      let url = (window.prompt(t("Stream URL (internet radio, Icecast, HLS…)")) || "").trim();
                      if (!url) return;
                      // An .m3u/.pls is a PLAYLIST FILE, not audio — a text file naming the
                      // real stream. Feeding one to an <audio> element mostly doesn't work,
                      // and "I pasted the URL off their site and got nothing" is the obvious
                      // first stumble, so strip it rather than let it fail silently.
                      const wasPlaylist = /\.(m3u8?|pls)$/i.test(url);
                      if (/\.m3u$/i.test(url) || /\.pls$/i.test(url)) url = url.replace(/\.(m3u|pls)$/i, "");
                      if (!lib || !lib.addStream) return;
                      const a = lib.addStream({ url });
                      if (!a) return;
                      if (wasPlaylist && !/\.m3u8$/i.test(url)) {
                        console.info("[a-faraway-land] stripped a playlist extension — using the stream directly:", url);
                      }
                      // Report shippability up front. The editor relays through the dev
                      // server so authoring works regardless; a compiled build cannot.
                      const A = window.ALandEditor && window.ALandEditor.audition;
                      if (A && A.checkStream) A.checkStream(url).then((r) => {
                        if (!r.ok) console.warn("[a-faraway-land] stream unreachable:", url, r);
                        else if (!r.corsOk) console.warn(
                          "[a-faraway-land] '" + a.name + "' plays in the editor (relayed) but sends no CORS " +
                          "header, so it will be SILENT in a compiled build unless you proxy it yourself:", url);
                      });
                    }}><I.Plus /> {t("Stream URL")}</button>
          )}
          <button className="btn sm" style={{ whiteSpace: "nowrap", flexShrink: 0 }} onClick={() => fileRef.current && fileRef.current.click()}><I.Import /> {t("Import")}</button>
        </div>
        {selectMode && (
          <div style={{ padding: "5px 12px", fontSize: 11, color: "var(--text-dim)", background: "rgba(107,138,255,.10)", borderBottom: "1px solid var(--border)" }}>
            {editingGroupId ? t("Editing group members — click objects to add/remove, then Save.") : t("Building a group — click objects to select, then Create Group.")}
          </div>
        )}
        <div className="ggrid" {...(selectMode ? {} : { "data-pickgrid": true, tabIndex: 0 })}>
          {visible.map(a => {
            const thumb = cfg.thumb(a);
            const picked = selectMode && selectedIds.has(a.id);
            return (
              <div key={a.id} {...(selectMode ? {} : { "data-pick": activeId === a.id ? "on" : "off" })} className={`gcard ${(selectMode ? picked : activeId === a.id) ? "active" : ""}`}
                   onClick={() => (selectMode ? toggleSelect(a.id) : setActiveId(a.id))}
                   onDoubleClick={() => { if (selectMode) return; canInspect ? openInspect(a) : use(); }}>
                <div className="thumb" style={{ background: "#0e1014", display: "flex", alignItems: "center", justifyContent: "center" }}>
                  {thumb ? <img src={thumb} alt={a.name} style={{ width: "100%", height: "100%", objectFit: "contain" }} />
                     : <span style={{ color: "var(--text-faint)", fontSize: 10 }}>{a._failed ? "✕" : "…"}</span>}
                </div>
                {picked && <div style={{ position: "absolute", top: 4, left: 4, zIndex: 2, width: 18, height: 18, borderRadius: 9,
                        background: "var(--accent,#6b8aff)", color: "#fff", fontSize: 12, lineHeight: "18px", textAlign: "center" }}>✓</div>}
                <div className="badge">{kind === "object" ? (a.format || "glTF").split(" ")[0] : kind === "sound" ? (a.format || "aud").toUpperCase() : "HM"}</div>
                {!selectMode && lib.remove && <button className="x" title={t("Delete from library")}
                        style={{ position: "absolute", top: 4, right: 4, zIndex: 2 }}
                        onClick={(e) => { e.stopPropagation(); removeAsset(a); }}><I.Close /></button>}
                <div className="lbl">
                  <div className="n">{a.name}</div>
                  <div className="k">{cfg.meta(a)}{kind === "object" && a.animations && a.animations.length ? " · " + t("▸anim") : ""}</div>
                </div>
              </div>
            );
          })}
          {visible.length === 0 && (
            <div style={{ gridColumn: "1 / -1", minHeight: 160, padding: 24, color: "var(--text-faint)", fontSize: 12,
                          display: "flex", alignItems: "center", justifyContent: "center", textAlign: "center" }}>
              {activeGroupObj ? t("This group has no objects yet — add some with Edit.")
                : assets.length === 0 ? t("No {things} yet — Import to add to the library.", { things: t(cfg.title).toLowerCase() })
                                   : (q ? t("Nothing matches your search.") : t("This folder is empty."))}
            </div>
          )}
        </div>
      </div>

      <div className="preview">
        <div className="pv" style={{ background: "#0e1014" }}>
          {prev
            ? <div ref={objPreviewRef} style={{ position: "absolute", inset: 0 }} />
            : (sel && cfg.thumb(sel)
                ? <img src={cfg.thumb(sel)} alt={sel.name} style={{ position: "absolute", inset: 0, width: "100%", height: "100%", objectFit: "contain" }} />
                : null)}
          {!sel && <span style={{ position: "absolute", inset: 0, display: "flex", alignItems: "center",
                    justifyContent: "center", color: "var(--text-faint)", fontSize: 11, pointerEvents: "none" }}>{t("select an asset")}</span>}
          {sel && prev && <span style={{ position: "absolute", left: 6, bottom: 6, fontSize: 8.5, color: "var(--text-faint)",
                    pointerEvents: "none", letterSpacing: ".04em" }}>{t("drag · scroll")}</span>}
        </div>
        <div className="pv-info">
          <div className="pk">{kind === "object" ? `Object · ${sel ? (sel.format || "glTF") : "glTF"}` : kind === "sound" ? `Sound · ${sel ? (sel.format || "clip") : "clip"}` : t("Terrain · Heightmap")}</div>
          <div className="pn">{sel ? sel.name : "—"}</div>
        </div>
        {sel && clips.length > 0 && (
          <div style={{ display: "flex", gap: 6, alignItems: "center", padding: "0 12px 8px" }}>
            <button className="btn sm" onClick={togglePlay} title={playing ? t("Pause") : t("Play clip")}>
              {playing ? "❚❚" : "▸"}
            </button>
            <select value={clipIdx} onChange={(e) => { const i = +e.target.value; setClipIdx(i); if (playing && prev) prev.playClip(i); }}
                    className="dd" style={{ flex: 1 }}>
              {clips.map((c, i) => <option key={i} value={i}>{c.name || `clip ${i + 1}`}{c.duration ? ` · ${c.duration.toFixed(1)}s` : ""}</option>)}
            </select>
          </div>
        )}
        <div style={{ padding: "0 12px 6px", fontSize: 9.5, color: "var(--text-faint)", textTransform: "uppercase", letterSpacing: ".08em" }}>{t("Details")}</div>
        <div className="pv-channels">
          <div className="ch"><span className="sw" style={{ background: "#7a85b0" }} />{sel ? cfg.meta(sel) : t("no selection")}</div>
          {sel && <div className="ch"><span className="sw" style={{ background: "#6f8aa6" }} />{cfg.sub(sel)}</div>}
          {sel && kind === "object" && sel.materials != null &&
            <div className="ch"><span className="sw" style={{ background: "#a68a6f" }} />{tp("{count} material", "{count} materials", sel.materials)} · {t("{count} verts", { count: sel.verts || 0 })}</div>}
          {sel && kind === "object" && (sel.skinned || (sel.animations && sel.animations.length > 0)) &&
            <div className="ch"><span className="sw" style={{ background: "#6fa68a" }} />
              {[sel.skinned ? t("Rigged · {count} bones", { count: sel.bones || 0 }) : "", sel.animations.length ? tp("{count} clip", "{count} clips", sel.animations.length) : ""].filter(Boolean).join(" · ")}</div>}
        </div>
        {kind === "sound" && sel && (
          <button className="btn sm" style={{ margin: "8px 12px 0" }} onClick={toggleAudition}>
            {auditioning ? t("■ Stop") : t("▶ Play clip")}
          </button>
        )}
        {(canInspect || kind === "sound" || kind === "cookie") && sel &&
          <button className="btn sm" style={{ margin: "8px 12px" }} onClick={() => openInspect()}><I.Cog /> {kind === "sound" ? t("Configure clip…") : kind === "cookie" ? t("Configure cookie…") : t("Configure import…")}</button>}
      </div>
    </div>
  );

  // BUOYANCY TAB (styles.md §1). A big preview — the object see-through inside its box collider,
  // at its waterline; drag a ▢ corner or ● face to size the box, empty space to orbit — and a
  // ~240 px column: the box in metres, the material's density, and a wind preview. That is all
  // of it: there is no solver choice (water has one buoyancy model), no auto-fit, no guessed
  // density and no per-instance override (see the "Cut" list).
  const buoyancyBody = () => {
    const r = buoyRes;
    if (!r) return null;
    const frac = BUm.submergedFraction(r.density);
    const sinks = frac >= 1;
    const draft = r.size[1] * Math.min(1, frac);
    const scale = draftCfg.scale != null ? +draftCfg.scale : 1;
    const cs = BUm.correctedSize(sel && sel.size, draftCfg.upAxis);
    // Fixed per asset (never derived from the value being dragged, or the thumb would run away
    // from the pointer): twice the model's largest extent, and never under 2 m.
    const dimMax = Math.max(2, Math.ceil(Math.max(cs[0], cs[1], cs[2]) * scale * 2),
                            Math.ceil(Math.max(r.size[0], r.size[1], r.size[2])));
    const setDim = (i) => (v) => { const size = r.size.slice(); size[i] = Math.max(BUm.MIN_SIZE_M, +v); setBuoy({ size }); };
    // The box's centre relative to the model's (the ◆ handle drags the same thing). Raise it and the
    // model rides deeper. Range fixed per asset, like the size sliders.
    const setOff = (i) => (v) => { const offset = r.offset.slice(); offset[i] = +v; setBuoy({ offset }); };
    return (
      <div style={{ display: "grid", gridTemplateColumns: "minmax(0, 1fr) 240px", gap: 16, padding: 16, minHeight: 0 }}>
        <div style={{ position: "relative", border: "1px solid var(--border)", borderRadius: 5, background: "#0e1014",
                      overflow: "hidden", minHeight: 0 }}>
          {prev
            ? <div ref={inspectPreviewRef} style={{ position: "absolute", inset: 0 }} />
            : <span style={{ position: "absolute", inset: 0, display: "grid", placeItems: "center", color: "var(--text-faint)", fontSize: 11 }}>{t("no preview")}</span>}
          <div className="buoy-tip" style={{ left: 10, top: 8 }}>{buoySea ? t("sea view · orbit above to look into the hull") : t("▢ ● size · ◆ move (Shift: up/down) · drag to orbit · middle-drag to pan")}</div>
          <div className="buoy-tip" style={{ left: 10, bottom: 8, color: "var(--accent-text)" }}>
            {sinks ? t("sinks · no waterline") : t("waterline · {depth} m deep", { depth: draft.toFixed(2) })}
          </div>
          {buoyWind && <div className="buoy-tip" style={{ right: 10, top: 8 }}>{t("wind {speed} m/s", { speed: windSpeed })}</div>}
        </div>

        <div style={{ display: "flex", flexDirection: "column", minHeight: 0, minWidth: 0, overflowY: "auto", overflowX: "hidden" }}>
          <div style={{ display: "flex", flexDirection: "column", gap: 6, paddingBottom: 12 }}>
            <span style={{ fontSize: 9.5, color: "var(--text-faint)", textTransform: "uppercase", letterSpacing: ".06em" }}>{t("Box collider")}</span>
            <div>
              <Slider label="Width" value={r.size[0]} min={BUm.MIN_SIZE_M} max={dimMax} step={0.01} unit=" m" onChange={setDim(0)} />
              <Slider label="Height" value={r.size[1]} min={BUm.MIN_SIZE_M} max={dimMax} step={0.01} unit=" m" onChange={setDim(1)} />
              <Slider label="Depth" value={r.size[2]} min={BUm.MIN_SIZE_M} max={dimMax} step={0.01} unit=" m" onChange={setDim(2)} />
            </div>
            <span style={{ fontSize: 9.5, color: "var(--text-faint)", textTransform: "uppercase", letterSpacing: ".06em", marginTop: 4 }}>{t("Box position")}</span>
            <div>
              <Slider label="Offset X" value={r.offset[0]} min={-dimMax} max={dimMax} step={0.01} unit=" m" onChange={setOff(0)} />
              <Slider label="Offset Y" value={r.offset[1]} min={-dimMax} max={dimMax} step={0.01} unit=" m" onChange={setOff(1)} />
              <Slider label="Offset Z" value={r.offset[2]} min={-dimMax} max={dimMax} step={0.01} unit=" m" onChange={setOff(2)} />
            </div>
          </div>

          <div style={{ display: "flex", flexDirection: "column", gap: 6, padding: "12px 0", borderTop: "1px solid var(--border-soft)" }}>
            <span style={{ fontSize: 9.5, color: "var(--text-faint)", textTransform: "uppercase", letterSpacing: ".06em" }}>{t("Density")}</span>
            <div style={{ display: "flex", flexWrap: "wrap", gap: 4 }}>
              {BUm.PRESETS.map(pr => (
                <button key={pr.name} className={`bchip ${Math.abs(r.density - pr.density) < 0.005 ? "on" : ""}`}
                        onClick={() => setBuoy({ density: pr.density })}>
                  {t(pr.name)}<span className="v">{pr.density.toFixed(2)}</span>
                </button>
              ))}
            </div>
            <div style={{ marginTop: 4 }}>
              <Slider label={t("Density · sea {density}", { density: BUm.SEA_KG_L })} value={r.density} min={BUm.DENSITY_MIN} max={BUm.DENSITY_MAX}
                      step={0.01} unit=" kg/L" onChange={(v) => setBuoy({ density: +v })} />
            </div>
            {sinks
              ? <div style={{ padding: "6px 8px", borderRadius: 3, background: "var(--bg-panel-2)", color: "var(--danger)", fontWeight: 500, fontSize: 11 }}>{t("Sinks — heavier than water")}</div>
              : <div style={{ padding: "6px 8px", borderRadius: 3, background: "var(--bg-panel-2)", color: "var(--good)", fontWeight: 500, fontSize: 11 }}>
                  {t("Floats ~{pct} % under water", { pct: Math.round(frac * 100) })}</div>}
          </div>

          {/* WATER MASK — no sea inside a hull (ObjectWaterMask → a-water's exclusion atlas). */}
          <div style={{ display: "flex", flexDirection: "column", gap: 6, padding: "12px 0", borderTop: "1px solid var(--border-soft)" }}
               title={t("Hides the sea inside the hull, so you can look into a boat. Auto cuts the hull at its waterline. Mesh uses a part of the model you made for it; it is not drawn. The pink shape here is the mask.")}>
            <span style={{ fontSize: 9.5, color: "var(--text-faint)", textTransform: "uppercase", letterSpacing: ".06em" }}>{t("Water mask")}</span>
            <Seg label="" options={["None", "Auto", "Mesh"]}
                 value={({ auto: "Auto", mesh: "Mesh" })[(buoyMask && buoyMask.mode) || ""] || "None"}
                 onChange={(x) => setBuoy({ mask: x === "None" ? null : { ...(buoyMask || {}), mode: x.toLowerCase() } })} />
            {buoyMask && buoyMask.mode === "mesh" && (() => {
              const names = [];
              const asset = lib && lib.getAsset ? lib.getAsset(activeId) : null;
              if (asset && asset.scene) asset.scene.traverse((o) => { if (o !== asset.scene && o.name && names.indexOf(o.name) < 0) names.push(o.name); });
              return names.length
                ? <select className="dd" value={buoyMask.node || ""} onChange={(e) => setBuoy({ mask: { ...buoyMask, node: e.target.value || null } })}>
                    <option value="">{t("Pick the mask part…")}</option>
                    {names.map((n) => <option key={n} value={n}>{n}</option>)}
                  </select>
                : <div style={{ fontSize: 11, color: "var(--text-faint)" }}>{t("This model has no named parts. Name the mask part in your modelling tool and import again.")}</div>;
            })()}
            {buoyMask && buoyMask.mode === "auto" && (
              <Slider label="Margin" value={buoyMask.marginM ?? 0.25} min={0} max={1} step={0.05} unit=" m"
                      onChange={(v) => setBuoy({ mask: { ...buoyMask, marginM: +v } })} />
            )}
          </div>

          <div style={{ display: "flex", flexDirection: "column", gap: 6, padding: "12px 0", borderTop: "1px solid var(--border-soft)" }}>
            <span style={{ fontSize: 9.5, color: "var(--text-faint)", textTransform: "uppercase", letterSpacing: ".06em" }}>{t("Preview")}</span>
            <Slider label="Wind" value={windSpeed} min={0} max={20} step={1} unit=" m/s" onChange={(v) => setWindSpeed(+v)} />
            <button className={`btn ${buoySea ? "active" : ""}`} onClick={() => setBuoySea(v => !v)}
                    title={t("Shows what the world will show: the hull solid, the sea solid, and no box or handles in the way. With a water mask there is sea outside the hull and none inside it; without one the sea fills the hull. Drag to look from above.")}
                    style={{ width: "100%", justifyContent: "center", marginBottom: 6,
                             ...(buoySea ? { background: "var(--accent-soft)", borderColor: "var(--accent)", color: "var(--accent-text)" } : {}) }}>
              {buoySea ? t("Back to the box") : t("Sea view")}
            </button>
            <button className={`btn ${buoyWind ? "active" : ""}`} onClick={() => setBuoyWind(w => !w)}
                    title={t("Rides the box on a small wind sea in this pane, using a copy of a-water's buoyancy solver. The waves are a stand-in for a-water's at this wind; the world's own sea is what a placed object rides.")}
                    style={{ width: "100%", justifyContent: "center",
                             ...(buoyWind ? { background: "var(--accent-soft)", borderColor: "var(--accent)", color: "var(--accent-text)" } : {}) }}>
              <I.Wind /> {buoyWind ? t("Stop preview") : t("Preview with wind")}
            </button>
          </div>
        </div>
      </div>
    );
  };

  // COLLISION TAB (for_claub/design-brief-2026-10/collision-tab.md). A big preview of the shape
  // ObjectPhysics will build — green faces carry you, red ones stop you; drag the box's ▢ / ● or
  // the trunk's ● ring handle — and a ~240 px column: whether it collides, its shape, the walk
  // slope, and the uploaded mesh. Help stays in the ⓘ. Every value is a draft key; Save commits.
  // setConfig MERGES, so a cleared key is written as `undefined` (dropped from the JSON), never deleted.
  const collisionBody = () => {
    const d = collDesc;
    const asset = (lib && lib.getAsset) ? lib.getAsset(activeId) : null;
    const scale = draftCfg.scale != null ? +draftCfg.scale : 1;
    const OL = window.ALand && ALand.runtime && ALand.runtime.ObjectLibrary;
    // WHETHER it collides (ObjectLibrary.collidesOf): follow the folder, or pick.
    const folderRule = (draftFolder && foldersApi && foldersApi.collisionOf) ? foldersApi.collisionOf(draftFolder) : "auto";
    const own = ["auto", "solid", "phantom"].indexOf(draftCfg.collides) >= 0 ? draftCfg.collides
              : (draftCfg.collider === "none" ? "phantom" : "folder");
    const rule = own === "folder" ? folderRule : own;
    const pickRule = (v) => setDraftCfg(p => {
      const n = { ...p, collides: v === "folder" ? undefined : v };
      if (p.collider === "none") n.collider = "box";   // the old None is now Phantom's job
      return n;
    });
    // HOW it collides. Auto is stored as collider 'box' (the name predates the hull); Primitive
    // is 'parts' + colliderParts (ObjectColliders.partsOf). Leaving Primitive keeps the list, so
    // coming back finds it again.
    const shape = (draftCfg.collider === "trunk" || draftCfg.collider === "capsule") ? "trunk"
                : draftCfg.collider === "mesh" ? "mesh" : draftCfg.collider === "parts" ? "parts" : "auto";
    const hasMesh = !!draftCfg.colliderMesh;
    const cs = BUm ? BUm.correctedSize(sel && sel.size, draftCfg.upAxis) : [1, 1, 1];
    const r3 = (v) => Math.round(v * 1000) / 1000;
    const newPart = (type) => {
      const w = cs[0] * scale, h = cs[1] * scale, dp = cs[2] * scale;
      const size = type === "plane" ? [w, 0, dp] : type === "sphere" ? [0, 0, 0].fill(Math.min(w, h, dp))
                 : (type === "cylinder" || type === "capsule") ? [Math.min(w, dp) * 0.5, h, Math.min(w, dp) * 0.5]
                 : [w * 0.5, h * 0.5, dp * 0.5];
      if (type === "deck") return deckOf({ offset: [0, 0, 0], rot: [0, 0, 0], size: [w, 0.25, dp * 0.6] });
      return { type, offset: [0, 0, 0], rot: [0, 0, 0], size: size.map(r3) };
    };
    // A DECK FROM A BOX-ISH PART: three points along its longer level side, on its top face, the
    // shorter side its width. Drag the points (or Generate → Deck curve) to bend it.
    const deckOf = (pt) => {
      const z = pt.size || [1, 0.25, 1], alongX = z[0] >= z[2], L = Math.max(z[0], z[2]), W = Math.min(z[0], z[2]);
      const top = r3(z[1] / 2 - Math.min(z[1], 0.25) / 2), pts = [];
      [-0.5, 0, 0.5].forEach((f) => pts.push(alongX ? r3(L * f) : 0, top, alongX ? 0 : r3(L * f)));
      return { type: "deck", offset: (pt.offset || [0, 0, 0]).slice(), rot: (pt.rot || [0, 0, 0]).slice(),
               size: [r3(W), r3(Math.min(z[1], 0.25)) || 0.25, r3(W)], points: pts, segments: 24 };
    };
    // How long a deck is along the ground (first point to last), and that length changed by sliding
    // every point in or out from the middle; heights stay.
    const deckLen = (pt) => { const p = pt.points || []; if (p.length < 6) return 0; const n = p.length - 3;
      return Math.hypot(p[n] - p[0], p[n + 2] - p[2]); };
    const deckStretch = (pt, len) => { const L0 = deckLen(pt); if (!(L0 > 1e-6)) return pt;
      const k = Math.max(0.05, +len) / L0; return { ...pt, points: pt.points.map((v, i) => i % 3 === 1 ? v : r3(v * k)) }; };
    // THE IMPORT SCALE THE PARTS WERE AUTHORED AT (ObjectColliders.partsCarry): every write records it
    // (colliderPartsScale), and a list from before that — or authored at another scale — is first
    // rewritten at this one, so the part edited and the parts beside it never disagree.
    const OCm = window.ALand && ALand.runtime && ALand.runtime.ObjectColliders;
    const carryOf = (p) => (OCm && OCm.partsCarry)
      ? OCm.partsCarry({ ...p, collider: "parts" }, p.scale != null ? +p.scale : 1, Math.max(cs[0], cs[1], cs[2])) : 1;
    const stamped = (p, list) => ({ ...p, colliderParts: list, colliderPartsScale: p.scale != null ? +p.scale : 1 });
    const carried = (p) => (OCm && OCm.carryParts) ? OCm.carryParts(p.colliderParts || [], carryOf(p)) : (p.colliderParts || []);
    const parts = carried(draftCfg);   // what the fields show and edit: at the current scale
    const pickShape = (v) => {
      if (v === "mesh" && !hasMesh) { colliderFileRef.current && colliderFileRef.current.click(); return; }
      setDraftCfg(p => {
        if (v === "auto") return { ...p, collider: "box" };
        if (v === "parts") return stamped({ ...p, collider: "parts" }, (p.colliderParts && p.colliderParts.length) ? carried(p) : [newPart("box")]);
        return { ...p, collider: v };
      });
    };
    const setParts = (fn) => setDraftCfg(p => stamped(p, fn(carried(p).slice())));
    const sp = Math.min(collSel, parts.length - 1);
    const part = parts[sp] || null;
    const dpart = (d && d.kind === "compound" && d.parts[sp]) || null;   // resolved (model units)
    const editPart = (patch) => setParts(l => { if (l[sp]) l[sp] = { ...l[sp], ...patch }; return l; });
    const changeType = (type) => {
      if (!part || type === part.type) return;
      // Carry the size over from what is drawn (a hull has no size of its own).
      const h = dpart ? dpart.h.map(v => r3(v * 2 * scale)) : newPart(type).size;
      const size = type === "sphere" ? [0, 0, 0].fill(Math.max(h[0], h[1], h[2]))
                 : (type === "cylinder" || type === "capsule") ? [Math.max(h[0], h[2]), h[1], Math.max(h[0], h[2])] : h;
      if (type === "deck") { editPart(deckOf({ ...part, size })); return; }
      editPart({ type, size, points: undefined, tris: undefined, segments: undefined });
    };
    const setSize = (axes) => (v) => editPart({ size: (part.size || [1, 1, 1]).map((x, i) => axes.indexOf(i) >= 0 ? Math.max(0.05, +v) : x) });
    const setRot = (i) => (v) => editPart({ rot: (part.rot || [0, 0, 0]).map((x, k) => k === i ? +v : x) });
    const setOff = (i) => (v) => editPart({ offset: (part.offset || [0, 0, 0]).map((x, k) => k === i ? +v : x) });
    const generate = () => {
      if (!sel || !prev || !prev.generateCollision || genBusy) return;
      setGenBusy(true);
      const detail = genMethod === "branches" ? genDepth : genDetail;
      const opts = genMethod === "deck" ? { axis: genAxis === "auto" ? undefined : genAxis, thickness: genThick, from: genSpan[0] / 100, to: genSpan[1] / 100 }
                 : genMethod === "branches" ? { minRadius: genMinR, maxTris: genTris } : undefined;
      // Let the "Generating…" label paint before V-HACD blocks the thread.
      setTimeout(() => {
        prev.generateCollision(sel.id, draftCfg, genMethod, detail, opts).then((list) => {
          setGenBusy(false);
          if (!list) { setGenInfo(""); window.alert(t("Couldn't generate a shape for this model.")); return; }
          setGenInfo(list.info || "");
          // A deck is ADDED to what is there (railings, piers stay); every other method replaces the list.
          const keep = genMethod === "deck" && draftCfg.collider === "parts" ? carried(draftCfg) : [];
          setDraftCfg(p => stamped({ ...p, collider: "parts" }, keep.concat(list)));
          setCollSel(keep.length);
        }, (err) => { setGenBusy(false); console.warn("[a-land] generate collision failed", err); });
      }, 30);
    };
    const dimMax = Math.max(2, Math.ceil(Math.max(cs[0], cs[1], cs[2]) * scale * 2),
                            part && part.size ? Math.ceil(Math.max(part.size[0], part.size[1], part.size[2])) : 0);
    const radius = draftCfg.colliderRadiusM ?? (d && d.kind === "trunk" ? d.r * scale : 0.3);
    const slope = draftCfg.walkSlopeDeg > 0 ? draftCfg.walkSlopeDeg : 50;
    const walkOn = draftCfg.walkOn !== false;
    const stats = (d && (d.kind === "hulls" || d.kind === "compound") && prev && prev.collisionStats) ? prev.collisionStats() : null;
    const f2 = (v) => (+v).toFixed(2);
    const line = !d ? (rule === "phantom" ? t("Nothing — walked straight through.")
                      : t("Nothing — too small, or no trunk to bump into. Collides: Solid makes it collide."))
      : d.kind === "box" ? t("Box, {x} × {y} × {z} m.", { x: f2(d.h[0] * 2 * scale), y: f2(d.h[1] * 2 * scale), z: f2(d.h[2] * 2 * scale) })
      : d.kind === "compound" ? tp("{count} primitive", "{count} primitives", d.parts.length) + (stats ? " " + t("— {carry} of {faces} faces walkable.", { carry: stats.carry, faces: stats.faces }) : ".")
      : d.kind === "trunk" ? t("Trunk, {r} m radius, {h} m tall.", { r: f2(d.r * scale), h: f2(d.hh * 2 * scale) })
      : (d.source === "mesh" ? t("Your mesh") : t("The model's hull")) + (stats ? " " + tp("— {count} part, {carry} of {faces} faces walkable.", "— {count} parts, {carry} of {faces} faces walkable.", stats.parts, { carry: stats.carry, faces: stats.faces }) : ".");
    const head = (label, tip) => (
      <span style={{ display: "flex", alignItems: "center", gap: 6, fontSize: 9.5, color: "var(--text-faint)", textTransform: "uppercase", letterSpacing: ".06em" }}>
        {label}{tip && <InfoTip>{tip}</InfoTip>}</span>
    );
    const sect = { display: "flex", flexDirection: "column", gap: 6, padding: "12px 0", borderTop: "1px solid var(--border-soft)" };
    return (
      <div style={{ display: "grid", gridTemplateColumns: "minmax(0, 1fr) 240px", gap: 16, padding: 16, minHeight: 0 }}>
        <div style={{ position: "relative", border: "1px solid var(--border)", borderRadius: 5, background: "#0e1014",
                      overflow: "hidden", minHeight: 0 }}>
          {prev
            ? <div ref={inspectPreviewRef} style={{ position: "absolute", inset: 0 }} />
            : <span style={{ position: "absolute", inset: 0, display: "grid", placeItems: "center", color: "var(--text-faint)", fontSize: 11 }}>{t("no preview")}</span>}
          <div className="buoy-tip" style={{ left: 10, top: 8 }}>
            {d && d.kind === "compound" ? (part && part.type === "deck" && collMode === "size"
                ? t("● points: drag up/down (Shift: free) · Shift-click the deck to add · Delete removes · middle-drag pans")
                : collMode === "rotate" ? t("click a part · rings turn (Shift snaps) · ◆ move · R: size · middle-drag pans")
                : t("click a part · ▢ ● size · ◆ move · R: rotate · middle-drag pans"))
              : d && d.kind === "box" ? t("drag to rotate · scroll to zoom")
              : d && d.kind === "trunk" ? t("drag ● to set the radius · drag empty space to rotate")
              : t("drag to rotate · scroll to zoom")}
          </div>
          <div className="buoy-tip" style={{ left: 10, bottom: 8 }}>
            <span style={{ color: "#5fbf7a" }}>■</span> {t("carries")} · <span style={{ color: "#d9625b" }}>■</span> {t("blocks")}
          </div>
          {prev && d && (
            <div style={{ position: "absolute", right: 8, top: 8, display: "flex", gap: 4 }}>
              {d.kind === "compound" && (
                <div className="seg" style={{ height: 22 }}>
                  {[["size", t("Size"), t("Corner and face handles size the part (R)")], ["rotate", t("Rotate"), t("Rings turn the part (R)")]].map(([v, l, tip]) => (
                    <div key={v} className={`opt ${collMode === v ? "active" : ""}`} title={tip} onClick={() => setCollMode(v)} style={{ padding: "0 8px" }}>{l}</div>
                  ))}
                </div>
              )}
              <button className={`btn sm ${collXray ? "active" : ""}`} onClick={() => setCollXray(v => !v)}
                      title={t("X-ray: see every shape through the model. Off, the model hides what is behind or inside it (hidden edges stay faint).")}>{t("X-ray")}</button>
              <button className="btn sm" onClick={() => prev.collisionSideView && prev.collisionSideView()}
                      title={t("Look square-on at the span from the side, to check a deck's height along a bridge. Double-click the view to re-centre.")}>{t("Side view")}</button>
            </div>
          )}
        </div>

        <div style={{ display: "flex", flexDirection: "column", minHeight: 0, minWidth: 0, overflowY: "auto", overflowX: "hidden" }}>
          <div style={{ display: "flex", flexDirection: "column", gap: 6, paddingBottom: 12 }}>
            {head(t("Collides"), <>{t("Folder follows the folder's rule (Auto there lets grass and small things through). Solid collides with the shape below. Phantom you walk straight through.")}</>)}
            {/* Per asset it is only Solid or Phantom: the shape is chosen right here, so the folder's
                "Auto" judgement (no trunk → nothing) is the folder's alone. An asset saved with an
                own 'auto' keeps showing it until changed. */}
            <div className="seg">
              {[["folder", t("Folder · {rule}", { rule: t(COLLIDES_LABEL[folderRule]) }), t("Follow this asset's folder"), 1.7]]
                .concat(own === "auto" ? [["auto", t("Auto"), t("Rocks collide as their own shape, trees by their trunk, grass not at all"), 1]] : [])
                .concat([["solid", t("Solid"), t("Collides with the shape below, even grass and small things"), 1],
                         ["phantom", t("Phantom"), t("Walk straight through it"), 1.2]]).map(([v, l, tip, fl]) => (
                <div key={v} className={`opt ${own === v ? "active" : ""}`} title={tip} onClick={() => pickRule(v)}
                     style={{ flex: fl, whiteSpace: "nowrap", padding: "0 4px" }}>{l}</div>
              ))}
            </div>
          </div>

          <div style={{ ...sect, opacity: rule === "phantom" ? 0.45 : 1, pointerEvents: rule === "phantom" ? "none" : undefined }}>
            {head(t("Shape"), <>{t("Steep faces stop you; gentle ones you can walk up. Auto is the outline of the model you see (a trunk for trees). A collision mesh collides as one solid, gap-free piece per part, so give a hollow or arched rock several parts.")}</>)}
            <div className="seg">
              {[["auto", t("Auto"), t("The outline of the model you see; a trunk for trees")], ["parts", t("Primitive"), t("Boxes, planes, cylinders… you place here")],
                ["trunk", t("Trunk"), t("A post, as tall as the model")],
                ["mesh", t("Mesh"), hasMesh ? t("Your collision mesh, one solid per part") : t("Upload a collision mesh first")]].map(([v, l, tip]) => (
                <div key={v} className={`opt ${shape === v ? "active" : ""}`} title={tip} onClick={() => pickShape(v)}
                     style={v === "mesh" && !hasMesh ? { opacity: 0.5 } : undefined}>{l}</div>
              ))}
            </div>
            <div style={{ fontSize: 11, color: "var(--text-dim)", lineHeight: 1.5 }}>{line}</div>
            <input type="file" ref={colliderFileRef} accept=".glb,.gltf,.fbx" style={{ display: "none" }} onChange={onColliderFile} />
            {shape === "mesh" && draftCfg.colliderMesh && (
              <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
                <div style={{ fontSize: 11, color: "var(--text-dim)", lineHeight: 1.5, overflowWrap: "anywhere" }}>
                  <span style={{ color: "#6fd0ff" }}>◈</span> {draftCfg.colliderMesh}
                  {draftCfg.colliderTris ? ` · ${(draftCfg.colliderTris / 1000).toFixed(1)}k tris` : ""}</div>
                <div style={{ display: "flex", gap: 6 }}>
                  <button className="btn sm" onClick={() => colliderFileRef.current && colliderFileRef.current.click()}>{t("Replace…")}</button>
                  <button className="btn sm" title={t("Drop the collision mesh and go back to Auto")}
                          onClick={() => setDraftCfg(p => ({ ...p, collider: "box",
                            colliderMesh: undefined, colliderTris: undefined, colliderFile: undefined }))}>{t("Clear")}</button>
                </div>
              </div>
            )}
            {/* GENERATE: fill the primitive list from the model. Pieces = V-HACD (Rapier's). */}
            <div style={{ display: "flex", gap: 6, alignItems: "center" }}
                 title={t("Builds primitives from the model. Box: one box round it. Hull: one shape hugging it. Pieces: several shapes that follow its hollows (V-HACD). Deck curve: a bridge's walking surface, added to the list. Branches: a tree's own bark, trunk and limbs, simplified into one mesh.")}>
              <select className="dd" value={genMethod} onChange={(e) => setGenMethod(e.target.value)} style={{ flex: 1, minWidth: 0 }}>
                <option value="box">{t("Box")}</option>
                <option value="hull">{t("Hull")}</option>
                <option value="pieces">{t("Pieces")}</option>
                <option value="deck">{t("Deck curve")}</option>
                <option value="branches">{t("Branches")}</option>
              </select>
              <button className="btn sm" onClick={generate} disabled={genBusy}>{genBusy ? t("Generating…") : t("Generate")}</button>
            </div>
            {genMethod === "pieces" &&
              <Slider label="Pieces" value={genDetail} min={2} max={32} step={1} onChange={(v) => setGenDetail(+v)} />}
            {genMethod === "deck" && <>
              <Slider label="Stations" value={genDetail} min={2} max={32} step={1} onChange={(v) => setGenDetail(+v)} />
              <Slider label="Thickness" value={genThick} min={0.05} max={2} step={0.05} unit=" m" onChange={(v) => setGenThick(+v)} />
              <Seg label="" options={["Auto", "X", "Z"]} value={({ x: "X", z: "Z" })[genAxis] || "Auto"}
                   onChange={(x) => setGenAxis(x === "Auto" ? "auto" : x.toLowerCase())} />
              <Slider label="Span start" value={genSpan[0]} min={0} max={100} step={1} unit=" %" onChange={(v) => setGenSpan(([, b]) => [Math.min(+v, b - 2), b])} />
              <Slider label="Span end" value={genSpan[1]} min={0} max={100} step={1} unit=" %" onChange={(v) => setGenSpan(([a]) => [a, Math.max(+v, a + 2)])} />
            </>}
            {genMethod === "branches" && <>
              <Slider label="Branch depth" value={genDepth} min={0} max={4} step={1} onChange={(v) => setGenDepth(+v)} />
              <Slider label="Min thickness" value={genMinR} min={0} max={0.5} step={0.005} unit=" m" onChange={(v) => setGenMinR(+v)} />
              <Slider label="Triangles" value={genTris} min={500} max={10000} step={100} onChange={(v) => setGenTris(+v)} />
            </>}
            {genInfo && <div style={{ fontSize: 11, color: "var(--text-faint)" }}>{t("Generated {what}.", { what: genInfo })}</div>}
            {shape === "parts" && (
              <div style={{ display: "flex", flexDirection: "column", gap: 4 }}>
                {parts.map((pt, i) => (
                  <div key={i} onClick={() => setCollSel(i)}
                       style={{ display: "flex", alignItems: "center", gap: 6, padding: "2px 4px", borderRadius: 3, cursor: "pointer",
                                background: i === sp ? "var(--accent-soft)" : "transparent" }}>
                    <span style={{ fontSize: 10.5, color: "var(--text-faint)", width: 16, textAlign: "right" }}>{i + 1}</span>
                    <select className="dd" value={pt.type} style={{ flex: 1, minWidth: 0 }}
                            onClick={(e) => e.stopPropagation()}
                            onChange={(e) => { const v = e.target.value; setCollSel(i); if (i === sp) changeType(v);
                              else setParts(l => { l[i] = v === "deck" ? deckOf(l[i]) : { ...l[i], type: v, points: undefined, tris: undefined, segments: undefined }; return l; }); }}>
                      {[["box", "Box"], ["plane", "Plane"], ["cylinder", "Cylinder"], ["capsule", "Capsule"], ["sphere", "Sphere"], ["deck", "Deck curve"]]
                        .concat(pt.type === "hull" ? [["hull", "Hull"]] : pt.type === "mesh" ? [["mesh", "Mesh"]] : [])
                        .map(([v, l]) => <option key={v} value={v}>{t(l)}</option>)}
                    </select>
                    <button className="btn sm" title={t("Remove this primitive")}
                            onClick={(e) => { e.stopPropagation(); setParts(l => { l.splice(i, 1); return l; }); if (sp >= i && sp > 0) setCollSel(sp - 1); }}>×</button>
                  </div>
                ))}
                <button className="btn sm" style={{ alignSelf: "flex-start" }}
                        onClick={() => { setParts(l => l.concat([newPart("box")])); setCollSel(parts.length); }}>{t("+ Add primitive")}</button>
                {part && part.type === "deck" && (
                  <div style={{ marginTop: 4 }}>
                    <Slider label="Length" value={r3(deckLen(part))} min={0.1} max={dimMax} step={0.01} unit=" m"
                            onChange={(v) => setParts(l => { if (l[sp]) l[sp] = deckStretch(l[sp], v); return l; })} />
                    <Slider label="Width" value={part.size[0]} min={0.05} max={dimMax} step={0.01} unit=" m" onChange={setSize([0, 2])} />
                    <Slider label="Thickness" value={part.size[1]} min={0.05} max={2} step={0.01} unit=" m" onChange={setSize([1])} />
                    <Slider label="Segments" value={part.segments || 24} min={2} max={96} step={1} onChange={(v) => editPart({ segments: Math.round(+v) })} />
                  </div>
                )}
                {part && part.type !== "hull" && part.type !== "deck" && part.type !== "mesh" && (
                  <div style={{ marginTop: 4 }}>
                    {part.type === "box" && <>
                      <Slider label="Width" value={part.size[0]} min={0.05} max={dimMax} step={0.01} unit=" m" onChange={setSize([0])} />
                      <Slider label="Height" value={part.size[1]} min={0.05} max={dimMax} step={0.01} unit=" m" onChange={setSize([1])} />
                      <Slider label="Depth" value={part.size[2]} min={0.05} max={dimMax} step={0.01} unit=" m" onChange={setSize([2])} />
                    </>}
                    {part.type === "plane" && <>
                      <Slider label="Width" value={part.size[0]} min={0.05} max={dimMax} step={0.01} unit=" m" onChange={setSize([0])} />
                      <Slider label="Depth" value={part.size[2]} min={0.05} max={dimMax} step={0.01} unit=" m" onChange={setSize([2])} />
                    </>}
                    {(part.type === "cylinder" || part.type === "capsule") && <>
                      <Slider label="Diameter" value={part.size[0]} min={0.05} max={dimMax} step={0.01} unit=" m" onChange={setSize([0, 2])} />
                      <Slider label="Height" value={part.size[1]} min={0.05} max={dimMax} step={0.01} unit=" m" onChange={setSize([1])} />
                    </>}
                    {part.type === "sphere" &&
                      <Slider label="Diameter" value={part.size[0]} min={0.05} max={dimMax} step={0.01} unit=" m" onChange={setSize([0, 1, 2])} />}
                  </div>
                )}
                {part && (
                  <div>
                    {["X", "Y", "Z"].map((ax, i) => (
                      <Slider key={"o" + ax} label={`Offset ${ax}`} value={(part.offset || [0, 0, 0])[i]} min={-dimMax} max={dimMax} step={0.01} unit=" m" onChange={setOff(i)} />
                    ))}
                    {["X", "Y", "Z"].map((ax, i) => (
                      <Slider key={ax} label={`Turn ${ax}`} value={(part.rot || [0, 0, 0])[i]} min={-180} max={180} step={1} unit="°" onChange={setRot(i)} />
                    ))}
                  </div>
                )}
              </div>
            )}
            {d && d.kind === "trunk" && (
              <div style={{ display: "flex", alignItems: "flex-end", gap: 6 }}>
                <div style={{ flex: 1, minWidth: 0 }}>
                  <Slider label="Radius" value={radius} min={0.05} max={Math.max(2, Math.ceil(radius * 2))} step={0.01} unit=" m"
                          onChange={(v) => setCfg("colliderRadiusM", Math.max(0.05, +v))} />
                </div>
                {draftCfg.colliderRadiusM != null &&
                  <button className="btn sm" title={t("Measure it from the model again")} onClick={() => setCfg("colliderRadiusM", undefined)}>{t("Measure")}</button>}
              </div>
            )}
          </div>

          <div style={{ ...sect, opacity: rule === "phantom" ? 0.45 : 1, pointerEvents: rule === "phantom" ? "none" : undefined }}>
            {head(t("Walking"), <>{t("Walk on it decides whether anything here carries you. Off, every face blocks (all red) for you and for the navmesh. On, faces flatter than the slope carry you; steeper ones stop you. 50° matches the ground.")}</>)}
            <div className="seg">
              {[[true, t("Walk on it"), t("Gentle faces carry you")], [false, t("Obstacle"), t("Every face blocks: you can never stand on it")]].map(([v, l, tip]) => (
                <div key={String(v)} className={`opt ${walkOn === v ? "active" : ""}`} title={tip}
                     onClick={() => setCfg("walkOn", v ? undefined : false)}>{l}</div>
              ))}
            </div>
            {walkOn && <>
              <Slider label="Walk slope" value={slope} min={10} max={89} step={1} unit="°"
                      onChange={(v) => setCfg("walkSlopeDeg", +v === 50 ? undefined : +v)} />
              {head(t("Navmesh"), <>{t("What the navmesh bake lets an avatar stand on. None = a wall/prop (blocks, never carries). Box top = the flat top of the bounding box (platforms, flat roofs). Collision mesh = the uploaded hull's upward faces (pitched roofs, stairs) — needs a collision mesh.")}</>)}
              <select className="dd" value={draftCfg.walkable || "none"} onChange={(e) => setCfg("walkable", e.target.value)}>
                <option value="none">{t("No — just an obstacle")}</option>
                <option value="top">{t("Box top — stand on the flat top")}</option>
                <option value="collider">{t("Collision mesh — walk its surfaces")}</option>
              </select>
            </>}
          </div>

        </div>
      </div>
    );
  };

  const inspect = () => {
    const a = sel || {};
    // ONE tab row across the top for every tab. It used to sit at the head of the right-hand
    // column, which worked while both tabs shared the left column; the Buoyancy tab has a layout
    // of its own (big preview + controls), and a tab row that jumped sides between tabs would be
    // the first thing anyone noticed.
    const tabs = kind === "object" && (
      <div style={{ display: "flex", gap: 4, padding: "10px 16px 8px", borderBottom: "1px solid var(--border)" }}>
        {[["setup", t("Import options")], ["materials", t("Materials")], ["collision", t("Collision")]].concat(draftCfg.buoyant && BUm ? [["buoyancy", t("Buoyancy")]] : [])
          .map(([id, label]) => (
          <button key={id} onClick={() => setCfgTab(id)}
                  style={{ ...selStyle, cursor: "pointer", fontSize: 11, padding: "4px 12px",
                           background: cfgTab === id ? "var(--accent,#6f8aa6)" : "var(--bg-panel-2)" }}>
            {label}{id === "materials" && a.materials ? ` · ${a.materials}` : ""}
          </button>
        ))}
      </div>
    );
    if (bigTab) return (
      <div className="mbody" style={{ gridTemplateColumns: "minmax(0, 1fr)", gridTemplateRows: "auto minmax(0, 1fr)" }}>
        {tabs}
        {buoyTab ? buoyancyBody() : collisionBody()}
      </div>
    );
    return (
      <div className="mbody" style={{ gridTemplateColumns: "minmax(0, 1fr)", gridTemplateRows: kind === "object" ? "auto minmax(0, 1fr)" : "minmax(0, 1fr)" }}>
        {tabs}
        <div style={{ padding: 16, display: "grid", gridTemplateColumns: "240px minmax(0, 1fr)", gap: 16, overflowY: "auto", overflowX: "hidden" }}>
          {/* Preview + mesh stats */}
          <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
            <div style={{ aspectRatio: "1 / 1", borderRadius: 6, border: "1px solid var(--border)", background: "#0e1014",
                          position: "relative", display: "flex", alignItems: "center", justifyContent: "center", overflow: "hidden" }}>
              {prev
                ? <div ref={inspectPreviewRef} style={{ position: "absolute", inset: 0 }} />
                : (a.thumbnail ? <img src={a.thumbnail} alt={a.name} style={{ width: "100%", height: "100%", objectFit: "contain" }} />
                               : <span style={{ color: "var(--text-faint)", fontSize: 11 }}>{t("no preview")}</span>)}
              {prev && <span style={{ position: "absolute", left: 6, bottom: 6, fontSize: 8.5, color: "var(--text-faint)",
                        pointerEvents: "none", letterSpacing: ".04em" }}>{t("drag · scroll · up-axis live")}</span>}
            </div>
            {/* Real-world scale — pick a reference and size the object so oversized imports come
                in sane. Writes config.scale, applied as a base multiplier by ObjectInstancer. */}
            {kind === "object" && (() => {
              const native = (a.size && a.size.y) ? a.size.y : 1;
              const scale = draftCfg.scale != null ? +draftCfg.scale : 1;
              const realH = native * scale;
              const sx = (a.size ? a.size.x : 0) * scale, sz = (a.size ? a.size.z : 0) * scale;
              const setScale = (s) => setDraftCfg(p => ({ ...p, scale: Math.max(0.0001, s) }));
              const setHeight = (h) => setDraftCfg(p => ({ ...p, scale: Math.max(0.0001, h / native), refSize: h }));
              const setRef = (t) => { const h = REF_SIZES[t]; setDraftCfg(p => ({ ...p, refType: t, refSize: h, scale: Math.max(0.0001, h / native) })); };
              return (
                <div style={{ display: "flex", flexDirection: "column", gap: 7, padding: 8, border: "1px solid var(--border)", borderRadius: 6 }}>
                  <div style={{ display: "flex", justifyContent: "space-between", fontSize: 9.5, color: "var(--text-faint)", textTransform: "uppercase", letterSpacing: ".06em" }}>
                    <span>{t("Real-world scale")}</span>
                    <span style={{ color: "var(--text-dim)" }}>{sx.toFixed(1)}×{realH.toFixed(1)}×{sz.toFixed(1)} m</span>
                  </div>
                  <div style={{ display: "flex", gap: 4 }}>
                    {["box", "human", "tree", "house"].map(rt => (
                      <button key={rt} onClick={() => setRef(rt)} title={t("≈ {height} m tall", { height: REF_SIZES[rt] })}
                              style={{ ...selStyle, cursor: "pointer", flex: 1, fontSize: 10, padding: "4px 2px", textTransform: "capitalize",
                                       background: draftCfg.refType === rt ? "var(--accent,#6f8aa6)" : "var(--bg-panel-2)" }}>{t(rt)}</button>
                    ))}
                  </div>
                  <label style={{ fontSize: 10, color: "var(--text-dim)", display: "flex", flexDirection: "column", gap: 3 }}>
                    <span>{t("Target height · {height} m", { height: realH.toFixed(realH < 10 ? 2 : 1) })}</span>
                    <input type="range" min={0.2} max={50} step={0.1} value={Math.min(50, Math.max(0.2, realH))} onChange={(e) => setHeight(+e.target.value)} />
                  </label>
                  <label style={{ fontSize: 10, color: "var(--text-dim)", display: "flex", flexDirection: "column", gap: 3 }}>
                    <span>{t("Scale · {pct}%", { pct: (scale * 100).toFixed(scale < 0.1 ? 1 : 0) })}</span>
                    <input type="range" min={1} max={1000} step={1} value={Math.min(1000, Math.max(1, scale * 100))} onChange={(e) => setScale(+e.target.value / 100)} />
                  </label>
                </div>
              );
            })()}

            {/* Textures the mesh asked for and we could not find. An FBX names its maps by the
                authoring machine's own absolute path, so unless they were picked alongside the
                mesh there is nothing to load — and the failure is otherwise completely silent:
                the material keeps a valid map whose image never arrives, which samples BLACK.
                Say so here rather than leaving a black mesh and no explanation. */}
            {a.missingTextures && a.missingTextures.length > 0 && (
              <div style={{ border: "1px solid var(--border)", borderRadius: 6, padding: "8px 10px",
                            fontSize: 11, color: "var(--text-dim)", lineHeight: 1.5 }}>
                {rich("<b>{what}</b> — {list}. Assign them in <b>Materials</b>, or re-import the mesh with these files selected alongside it. (FBX has no roughness slot at all, so a roughness map can only ever be assigned by hand.)", { what: tp("{count} texture not found", "{count} textures not found", a.missingTextures.length), list: a.missingTextures.join(", ") })}
              </div>
            )}

            <div style={{ display: "grid", gridTemplateColumns: "repeat(2, minmax(0, 1fr))", gap: 6 }}>
              {aStat(t("Triangles"), a.tris != null ? a.tris.toLocaleString(intlLocale()) : "—")}
              {aStat(t("Vertices"), a.verts != null ? a.verts.toLocaleString(intlLocale()) : "—")}
              {aStat(t("Materials"), a.materials != null ? String(a.materials) : "—")}
              {aStat(t("Format"), a.format || "glTF")}
              {aStat(t("Bounds"), a.size ? `${a.size.x.toFixed(1)}×${a.size.y.toFixed(1)}×${a.size.z.toFixed(1)} m` : "—")}
              {aStat(t("Source"), a.kind || "—")}
            </div>
          </div>

          {/* Import options + LOD table, or the per-material map assignment. The LEFT column
              (preview, scale, stats) deliberately stays put across both, so a retexture can be
              watched live in the same pane it is made from. */}
          <div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
            {kind === "object" && cfgTab === "materials" && (() => {
              const levels = (lib.levelCount && sel) ? lib.levelCount(sel.id) : 1;
              const lvl = Math.min(matLevel, Math.max(0, levels - 1));
              const slots = (lib.materialSlots && sel) ? lib.materialSlots(sel.id, lvl) : [];
              const lvlName = (i) => i === 0 ? "LOD0" : (((draftCfg.customLods || [])[i - 1] || {}).name || `LOD${i}`);
              return (
                <div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
                  <input type="file" ref={matFileRef} accept={OBJ_TEX_ACCEPT} style={{ display: "none" }} onChange={onMatFile} />

                  {/* PER-LEVEL TABS. Each attached LOD is its own mesh with its own materials, and
                      an impostor in particular has a completely different atlas. A level with
                      nothing set of its own INHERITS the level below — LOD0 and LOD1 are normally
                      the same plant on the same UVs, so assigning that set twice would be
                      busywork — and the first edit here forks it. */}
                  {levels > 1 && (
                    <div style={{ display: "flex", gap: 4, flexWrap: "wrap" }}>
                      {Array.from({ length: levels }, (_, i) => (
                        <button key={i} onClick={() => setMatLevel(i)}
                                title={i === 0 ? t("The imported base mesh") : t("Attached level {index} — {name}", { index: i, name: lvlName(i) })}
                                style={{ ...selStyle, cursor: "pointer", fontSize: 10, padding: "3px 10px",
                                         background: lvl === i ? "var(--accent,#6f8aa6)" : "var(--bg-panel-2)" }}>
                          {i === 0 ? t("LOD0") : `LOD${i}`}
                        </button>
                      ))}
                    </div>
                  )}

                  {!slots.length ? (
                    <div style={{ fontSize: 11, color: "var(--text-faint)", lineHeight: 1.6 }}>{t("This level has no material slots to assign to — its mesh either failed to import or carries no materials at all.")}</div>
                  ) : (<>
                  <div style={{ fontSize: 11, color: "var(--text-faint)", lineHeight: 1.5 }}>{t("One row per material the mesh ships — faces are already grouped into these by whoever authored it. Maps assigned here are saved with the project and applied on top of the mesh, and they survive the conversion to GLB, so an FBX ends up with maps the format it came from could not carry.")}</div>
                  {slots.map((s, si) => {
                    const mc = s.cfg || {};
                    const m = s.material;
                    // The surface map this slot HAS, whether or not every channel is switched on:
                    // what is on the material now, else what the file shipped, else what was
                    // assigned here. Reading only the live maps hid the chips (and so any way back)
                    // the moment all three channels were switched off.
                    const shippedOrm = (m.userData && m.userData._alandOrmShipped) || {};
                    const ormTex = m.aoMap || m.roughnessMap || m.metalnessMap ||
                                   shippedOrm.ao || shippedOrm.rough || shippedOrm.metal || null;
                    const hasOrm = !!(ormTex || mc.orm);
                    return (
                      <div key={s.key} style={{ border: "1px solid var(--border)", borderRadius: 6, padding: 10,
                                                display: "flex", flexDirection: "column", gap: 7 }}>
                        <div style={{ display: "flex", alignItems: "baseline", gap: 8, flexWrap: "wrap" }}>
                          <span style={{ fontSize: 12, color: "var(--text)" }}>{s.name || `Material ${si + 1}`}</span>
                          <span style={{ fontSize: 10, color: "var(--text-faint)" }}>
                            {s.tris ? `${s.tris.toLocaleString(intlLocale())} tris` : "—"}
                            {s.meshes.length ? ` · ${s.meshes.slice(0, 3).join(", ")}${s.meshes.length > 3 ? "…" : ""}` : ""}
                          </span>
                          {s.inherited && (
                            <span title={t("Using the maps set on {level}. Change anything here and this level gets its own copy.", { level: lvlName(lvl - 1) })}
                                  style={{ fontSize: 9, padding: "1px 6px", borderRadius: 3, color: "var(--text-faint)",
                                           border: "1px solid var(--border)" }}>{t("inherited")}</span>
                          )}
                        </div>

                        {OBJ_MAT_SLOTS.map(ch => {
                          // What is ACTUALLY on the material, so a map the file shipped reads the
                          // same as one assigned here.
                          const live = ch.key === "albedo" ? m.map
                                     : ch.key === "normal" ? m.normalMap
                                     : ch.key === "orm" ? (ormTex || (mc.orm ? true : null))
                                     : m.emissiveMap;
                          const thumb = live ? objTexThumb(live) : null;
                          const assigned = typeof mc[ch.key] === "string";
                          return (
                            <div key={ch.key}
                                 style={{ display: "flex", alignItems: "center", gap: 10, padding: 6, borderRadius: 5,
                                          border: "1px solid var(--border)", background: live ? "var(--bg-panel-2)" : "transparent",
                                          cursor: matBusy ? "wait" : "pointer" }}
                                 onClick={() => !matBusy && pickMatTexture(s.key, ch.key)}>
                              <div style={{ width: 36, height: 36, borderRadius: 4, flex: "0 0 auto", border: "1px solid var(--border)",
                                            background: thumb ? `center/cover no-repeat url(${thumb})` : "#0e1014",
                                            display: "flex", alignItems: "center", justifyContent: "center",
                                            color: "var(--text-faint)", fontSize: 14 }}>
                                {!live && <I.Plus />}
                                {live && !thumb && "✓"}
                              </div>
                              <div style={{ minWidth: 0, flex: 1 }}>
                                <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
                                  <span style={{ fontSize: 12, color: "var(--text)" }}>{ch.label}</span>
                                  {csChip(ch.cs)}
                                </div>
                                <div style={{ fontSize: 10, color: "var(--text-faint)", whiteSpace: "nowrap",
                                              overflow: "hidden", textOverflow: "ellipsis" }}>
                                  {assigned ? t("assigned — click to replace") : live ? t("from the imported file — click to replace") : t(ch.hint)}
                                </div>
                                {ch.flip && live && (
                                  <div style={{ marginTop: 4, display: "flex", gap: 4 }} onClick={(e) => e.stopPropagation()}>
                                    {[["GL +Y", false], ["DX −Y", true]].map(([lbl, val]) => (
                                      <button key={lbl} onClick={() => setMatParam(s.key, "normalFlipY", val)}
                                              title={t("Flip the green channel if the normal map renders inverted (DirectX-authored maps).")}
                                              style={{ fontSize: 9, padding: "2px 7px", borderRadius: 3, cursor: "pointer",
                                                       border: "1px solid var(--border)", color: "var(--text)",
                                                       background: !!mc.normalFlipY === val ? "var(--accent,#6f8aa6)" : "transparent" }}>{lbl}</button>
                                    ))}
                                  </div>
                                )}
                                {/* CHANNEL ROUTING. Auto-set on assign by reading the pixels (a
                                    greyscale map is a lone roughness map, a colourful one is a real
                                    ORM pack) — this is the override, and it is also what decides
                                    which flat sliders appear below. */}
                                {ch.orm && live && (
                                  <div style={{ marginTop: 4, display: "flex", gap: 4 }} onClick={(e) => e.stopPropagation()}>
                                    {ORM_CHANNELS.map(c => (
                                      <button key={c.key} onClick={() => setMatParam(s.key, c.key, mc[c.key] === false)}
                                              title={t("Take {channel} from this map's {src} channel", { channel: t(c.label).toLowerCase(), src: c.src })}
                                              style={{ fontSize: 9, padding: "2px 7px", borderRadius: 3, cursor: "pointer",
                                                       border: "1px solid var(--border)", color: "var(--text)",
                                                       background: mc[c.key] !== false ? "var(--accent,#6f8aa6)" : "transparent" }}>
                                        {c.src} · {t(c.label)}
                                      </button>
                                    ))}
                                  </div>
                                )}
                              </div>
                              {live && (
                                <button className="x" title={t("Remove this map")} style={{ flex: "0 0 auto" }}
                                        onClick={(e) => { e.stopPropagation(); lib.clearMaterialTexture(sel.id, lvl, s.key, ch.key); }}>
                                  <I.Close />
                                </button>
                              )}
                            </div>
                          );
                        })}

                        {/* FLAT VALUES for whatever the surface map does not supply. A channel
                            that IS coming from the map has no slider, because in three the factor
                            MULTIPLIES the map — leaving a control there would only let you darken
                            a map you just assigned and wonder why. */}
                        {(() => {
                          const rows = ORM_CHANNELS.filter(c => c.value && (!hasOrm || mc[c.key] === false));
                          if (!rows.length) return null;
                          return (
                            <div style={{ display: "flex", alignItems: "center", gap: 12, flexWrap: "wrap" }}>
                              {rows.map(c => {
                                const v = c.key === "ormRough" ? s.roughness : s.metalness;
                                return (
                                  <label key={c.key} style={{ flex: 1, minWidth: 130, fontSize: 10, color: "var(--text-dim)",
                                                              display: "flex", flexDirection: "column", gap: 2 }}>
                                    <span>{t(c.label)} · {v.toFixed(2)}</span>
                                    <input type="range" min={0} max={1} step={0.01} value={v}
                                           onChange={(e) => setMatParam(s.key, c.value, +e.target.value)} />
                                  </label>
                                );
                              })}
                            </div>
                          );
                        })()}

                        {/* A leaf, a blade or a petal is a flat card seen from both faces. The
                            cutout detector already flips a mesh whose albedo alpha it can read,
                            but one whose textures arrived late — or whose mask lives somewhere it
                            cannot see — renders half its cards invisible until told. */}
                        <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                          <span style={{ fontSize: 10, color: "var(--text-dim)" }}>{t("Faces")}</span>
                          {[["auto", t("Auto ({sides})", { sides: s.doubleSided ? t("both") : t("front") })], ["front", t("Front only")], ["double", t("Both")]].map(([v, lbl]) => (
                            <button key={v} onClick={() => setMatParam(s.key, "sides", v)}
                                    title={t("Cards (grass, leaves, petals) must draw both faces or half of them vanish depending on which way you look.")}
                                    style={{ fontSize: 9.5, padding: "3px 9px", borderRadius: 3, cursor: "pointer",
                                             border: "1px solid var(--border)", color: "var(--text)",
                                             background: (mc.sides || "auto") === v ? "var(--accent,#6f8aa6)" : "transparent" }}>{lbl}</button>
                          ))}
                        </div>
                      </div>
                    );
                  })}
                  </>)}
                </div>
              );
            })()}

            {(kind !== "object" || cfgTab === "setup") && <>
            <div style={{ display: "grid", gridTemplateColumns: "repeat(2, minmax(0, 1fr))", gap: 10 }}>
              {(() => {
                // Collision moved to its own tab; Setup keeps one line saying what it collides as.
                const OC = window.ALand && ALand.runtime && ALand.runtime.ObjectColliders;
                const asset = (lib && lib.getAsset) ? lib.getAsset(activeId) : null;
                const sh = OC && asset ? OC.measureAsset(asset, { ...(asset.config || {}), ...draftCfg }) : null;
                const k = draftCfg.scale != null ? +draftCfg.scale : 1;
                const txt = !sh || sh.kind === "none" ? t("Nothing — walked through")
                  : draftCfg.collider === "mesh" ? t("Collision mesh") + (draftCfg.colliderMesh ? ` · ${draftCfg.colliderMesh}` : "")
                  : sh.kind === "trunk" ? t("Trunk, {r} m radius", { r: (sh.r * k).toFixed(2) })
                  : sh.parts ? tp("{count} primitive", "{count} primitives", sh.parts.length)
                  : t("Its own outline");
                return (
                  <div style={{ gridColumn: "1 / -1" }}>
                    {aField(t("Collision"), (
                      <div style={{ display: "flex", alignItems: "center", gap: 10, fontSize: 11, color: "var(--text-dim)" }}>
                        <span style={{ minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{txt}</span>
                        <button className="btn sm" onClick={() => setCfgTab("collision")}>{t("Edit in Collision ›")}</button>
                      </div>
                    ))}
                  </div>
                );
              })()}
              {aField(t("Pivot"), (
                <select className="dd" value={draftCfg.pivot || "center"} onChange={(e) => setCfg("pivot", e.target.value)}>
                  {["center", "bottom", "origin"].map(o => <option key={o} value={o}>{o[0].toUpperCase() + o.slice(1)}</option>)}
                </select>
              ))}
              {aField(t("Up axis"), (
                <div style={{ display: "flex", gap: 4 }}>
                  {["y", "z"].map(o => (
                    <button key={o} onClick={() => setCfg("upAxis", o)}
                            style={{ ...selStyle, cursor: "pointer", flex: 1,
                                     background: (draftCfg.upAxis || "y") === o ? "var(--accent,#6f8aa6)" : "var(--bg-panel-2)" }}>{o.toUpperCase()}</button>
                  ))}
                </div>
              ))}
              {aField(t("Folder"), (
                <select className="dd" value={draftFolder || ""} onChange={(e) => setDraftFolder(e.target.value || null)}>
                  <option value="">{t("Unfiled")}</option>
                  {folders.map(f => <option key={f.id} value={f.id}>{f.name}</option>)}
                </select>
              ))}
              {/* WIND. The toggle is the whole schema for most assets: everything physical — the
                  size of eddy the plant resonates with, its natural frequency, its damping, how
                  far its tip travels — is DERIVED FROM ITS WORLD HEIGHT, which is the field's own
                  finding ("one law, resonance at every scale"). So there is nothing to author per
                  asset except a single multiplier, and its absence means 1.0, so no project needs
                  migrating. The read-out below is what this asset's height actually implies —
                  authors should be able to see the consequence, not just the checkbox. */}
              {aField(t("Foliage · wind"), (
                <button onClick={() => setDraftCfg(p => ({ ...p, wind: !p.wind, current: p.wind ? p.current : false }))}
                        title={t("Bend this asset in the wind field. Grass shimmers, a sapling sways, a mature trunk barely moves — and all of that comes from how tall the asset is, so there is nothing else to set.")}
                        style={{ ...selStyle, cursor: "pointer", textAlign: "left",
                                 background: draftCfg.wind ? "var(--accent,#6f8aa6)" : "var(--bg-panel-2)" }}>
                  {draftCfg.wind ? t("Sways in wind") : t("Static (no wind)")}
                </button>
              ))}
              {draftCfg.wind && aField(t("Branches move separately"), (
                <button onClick={() => setCfg("windSkeleton", !draftCfg.windSkeleton)}
                        title={t("Find this asset's branches from its mesh and let each one turn on its own pivot, so the crown is not carried rigidly by the trunk. Costs one analysis pass when the asset first loads and 32 bytes per vertex of the ASSET (not per instance). Worth it for trees; pointless for grass, which has no branches.")}
                        style={{ ...selStyle, cursor: "pointer", textAlign: "left",
                                 background: draftCfg.windSkeleton ? "var(--accent,#6f8aa6)" : "var(--bg-panel-2)" }}>
                  {draftCfg.windSkeleton ? t("Branches turn on their own pivots") : t("Whole plant bends as one")}
                </button>
              ))}
              {draftCfg.wind && (() => {
                const WF = (typeof ALand !== "undefined") && ALand.core && ALand.core.WindField;
                const flex = draftCfg.windFlex != null ? +draftCfg.windFlex : 1;
                const h = ((a.size && a.size.y) || 1) * (draftCfg.scale != null ? +draftCfg.scale : 1);
                // Quoted at 5 m/s — a fresh breeze, and the reference the tip-travel law is
                // fitted through. A number an author can go outside and check.
                const hz  = WF ? WF.naturalHzForHeight(h) : 0;
                const zt  = WF ? WF.dampingForHeight(h) : 0;
                const tip = WF ? WF.swayFrac(25, h, flex) * h : 0;
                const ring = (WF && hz > 0 && zt > 0) ? 4 / (zt * 2 * Math.PI * hz) : 0;
                return aField(t("Flexibility · {value}×", { value: flex.toFixed(2) }), (
                  <div style={{ display: "flex", flexDirection: "column", gap: 3 }}>
                    <input type="range" min={0} max={200} step={5}
                           value={Math.min(200, Math.max(0, Math.round(flex * 100)))}
                           title={t("How soft this plant is, against what its height would imply. Leave it at 1.00 unless the asset is unusually stiff (a dead trunk, a woody shrub) or unusually floppy (a fern, a hanging vine).")}
                           onChange={(e) => setCfg("windFlex", +e.target.value / 100)} />
                    <span style={{ fontSize: 9.5, color: "var(--text-faint)", lineHeight: 1.45 }}>
                      {t("{height} m tall → rings at {hz} Hz for {ring} s, tip travels {tip} cm in a 5 m/s breeze ({pct}% of its height).", { height: h.toFixed(2), hz: hz.toFixed(2), ring: ring.toFixed(2), tip: (tip * 100).toFixed(0), pct: (tip / Math.max(h, 1e-6) * 100).toFixed(0) })}
                    </span>
                  </div>
                ));
              })()}
              {/* UNDERWATER CURRENT. The wind toggle's twin for kelp, seagrass and anything rooted
                  under water: the plant bends about the same base by the same rotation, but the
                  driver is the world's current (a steady drift plus a travelling swell surge,
                  ObjectMaterial.setCurrent) instead of the baked wind field — so it needs no bake
                  and works with wind off. Exclusive with wind: one plant, one medium. */}
              {aField(t("Underwater · current"), (
                <button onClick={() => setDraftCfg(p => ({ ...p, current: !p.current, wind: p.current ? p.wind : false }))}
                        title={t("Sway this asset in the underwater current: a steady drift plus the slow back-and-forth surge of the swell, the tip trailing the root like a kelp frond. Needs no wind bake and works with wind switched off.")}
                        style={{ ...selStyle, cursor: "pointer", textAlign: "left",
                                 background: draftCfg.current ? "var(--accent,#6f8aa6)" : "var(--bg-panel-2)" }}>
                  {draftCfg.current ? t("Sways in the current") : t("Still (no current)")}
                </button>
              ))}
              {draftCfg.current && (() => {
                const OMc = (typeof ALand !== "undefined") && ALand.runtime && ALand.runtime.ObjectMaterial;
                const cur = OMc && OMc.setCurrent ? OMc.setCurrent() : null;
                const flex = draftCfg.currentFlex != null ? +draftCfg.currentFlex : 1;
                // Same law as currentBendW: the peak flow (drift + surge) laid against buoyancy.
                const m = cur ? cur.driftMs + cur.surgeMs : 0;
                const x = m * flex * 1.6;
                const deg = Math.round(1.22 * x / Math.sqrt(1 + x * x) * 180 / Math.PI);
                return aField(t("Current flexibility · {value}×", { value: flex.toFixed(2) }), (
                  <div style={{ display: "flex", flexDirection: "column", gap: 3 }}>
                    <input type="range" min={0} max={200} step={5}
                           value={Math.min(200, Math.max(0, Math.round(flex * 100)))}
                           title={t("How readily this plant lies over in the current. 1.00 suits kelp and seagrass; lower it for stiff sea fans and corals, raise it for loose weed.")}
                           onChange={(e) => setCfg("currentFlex", +e.target.value / 100)} />
                    {cur && (
                      <span style={{ fontSize: 9.5, color: "var(--text-faint)", lineHeight: 1.45 }}>
                        {t("Leans up to {deg}° at the tip in shallow water, surging every {period} s. Deeper plants feel less of the swell; a river's flow streams them downstream.", { deg, period: cur.surgePeriodS.toFixed(1) })}
                      </span>
                    )}
                  </div>
                ));
              })()}
              {/* WHAT IT SOUNDS LIKE IN WIND. The one thing about a plant that genuinely cannot
                  be derived: nothing in a world knows a pine from an oak. Height decides
                  everything about how a plant MOVES, but not what it says while moving —
                  needles shed vortices and whisper on a rising note, broad leaves slap each
                  other and rustle, and those are different processes, not two settings of one.
                  Default is the middle row on purpose, so an unauthored world sounds plausible
                  rather than confidently like the wrong tree. */}
              {draftCfg.wind && (() => {
                const AC = (typeof ALand !== "undefined") && ALand.core && ALand.core.acoustics;
                const cur = draftCfg.windVoice || "";
                // Quoted at 8 m/s — a stiff breeze, where the tone is well clear of the floor
                // and an author can actually hear which row they picked.
                const row = AC && AC.TABLE[cur === "" || cur === "none" ? "foliage" : cur];
                const peak = (row && row.wind && row.wind.rustle <= 0.75)
                  ? Math.round(200 * 8 / row.wind.dMm) : null;
                return aField(t("Wind sounds like"), (
                  <div style={{ display: "flex", flexDirection: "column", gap: 3 }}>
                    <select className="dd" value={cur}
                            onChange={(e) => setCfg("windVoice", e.target.value || undefined)}
                            title={t("Which surface this plant sounds like when wind blows through it. Derived if left alone: anything that sways and dapples light gets the middle canopy row.")}>
                      <option value="">{t("Auto — the middle canopy row")}</option>
                      <option value="needleleaf">{t("Needleleaf — a pine's rising whisper")}</option>
                      <option value="broadleaf">{t("Broadleaf — leaves slapping, a rustle")}</option>
                      <option value="palm">{t("Palm — fronds clattering, dry and slow")}</option>
                      <option value="grass">{t("Grass — a hiss that shimmers")}</option>
                      <option value="foliage">{t("Foliage — between needle and leaf")}</option>
                      <option value="wood">{t("Wood — a bare trunk or mast, nearly silent")}</option>
                      <option value="none">{t("Silent — makes no wind sound at all")}</option>
                    </select>
                    <span style={{ fontSize: 9.5, color: "var(--text-faint)", lineHeight: 1.45 }}>
                      {cur === "none" ? t("No wind voice: this asset is heard only through what is around it.")
                        : (row && row.wind
                            ? [
                                peak
                                  ? t("sings near {freq} in an 8 m/s wind, rising with the speed", { freq: peak >= 1000 ? (peak / 1000).toFixed(1) + " kHz" : peak + " Hz" })
                                  : t("no tone"),
                                // ⚠ THE RATE IS QUOTED BECAUSE FOR ANYTHING ABOVE ~0.7 RUSTLE IT IS
                                // THE WHOLE DISTINCTION. A palm and an oak sit 0.02 octaves apart in
                                // spectrum — the pitch line alone would tell an author they are the
                                // same thing, and they are not: one rushes and one clatters.
                                t("{pct}% contact at {hz} Hz", { pct: Math.round(row.wind.rustle * 100), hz: row.wind.contactHz }) +
                                  " " + (row.wind.contactHz >= 24 ? t("(a rush)") : row.wind.contactHz >= 15 ? t("(a rustle)") : t("(a clatter)")),
                                row.wind.creak > 0 ? t("creaks when it is worked") : t("does not creak")
                              ].join(" · ")
                            : "")}
                    </span>
                  </div>
                ));
              })()}
              {/* How the LIGHT BAKE traces this asset. The bake only ever sees the bounding
                  box, and a tree's box is mostly air — call it Solid and a scattered wood
                  bakes the ground beneath it as if it were under a bunker. Foliage makes the
                  box a medium that dims light instead of stopping it. */}
              {aField(t("Blocks light"), (
                <select className="dd"
                        value={draftCfg.occlusion || (draftCfg.wind ? "foliage" : "solid")}
                        onChange={(e) => setCfg("occlusion", e.target.value)}
                        title={t("What the light bake traces. Solid = an opaque box (buildings, rocks). Foliage = dappled shade, light filters through (trees, bushes). None = ignored (grass, small props).")}>
                  <option value="solid">{t("Solid — an opaque box")}</option>
                  <option value="foliage">{t("Foliage — dapples the light")}</option>
                  <option value="none">{t("None — invisible to light")}</option>
                </select>
              ))}
              {/* HOW IT SOUNDS. The acoustic probe bake voxelizes this asset's box and reads
                  the surface off these fields; until now nothing wrote them, so every object
                  in every project baked as the neutral 'default' row — a stone wall and a
                  hedge sounded the same. Transparent is the honest answer for small foliage:
                  a fern is geometry you walk through, and it should block sound no more than
                  it blocks a breeze. */}
              {aField(t("Echoes like"), (
                <select className="dd"
                        value={draftCfg.acousticMode === "none" ? "none" : (draftCfg.surfaceType || "")}
                        onChange={(e) => {
                          const v = e.target.value;
                          if (v === "none") { setCfg("acousticMode", "none"); }
                          else { setCfg("acousticMode", "surface"); setCfg("surfaceType", v || null); }
                        }}
                        title={t("What the acoustic bake treats this asset as. A surface type gives it that material's absorption, scattering and transmission (Wood leaks bass through a thin wall; Foliage barely blocks anything). Transparent removes it from the bake entirely — nothing to reflect off, nothing to hide behind.")}>
                  <option value="">{t("Default — neutral surface")}</option>
                  {(((typeof ALand !== "undefined") && ALand.core && ALand.core.acoustics && ALand.core.acoustics.SURFACE_TYPES) ||
                    ["rock", "stone", "sand", "soil", "grass", "moss", "snow", "wood", "foliage", "water"])
                    .filter(t => t !== "default")
                    .map(t => <option key={t} value={t}>{t[0].toUpperCase() + t.slice(1)}</option>)}
                  <option value="none">{t("Transparent — not an acoustic obstacle")}</option>
                </select>
              ))}
            </div>

            {/* GROUND CONTACT — how the object meets the terrain it stands on. Off, an object is
                rigid: one height sample under its origin, so on a slope it floats on the downhill
                side and buries on the uphill one. On, the vertex shader bends the bottom of the
                mesh onto the actual ground and fades that back to nothing over the blend height,
                so a tuft welds to the slope while its tips keep their modelled shape. */}
            {kind === "object" && (() => {
              const on = !!draftCfg.conform;
              const blend = draftCfg.conformBlendM != null ? +draftCfg.conformBlendM : 0.3;
              const sink = draftCfg.sinkM != null ? +draftCfg.sinkM : 0;
              return (
                <div style={{ display: "flex", flexDirection: "column", gap: 7, padding: 8, border: "1px solid var(--border)", borderRadius: 6 }}>
                  <div style={{ fontSize: 9.5, color: "var(--text-faint)", textTransform: "uppercase", letterSpacing: ".06em" }}>{t("Ground contact")}</div>
                  <button onClick={() => setCfg("conform", !on)}
                          title={t("Bend the bottom of the mesh onto the terrain under it, instead of dropping the whole object rigidly from one height sample. For grass, ground cover, roots, rubble — anything whose base should disappear into the ground.")}
                          style={{ ...selStyle, cursor: "pointer", textAlign: "left",
                                   background: on ? "var(--accent,#6f8aa6)" : "var(--bg-panel-2)" }}>
                    {on ? t("Conforms to the ground") : t("Rigid (drops from one point)")}
                  </button>
                  {on && (
                    <label style={{ fontSize: 10, color: "var(--text-dim)", display: "flex", flexDirection: "column", gap: 3 }}>
                      {/* The band, in world metres — NOT scaled per instance, so "5 cm of base"
                          means 5 cm however the scatter jittered this particular tuft. */}
                      <span>{t("Blend height · {value}", { value: blend < 1 ? `${(blend * 100).toFixed(0)} cm` : `${blend.toFixed(2)} m` })}</span>
                      <input type="range" min={1} max={300} step={1} value={Math.min(300, Math.max(1, Math.round(blend * 100)))}
                             onChange={(e) => setCfg("conformBlendM", +e.target.value / 100)} />
                    </label>
                  )}
                  <label style={{ fontSize: 10, color: "var(--text-dim)", display: "flex", flexDirection: "column", gap: 3 }}>
                    {/* Applied on the CPU in the instance transform, so picking, the navmesh and
                        the light bake all see the sunk object — not just the pixels. */}
                    <span>{t("Sink into ground · {cm} cm", { cm: (sink * 100).toFixed(1) })}</span>
                    <input type="range" min={0} max={50} step={0.5} value={Math.min(50, Math.max(0, sink * 100))}
                           onChange={(e) => setCfg("sinkM", +e.target.value / 100)} />
                  </label>
                </div>
              );
            })()}

            {/* FLOATS. Only ticking this shows the Buoyancy tab, where the box, density and the wind
                preview live — an asset that never touches water never sees any of it. */}
            {kind === "object" && BUm && (
              <div style={{ display: "flex", flexDirection: "column", gap: 4, padding: 8, border: "1px solid var(--border)", borderRadius: 6 }}>
                <label style={{ display: "flex", alignItems: "center", gap: 8, cursor: "pointer" }}>
                  <input type="checkbox" checked={!!draftCfg.buoyant} onChange={toggleBuoyant}
                         style={{ accentColor: "var(--accent)", width: 14, height: 14, margin: 0 }} />
                  <span style={{ fontSize: 12, fontWeight: 500, color: "var(--text)" }}>{t("Is buoyant")}</span>
                </label>
                <span style={{ fontSize: 11, color: "var(--text-dim)", paddingLeft: 22 }}>{t("Adds the Buoyancy tab. Placed in water, it floats on a-water's sea.")}</span>
              </div>
            )}

            {/* TRANSPARENCY — how this asset's alpha channel is read.

                Import guesses this from the pixels, and the guess is load-bearing: a foliage
                atlas stores its leaf SHAPE in alpha, and cutting it at a threshold is what makes
                a leaf card a leaf instead of a rectangle. But pixels lie in both directions. A
                garbage 4th channel (common out of TGA and older PNG exporters) looks like a mask
                and gets the material cut away to nothing; a mask whose blades are finer than the
                sample grid looks like solid colour and never gets cut at all. Both failures show
                up as "part of my model isn't rendering", so the guess needs an override. */}
            {/* TEXTURE COMPRESSION — how this object's textures ship in a compiled world. "" follows
                the project (Project Properties). Saved with the rest of the draft. */}
            {kind === "object" && (
              <div style={{ padding: 8, border: "1px solid var(--border)", borderRadius: 6 }}>
                <TextureCompressionSelect value={draftCfg.textureCompression || ""}
                                          projectValue={(window.ALandEditor && window.ALandEditor.textureCompression) ? window.ALandEditor.textureCompression() : "balanced"}
                                          onChange={(v) => setDraftCfg(p => { const n = { ...p }; if (v) n.textureCompression = v; else delete n.textureCompression; return n; })} />
              </div>
            )}
            {kind === "object" && (() => {
              const mode = draftCfg.alphaMode || "auto";
              const at = draftCfg.alphaTest != null ? +draftCfg.alphaTest : 0.5;
              const edge = draftCfg.alphaEdge === "hard" ? "hard" : "coverage";
              return (
                <div style={{ display: "flex", flexDirection: "column", gap: 7, padding: 8, border: "1px solid var(--border)", borderRadius: 6 }}>
                  <div style={{ fontSize: 9.5, color: "var(--text-faint)", textTransform: "uppercase", letterSpacing: ".06em" }}>{t("Transparency")}</div>
                  <select className="dd" value={mode} onChange={(e) => setAlphaCfg("alphaMode", e.target.value)}
                          title={t("How this asset's alpha channel is read. Auto decides from the texture. Cut-out treats alpha as a SHAPE (leaves, grass, chain-link) — use it when foliage imports as solid rectangles. Blend treats alpha as see-through-ness (glass, smoke). Opaque ignores the alpha channel — use it when parts of the model vanish for no reason.")}>
                    <option value="auto">{t("Auto — decide from the texture")}</option>
                    <option value="cutout">{t("Cut-out — alpha is a shape (leaves, grass)")}</option>
                    <option value="blend">{t("Blend — alpha is see-through (glass, smoke)")}</option>
                    <option value="opaque">{t("Opaque — ignore the alpha channel")}</option>
                  </select>
                  {(mode === "auto" || mode === "cutout") && (
                    <label style={{ fontSize: 10, color: "var(--text-dim)", display: "flex", flexDirection: "column", gap: 3 }}>
                      {/* Also the coverage target the mip chain is built against, so moving it
                          rebuilds how the mask thins out with distance — not just where the
                          cut falls up close. */}
                      <span>{t("Cut-off · {value}", { value: at.toFixed(2) })}</span>
                      <input type="range" min={5} max={95} step={1} value={Math.round(Math.min(0.95, Math.max(0.05, at)) * 100)}
                             onChange={(e) => setAlphaCfg("alphaTest", +e.target.value / 100)} />
                      <span style={{ fontSize: 9, color: "var(--text-faint)" }}>{t("Lower keeps more of a faint mask; higher trims soft edges.")}</span>
                    </label>
                  )}
                  {/* EDGES — where the cut falls (above) and how it is RESOLVED are two different
                      questions. A cut is a binary test, so on the near-binary masks foliage packs
                      ship it aliases hard and the silhouette crawls as the camera moves.
                      Antialiased hands the fringe to alpha-to-coverage, which spends the MSAA
                      samples the framebuffer already has on it. It stays in the OPAQUE pass, so
                      unlike Blend it costs nothing in sort order — and with no MSAA available the
                      shader falls back to exactly the Hard behaviour, so it cannot make anything
                      worse. Hard is here for when the dithered edge itself is unwanted. */}
                  {(mode === "auto" || mode === "cutout") && (
                    <label style={{ fontSize: 10, color: "var(--text-dim)", display: "flex", flexDirection: "column", gap: 3 }}>
                      <span>{t("Edges")}</span>
                      <div style={{ display: "flex", gap: 4 }}>
                        {[["coverage", "Antialiased"], ["hard", "Hard"]].map(([v, lbl]) => (
                          <button key={v} onClick={() => setAlphaCfg("alphaEdge", v)}
                                  title={v === "coverage"
                                    ? t("Alpha-to-coverage: the mask's edge is antialiased against the multisampled framebuffer. Still draws opaque, so nothing sorts wrong.")
                                    : t("Binary cut — every pixel is fully in or fully out. Stair-steps on a hard-edged mask.")}
                                  style={{ ...selStyle, cursor: "pointer", flex: 1, padding: "4px 6px",
                                           background: edge === v ? "var(--accent,#6f8aa6)" : "var(--bg-panel-2)" }}>{lbl}</button>
                        ))}
                      </div>
                      <span style={{ fontSize: 9, color: "var(--text-faint)" }}>{t("Antialiased needs a multisampled canvas; without one it behaves as Hard.")}</span>
                    </label>
                  )}
                </div>
              );
            })()}

            {/* GROUND SHAPING — the earth this object disturbs. Real terrain data, not a decal:
                it's rasterized into a terrain op, so the navmesh, water, erosion and the exported
                tiles all see it. Leave it None for anything you scatter in bulk. */}
            {kind === "object" && (() => {
              const shape = draftCfg.shape || "none";
              const radius = draftCfg.shapeRadiusM != null ? +draftCfg.shapeRadiusM : 3;
              const height = draftCfg.shapeHeightM != null ? +draftCfg.shapeHeightM : 0.4;
              const inner = draftCfg.shapeInnerM != null ? +draftCfg.shapeInnerM : 0;
              return (
                <div style={{ display: "flex", flexDirection: "column", gap: 7, padding: 8, border: "1px solid var(--border)", borderRadius: 6 }}>
                  <div style={{ fontSize: 9.5, color: "var(--text-faint)", textTransform: "uppercase", letterSpacing: ".06em" }}>{t("Ground shaping")}</div>
                  <select className="dd" value={shape} onChange={(e) => setCfg("shape", e.target.value)}
                          title={t("What this object does to the terrain around it. Mound raises a smooth rise (trees standing in their own root plate, boulders). Pad levels the ground flat (houses, sheds). This edits the real heightfield — leave it None for grass and anything else you scatter in bulk.")}>
                    <option value="none">{t("None — sits on the ground as-is")}</option>
                    <option value="mound">{t("Mound — raises the earth around it")}</option>
                    <option value="pad">{t("Pad — levels the ground flat")}</option>
                  </select>
                  {shape !== "none" && (
                    <>
                      <label style={{ fontSize: 10, color: "var(--text-dim)", display: "flex", flexDirection: "column", gap: 3 }}>
                        <span>{t("Reach · {m} m", { m: radius.toFixed(1) })}</span>
                        <input type="range" min={0.5} max={30} step={0.5} value={Math.min(30, Math.max(0.5, radius))}
                               onChange={(e) => setCfg("shapeRadiusM", +e.target.value)} />
                      </label>
                      <label style={{ fontSize: 10, color: "var(--text-dim)", display: "flex", flexDirection: "column", gap: 3 }}>
                        {/* For a mound this is the rise at the centre; for a pad it caps how much
                            the terrace may cut or fill, so a pad on a cliff edge doesn't build a mesa. */}
                        <span>{t("{what} · {cm} cm", { what: shape === "mound" ? t("Rise") : t("Max cut / fill"), cm: (height * 100).toFixed(0) })}</span>
                        <input type="range" min={0} max={500} step={5} value={Math.min(500, Math.max(0, height * 100))}
                               onChange={(e) => setCfg("shapeHeightM", +e.target.value / 100)} />
                      </label>
                      {shape === "pad" && (
                        <label style={{ fontSize: 10, color: "var(--text-dim)", display: "flex", flexDirection: "column", gap: 3 }}>
                          <span>{t("Flat centre · {m} m", { m: inner.toFixed(1) })}</span>
                          <input type="range" min={0} max={Math.max(0.5, radius)} step={0.5} value={Math.min(radius, Math.max(0, inner))}
                                 onChange={(e) => setCfg("shapeInnerM", +e.target.value)} />
                        </label>
                      )}
                    </>
                  )}
                </div>
              );
            })()}

            {/* Hand-authored LOD meshes. Always shown, derived from the attached levels, no mode picker. */}
            <div style={{ display: "flex", alignItems: "center", gap: 10, fontSize: 11, color: "var(--text-dim)" }}>
              {/* No .obj here: OBJ needs a companion .mtl paired by stem, which only the main
                  import's grouping pre-pass does — an OBJ dropped here could only ever import
                  untextured. Images ARE accepted: pick an impostor's billboard atlas alongside
                  its mesh and it resolves from the same pool. */}
              <input type="file" ref={lodFileRef} accept=".glb,.gltf,.fbx,.png,.jpg,.jpeg,.webp,.bmp,.tga,.gif" multiple style={{ display: "none" }} onChange={onLodFiles} />
              <button className="btn sm" disabled={lodBusy} onClick={() => lodFileRef.current && lodFileRef.current.click()}>
                {lodBusy ? t("Loading…") : t("Attach LOD mesh…")}
              </button>
              <span>{tp("{count} level attached", "{count} levels attached", (draftCfg.customLods || []).length)}</span>
              {(draftCfg.customLods || []).length > 0 &&
                <button className="btn sm" onClick={clearLods}>{t("Clear")}</button>}
            </div>

            {/* Rig / animation summary */}
            {(a.skinned || (a.animations && a.animations.length > 0)) && (
              <div style={{ fontSize: 11, color: "var(--text-dim)", lineHeight: 1.6 }}>
                {a.skinned && <span>{t("Rigged · {count} bones.", { count: a.bones || 0 })} </span>}
                {a.animations && a.animations.length > 0 &&
                  <span>{t("Clips: {names} (play them in the preview).", { names: a.animations.map(c => c.name || t("clip")).join(", ") })}</span>}
              </div>
            )}

            {/* What every placed copy plays unless its own Transform ▸ Animation says otherwise
                (ObjectInstancer _animOf). Unset = the first clip: an animated asset was imported
                to move. {clip: null} = they stand still (and draw on the fast instanced path). */}
            {a.animations && a.animations.length > 0 && (() => {
              const names = a.animations.map((c, i) => c.name || `clip ${i + 1}`);
              const da = draftCfg.anim;
              const val = da ? (da.clip || "") : names[0];
              return (
                <div style={{ display: "flex", gap: 8, alignItems: "center", fontSize: 11 }}>
                  <span style={{ color: "var(--text-dim)" }}>{t("Plays in the world")}</span>
                  <select value={val} className="dd" style={{ flex: 1 }}
                          title={t("The clip every placed copy plays. Pick one copy and use Transform ▸ Animation to change just that one.")}
                          onChange={(e) => setCfg("anim", { clip: e.target.value || null, speed: (da && da.speed) ?? 1, sync: !!(da && da.sync) })}>
                    {names.map((n) => <option key={n} value={n}>{n}</option>)}
                    <option value="">{t("None (stands still)")}</option>
                  </select>
                </div>
              );
            })()}

            {/* LOD table */}
            <div style={{ border: "1px solid var(--border)", borderRadius: 6, overflow: "hidden" }}>
              <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr 1fr 1fr", fontSize: 9.5, color: "var(--text-faint)",
                            padding: "5px 10px", textTransform: "uppercase", letterSpacing: ".06em", borderBottom: "1px solid var(--border)" }}>
                <span>{t("LOD")}</span><span>{t("Source")}</span><span>{t("Tris")}</span><span>{t("Screen")}</span>
              </div>
              {lodRows(a, lodMode, draftCfg.customLods).map((r, i) => (
                <div key={r.name} style={{ display: "grid", gridTemplateColumns: "1fr 1fr 1fr 1fr", fontSize: 12, color: "var(--text)",
                                           padding: "6px 10px", background: i % 2 ? "transparent" : "var(--bg-panel-2)", alignItems: "center" }}>
                  <span>{r.name}</span>
                  <span title={r.label || ""} style={{ color: r.source === "mesh" ? "var(--text)" : "var(--text-faint)",
                                                       overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                    {r.source === "custom" ? (r.label || "attached") : t("embedded")}</span>
                  <span>{r.tris ? (r.tris / 1000).toFixed(r.tris < 1000 ? 2 : 1) + "k" : "—"}</span>
                  {/* Level 0 is always the near field, so its 100% is a fact, not a setting.
                      Each attached level's threshold IS editable: it's the screen height (as a
                      % of the viewport) at or below which that level takes over. */}
                  {i === 0
                    ? <span style={{ color: "var(--text-faint)" }}>≤100%</span>
                    : <span style={{ display: "flex", alignItems: "center", gap: 6 }}>
                        <input type="number" min={1} max={99} value={r.screen}
                               onChange={(e) => setLodScreen(i - 1, parseInt(e.target.value, 10) || 1)}
                               title={t("Screen height, as a % of the viewport, at or below which this level is drawn.")}
                               style={{ ...selStyle, padding: "2px 6px", fontSize: 11, width: 52 }} />
                        {/* The same threshold as a distance, for THIS asset at its base scale and
                            the live camera's fov (ObjectInstancer._coverage, solved for d). */}
                        {lodMetres(a, r.screen) != null &&
                          <span style={{ color: "var(--text-faint)", fontSize: 10.5, whiteSpace: "nowrap" }}>≈{lodMetres(a, r.screen)} m</span>}
                      </span>}
                </div>
              ))}
            </div>
            <div style={{ fontSize: 11, color: "var(--text-faint)", lineHeight: 1.5 }}>{t("Set up once at import — collider, pivot, orientation and LOD levels are stored on the asset and reused wherever you place it. Attached levels are saved with the project and swapped in as an instance shrinks on screen.")}</div>

            {/* Split into separate assets. Deliberately BELOW the LOD table: it used to sit
                between the "Attach LOD mesh" button and the LOD table, where it was the
                loudest multi-mesh-looking control in the pane — an easy wrong turn for someone
                holding LOD0/LOD1/impostor files. It does the opposite of what they want: it
                carves ONE asset into many independent ones. */}
            {/* Split into separate assets */}
            {splitInfo && (
              <div style={{ border: "1px solid var(--border)", borderRadius: 6, padding: "10px 12px", display: "flex", flexDirection: "column", gap: 8 }}>
                <div style={{ fontSize: 9.5, color: "var(--text-faint)", textTransform: "uppercase", letterSpacing: ".06em" }}>{t("Split into separate assets")}</div>
                {a.skinned ? (
                  <div style={{ fontSize: 11, color: "var(--text-faint)", lineHeight: 1.5 }}>{t("This asset is rigged/skinned — splitting would break its skeleton, so it's disabled.")}</div>
                ) : a.compressedTextures ? (
                  // KTX2: a split part has no file of its own and must be re-exported to save,
                  // which can't be done with GPU-compressed textures (see ObjectLibrary.splitAsset).
                  <div style={{ fontSize: 11, color: "var(--text-faint)", lineHeight: 1.5 }}>{t("This asset uses KTX2 textures — split parts couldn't be saved, so it's disabled. Split it in Blender (or another 3D tool) before compressing, and import the pieces.")}</div>
                ) : (splitInfo.meshes === 0) ? (
                  <div style={{ fontSize: 11, color: "var(--text-faint)", lineHeight: 1.5 }}>
                    {splitInfo.failed
                      ? t("Couldn't read this model — it may have failed to import or references external files (.bin / textures) this importer can't follow.")
                      : t("No separable meshes detected in this model.")}
                  </div>
                ) : !splittable ? (
                  <div style={{ fontSize: 11, color: "var(--text-faint)", lineHeight: 1.5 }}>
                    {tp("Single object ({count} mesh) — nothing to separate. Use Spatial grid below to force a split if you need to.", "Single object ({count} meshes) — nothing to separate. Use Spatial grid below to force a split if you need to.", splitInfo.meshes)}
                    <label style={{ display: "flex", alignItems: "center", gap: 6, marginTop: 6, color: "var(--text)", cursor: "pointer" }}>
                      <input type="radio" name="splitmode" checked={splitMode === "grid"} onChange={() => setSplitMode("grid")} />
                      <span>{t("Spatial grid")}</span>
                    </label>
                    {splitMode === "grid" && (
                      <div style={{ display: "flex", gap: 8, alignItems: "center", marginTop: 4, color: "var(--text-dim)" }}>
                        <span>{t("rows")}</span>
                        <input type="number" min="1" max="32" value={splitRows} onChange={(e) => setSplitRows(Math.max(1, +e.target.value || 1))} style={{ ...selStyle, width: 56, padding: "4px 6px" }} />
                        <span>{t("cols")}</span>
                        <input type="number" min="1" max="32" value={splitCols} onChange={(e) => setSplitCols(Math.max(1, +e.target.value || 1))} style={{ ...selStyle, width: 56, padding: "4px 6px" }} />
                        <div style={{ flex: 1 }} />
                        <button className="btn sm" disabled={splitCount < 2} onClick={doSplit}>{t("Split into {count}", { count: splitCount })}</button>
                      </div>
                    )}
                  </div>
                ) : (
                  <>
                    {[["connected", t("Separate objects (by proximity) — {count}", { count: splitInfo.connected.count })],
                      ["grid", t("Spatial grid — {cells} cells", { cells: splitInfo.grid.cells })],
                      ["node", t("By node — {count} found", { count: splitInfo.node.count })]].map(([m, label]) => (
                      <label key={m} style={{ display: "flex", alignItems: "center", gap: 6, fontSize: 12, color: "var(--text)", cursor: "pointer" }}>
                        <input type="radio" name="splitmode" checked={splitMode === m} onChange={() => setSplitMode(m)} />
                        <span style={{ flex: 1 }}>{label}{splitInfo.suggested === m ? "  " + t("(suggested)") : ""}</span>
                      </label>
                    ))}
                    {splitMode === "grid" && (
                      <div style={{ display: "flex", gap: 8, alignItems: "center", fontSize: 11, color: "var(--text-dim)" }}>
                        <span>{t("rows")}</span>
                        <input type="number" min="1" max="32" value={splitRows} onChange={(e) => setSplitRows(Math.max(1, +e.target.value || 1))}
                               style={{ ...selStyle, width: 56, padding: "4px 6px" }} />
                        <span>{t("cols")}</span>
                        <input type="number" min="1" max="32" value={splitCols} onChange={(e) => setSplitCols(Math.max(1, +e.target.value || 1))}
                               style={{ ...selStyle, width: 56, padding: "4px 6px" }} />
                      </div>
                    )}
                    <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
                      <span style={{ fontSize: 12, color: "var(--text-dim)" }}>{tp("→ {count} asset", "→ {count} assets", splitCount)}</span>
                      <div style={{ flex: 1 }} />
                      <button className="btn sm" disabled={splitCount < 2} onClick={doSplit}>{t("Split into {count} assets", { count: splitCount })}</button>
                    </div>
                  </>
                )}
              </div>
            )}

            {/* Credit last on every asset's Configure: who made it, not how it behaves. */}
            <div style={{ paddingTop: 12, borderTop: "1px solid var(--border-soft)" }}>
              <CreditFields credit={draftCfg.credit} onChange={(v) => setCfg("credit", v)} />
            </div>
            </>}
          </div>
        </div>
      </div>
    );
  };

  // Sound clip Configure — the audio analogue of the object import pane. Loudness/range are
  // the clip's DEFAULTS (echo-engine derives distance gain from them; every emitter that
  // references the clip inherits them, with a per-emitter Volume trim on top). The audible-
  // range readout mirrors the viewport ring: SoundLibrary.audibleRadius on the draft values.
  const inspectSound = () => {
    const a = sel || {};
    const SL = (typeof ALand !== "undefined") && ALand.runtime && ALand.runtime.SoundLibrary;
    const gain = draftCfg.gain != null ? +draftCfg.gain : 1;
    const ref = draftCfg.refDistance != null ? +draftCfg.refDistance : 1;
    const max = draftCfg.maxDistance != null ? +draftCfg.maxDistance : 60;
    const model = draftCfg.distanceModel || "inverse";
    const target = draftCfg.targetLufs != null ? +draftCfg.targetLufs : null;
    const fit = SL && target != null ? SL.gainForTarget(draftCfg.levels, target) : null;
    const levelNote = fit
      ? (fit.limited
          ? t("Recorded at {lufs} LUFS, changed by {db} dB. Any louder and its peaks would distort.", { lufs: draftCfg.levels.lufs, db: (fit.db > 0 ? "+" : "") + fit.db.toFixed(1) })
          : t("Recorded at {lufs} LUFS, changed by {db} dB.", { lufs: draftCfg.levels.lufs, db: (fit.db > 0 ? "+" : "") + fit.db.toFixed(1) }))
      : measuring === a.id ? t("Measuring…")
      : measureFailed === a.id || draftCfg.levels ? t("This clip could not be measured, so its level is unchanged.") : "";
    const radius = SL ? SL.audibleRadius({ gain, refDistance: ref, maxDistance: max, distanceModel: model }) : 0;
    const num = (label, val, min, max_, step, key, unit) => aField(`${label}${unit ? ` — ${unit}` : ""}`, (
      <input type="number" min={min} max={max_} step={step} value={val} style={selStyle}
             onChange={(e) => { const n = parseFloat(e.target.value); if (isFinite(n)) setCfg(key, n); }} />
    ));
    return (
      <div className="mbody" style={{ gridTemplateColumns: "minmax(0, 1fr)" }}>
        <div style={{ padding: 16, display: "grid", gridTemplateColumns: "240px minmax(0, 1fr)", gap: 16, overflowY: "auto", overflowX: "hidden" }}>
          {/* Waveform + audition + stats */}
          <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
            <div style={{ aspectRatio: "2 / 1", borderRadius: 6, border: "1px solid var(--border)", background: "#0e1014",
                          position: "relative", display: "flex", alignItems: "center", justifyContent: "center", overflow: "hidden" }}>
              {a.thumbnail
                ? <img src={a.thumbnail} alt={a.name} style={{ width: "100%", height: "100%", objectFit: "fill", opacity: .9 }} />
                : <span style={{ color: "var(--text-faint)", fontSize: 11 }}>{a._failed ? t("decode failed") : t("decoding…")}</span>}
            </div>
            <button className="btn sm" onClick={toggleAudition}>{auditioning ? t("■ Stop") : t("▶ Play clip")}</button>
            <div style={{ display: "grid", gridTemplateColumns: "repeat(2, minmax(0, 1fr))", gap: 6 }}>
              {aStat(t("Duration"), a.duration != null ? `${a.duration.toFixed(2)} s` : "—")}
              {aStat(t("Format"), (a.format || "audio").toUpperCase())}
              {aStat(t("Audible range"), radius > 0 ? `~${Math.round(radius)} m` : "—")}
              {aStat(t("Loops"), draftCfg.loop === false ? t("one-shot") : t("loops"))}
            </div>
          </div>

          {/* Loudness / range defaults */}
          <div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
            <div style={{ fontSize: 9.5, color: "var(--text-faint)", textTransform: "uppercase", letterSpacing: ".08em" }}>{t("Loudness & range — defaults for every emitter using this clip")}</div>
            <div style={{ display: "grid", gridTemplateColumns: "repeat(2, minmax(0, 1fr))", gap: 10 }}>
              {!draftCfg.stream && aField(t("Loudness level"), (
                <select className="dd" value={target == null ? "manual" : "target"}
                        onChange={(e) => setTargetLevel(e.target.value === "target" ? SL.DEFAULT_TARGET_LUFS : null)}>
                  <option value="manual">{t("Set by hand")}</option>
                  <option value="target">{t("Match a target level")}</option>
                </select>
              ))}
              {target == null ? aField(t("Loudness · {pct}%", { pct: (gain * 100).toFixed(0) }), (
                <input type="range" min={0} max={200} step={1} value={Math.min(200, Math.max(0, gain * 100))}
                       onChange={(e) => setCfg("gain", +e.target.value / 100)} />
              )) : aField(t("Target level · {n} LUFS", { n: target }), (
                <>
                  <input type="range" min={-45} max={-14} step={1} value={target}
                         onChange={(e) => setTargetLevel(+e.target.value)} />
                  <div style={{ fontSize: 11, color: "var(--text-faint)", lineHeight: 1.4 }}>{levelNote}</div>
                </>
              ))}
              {aField(t("Distance model"), (
                <select className="dd" value={model} onChange={(e) => setCfg("distanceModel", e.target.value)}>
                  <option value="inverse">{t("Inverse (natural)")}</option>
                  <option value="linear">{t("Linear (fades to silent)")}</option>
                  <option value="exponential">{t("Exponential (steep)")}</option>
                </select>
              ))}
              {num(t("Ref distance"), ref, 0.1, 100, 0.1, "refDistance", t("m at full volume"))}
              {num(t("Max distance"), max, 1, 2000, 1, "maxDistance", t("m falloff cap"))}
              {aField(t("Playback"), (
                <button onClick={() => setCfg("loop", draftCfg.loop === false)}
                        style={{ ...selStyle, cursor: "pointer", textAlign: "left",
                                 background: draftCfg.loop === false ? "var(--bg-panel-2)" : "var(--accent,#6f8aa6)" }}>
                  {draftCfg.loop === false ? t("One-shot") : t("Looping")}
                </button>
              ))}
              {aField(t("Folder"), (
                <select className="dd" value={draftFolder || ""} onChange={(e) => setDraftFolder(e.target.value || null)}>
                  <option value="">{t("Unfiled")}</option>
                  {folders.map(f => <option key={f.id} value={f.id}>{f.name}</option>)}
                </select>
              ))}
            </div>
            {/* Relay — only meaningful for live streams. A station that doesn't send CORS
                headers is SILENT through Web Audio, and virtually none do, so shipping a
                radio realistically means bouncing it off a server you control. Configured
                here so it travels with the project and lands in the exported manifest,
                rather than being retyped per build. */}
            {draftCfg.stream && aField(t("Relay through (optional)"), (
              <input type="text" style={{ ...selStyle, fontFamily: "var(--font-mono)", fontSize: 11 }}
                     placeholder={t("/radio?url={url}  or  https://you.example/relay/")}
                     value={draftCfg.proxy || ""}
                     onChange={(e) => setCfg("proxy", e.target.value.trim() || null)} />
            ))}
            <div style={{ fontSize: 11, color: "var(--text-faint)", lineHeight: 1.5 }}>
              {draftCfg.stream ? (
                <>
                  {rich("Live stream. Most stations don’t allow cross-origin playback, which makes them silent in a built game — give a Relay on your own server and the export will point at that instead. <code>{url}</code> is replaced with the station address; a relay ending in <code>/</code> or <code>=</code> gets it appended; anything else is used as-is. While editing, the dev server relays for you.", { url: "{url}" })}
                </>
              ) : (
                <>{t("Ref distance is where the clip plays at full loudness; beyond it the distance model rolls it off, capped at Max distance. The viewport's ground ring around each emitter shows the resulting audible range (≈ where it drops below a quiet room). Placed emitters using this clip update on Save.")}</>
              )}
            </div>
            <div style={{ paddingTop: 12, borderTop: "1px solid var(--border-soft)" }}>
              <CreditFields credit={draftCfg.credit} onChange={(v) => setCfg("credit", v)} />
            </div>
          </div>
        </div>
      </div>
    );
  };

  // Cookie Configure — a cookie is just an image a spot light projects, so there is nothing to
  // set up but who made it. Kept as its own pane so it reads like the others.
  const inspectCookie = () => {
    const a = sel || {};
    return (
      <div className="mbody" style={{ gridTemplateColumns: "minmax(0, 1fr)" }}>
        <div style={{ padding: 16, display: "grid", gridTemplateColumns: "240px minmax(0, 1fr)", gap: 16, overflowY: "auto", overflowX: "hidden" }}>
          <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
            <div style={{ aspectRatio: "1 / 1", borderRadius: 6, border: "1px solid var(--border)", background: "#0e1014",
                          display: "flex", alignItems: "center", justifyContent: "center", overflow: "hidden" }}>
              {a.thumbnail
                ? <img src={a.thumbnail} alt={a.name} style={{ width: "100%", height: "100%", objectFit: "contain" }} />
                : <span style={{ color: "var(--text-faint)", fontSize: 11 }}>{a._failed ? t("decode failed") : t("decoding…")}</span>}
            </div>
            {aStat(t("Size"), a.width ? `${a.width}×${a.height}` : "—")}
          </div>
          <div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
            <CreditFields credit={draftCfg.credit} onChange={(v) => setCfg("credit", v)} />
          </div>
        </div>
      </div>
    );
  };

  const inspecting = view === "inspect" && (canInspect || kind === "sound" || kind === "cookie") && sel;

  return (
    <div className="scrim" onClick={onClose}>
      <div className="modal" onClick={(e) => e.stopPropagation()}
           style={inspecting && bigTab ? { width: 1120, height: 720 } : undefined}>
        <div className="mtitle">
          <Ico />
          <span className="t">{inspecting ? `Configure · ${sel.name}` : cfg.title}</span>
          <div className="grow" />
          <button className="x" onClick={onClose}><I.Close /></button>
        </div>

        {inspecting ? (kind === "sound" ? inspectSound() : kind === "cookie" ? inspectCookie() : inspect()) : browseBody()}

        <div className="mfoot">
          {inspecting ? (
            <>
              <button className="btn" onClick={() => removeAsset(sel)}><I.Trash /> {t("Delete")}</button>
              <div className="grow" />
              <button className="btn" onClick={cancelInspect}><I.Chev dir="left" /> {t("Back")}</button>
              <button className="btn primary" onClick={saveInspect}><I.Check /> {t("Save")}</button>
            </>
          ) : canInspect ? (
            // Object library is a manager: assignment happens in the leftrail picker, so there's
            // no "Use" here. Double-click a card (or the preview's Configure button) to set one up.
            <>
              <span className="hint">{sel ? t("{name} — double-click to configure", { name: sel.name }) : t("Double-click an object to configure it · Import to add one")}</span>
              <div className="grow" />
              <button className="btn primary" onClick={onClose}><I.Check /> {t("Done")}</button>
            </>
          ) : (
            <>
              <span className="hint">{sel ? sel.name : t("Pick a {noun}, or Import a new one", { noun: t(cfg.noun) })}</span>
              <div className="grow" />
              <button className="btn" onClick={onClose}>{t("Cancel")}</button>
              <button className="btn primary" disabled={!sel} onClick={use}><I.Check /> {t(cfg.primary)}</button>
            </>
          )}
        </div>
      </div>
    </div>
  );
}

// Re-carve roads → verify → offer Save & compile. Shared by the Compile dialog (when a build finds
// stale roads) and the Paths panel. A build draws each road from its solve, and the ground under
// it from the carves filed in the op log; carves filed under older road rules stay filed until
// the road is edited, and the build's roads then sink and crumple while the editor (which drapes
// the ribbon) looks perfect. B.fixRoads re-cuts every road as ONE undo step, waits for the ground
// to settle and checks each road against it. It writes nothing to disk: the Save stays yours,
// which is why the success state offers it rather than doing it.
function RoadFixButton({ onCompile, onDone, compact, compileLabel }) {
  const { t } = useTranslation();
  const B = window.ALandEditor;
  const [st, setSt] = useState({ phase: "idle" });
  const alive = useRef(true);
  useEffect(() => () => { alive.current = false; }, []);
  const cm = (m) => (Math.abs(m) < 1 ? Math.round(m * 100) + " cm" : m.toFixed(2) + " m");

  const fix = () => {
    if (!B || !B.fixRoads || st.phase === "busy") return;
    setSt({ phase: "busy" });
    B.fixRoads()
      .then((r) => { if (onDone) onDone(r); if (alive.current) setSt({ phase: "done", r }); })
      .catch((e) => { if (alive.current) setSt({ phase: "error", msg: String(e && e.message || e) }); console.error("[a-faraway-land editor] re-carve roads:", e); });
  };
  const saveAndCompile = () => {
    setSt((s) => ({ ...s, saving: true }));
    Promise.resolve(B && B.doSave ? B.doSave() : null)
      .then(() => { if (onCompile) onCompile(); })
      .catch((e) => { if (alive.current) setSt({ phase: "error", msg: t("Save failed: {reason}", { reason: String(e && e.message || e) }) }); });
  };

  if (!B || !B.fixRoads) return null;
  const r = st.r;
  const worst = r && r.rows.length ? r.rows.reduce((w, x) => Math.max(w, Math.abs(x.worstM)), 0) : 0;
  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 4, marginTop: compact ? 0 : 6 }}>
      {st.phase !== "done" && (
        <button className="btn" style={{ fontSize: 12 }} onClick={fix} disabled={st.phase === "busy"}
                title={t("Re-cut every road's carve to the current rules (one undo step), then check each road sits on its ground")}>
          {st.phase === "busy" ? t("Re-carving roads…") : t("Re-carve roads")}
        </button>
      )}
      {st.phase === "done" && r.stale.length === 0 && (
        <>
          <span style={{ fontSize: 11, color: "var(--ok, #46a758)" }}>
            {tp("✓ {count} road re-carved — every road sits on its ground (worst {worst}). Not saved yet; Ctrl+Z undoes it.", "✓ {count} roads re-carved — every road sits on its ground (worst {worst}). Not saved yet; Ctrl+Z undoes it.", r.recarved, { worst: cm(worst) })}
          </span>
          {onCompile && (
            <button className="btn" style={{ fontSize: 12 }} onClick={saveAndCompile} disabled={!!st.saving}>
              {st.saving ? t("Saving…") : (compileLabel || t("Save & compile again"))}
            </button>
          )}
        </>
      )}
      {st.phase === "done" && r.stale.length > 0 && (
        <span style={{ fontSize: 11, color: "var(--danger, #e5484d)" }}>
          {tp("Re-carved, but {count} road still misses its ground:", "Re-carved, but {count} roads still miss their ground:", r.stale.length)}{" "}
          {r.stale.map((x) => t("{route} by {amount}", { route: x.route, amount: cm(x.worstM) }) + (x.at ? " " + t("at {x}, {z}", { x: Math.round(x.at[0]), z: Math.round(x.at[1]) }) : "")).join("; ")}.
          {!r.settled && " " + t("(The terrain had not finished updating — try the check again in a moment.)")}
        </span>
      )}
      {st.phase === "error" && (
        <span style={{ fontSize: 11, color: "var(--danger, #e5484d)" }}>{st.msg}</span>
      )}
    </div>
  );
}

// Compile Land → dist/. Every number here is real:
// the compiler reports (done, total, phase) per file, so the bar reflects actual bytes moved
// and the phase label names the folder currently being written. On a big world this runs for
// minutes — an invented progress bar would be actively misleading about when to walk away.
//
// The compile now BAKES FIRST (see _bakePrelude in compile.js), which is the long pole and
// reports no per-file progress of its own — it arrives as a single "baking…" phase with
// total 0. So the bar is indeterminate until the first real total lands, rather than sitting
// at a confident 0% for a minute and reading as hung.
function CompilePopover({ onClose }) {
  const { t } = useTranslation();
  const [state, setState] = useState({ done: 0, total: 0, phase: "planning…" });
  const [result, setResult] = useState(null);
  const [error, setError] = useState(null);
  // Bumped by "Save & compile again" (RoadFixButton) to run the whole compile a second time
  // in this same dialog.
  const [run, setRun] = useState(0);

  useEffect(() => {
    setResult(null); setError(null); setState({ done: 0, total: 0, phase: "planning…" });
    const B = window.ALandEditor;
    if (!B || !B.compile) { setError(t("compile.js not loaded")); return; }
    let alive = true;
    // Throttle to animation frames: a fast local copy fires onProgress thousands of times a
    // second, and a setState per file would spend more time rendering than copying.
    let pending = null, raf = 0;
    const flush = () => { raf = 0; if (alive && pending) setState(pending); };
    B.compile(B.director, {
      onProgress: (done, total, phase, unit) => {
        pending = { done, total, phase, unit };
        if (!raf) raf = requestAnimationFrame(flush);
      },
    })
      .then((ledger) => { if (window.ALandNotify) window.ALandNotify({ title: t("Compile complete"), detail: t("{count} files · {sec}s", { count: ledger.total, sec: (ledger.ms / 1000).toFixed(1) }) }); if (alive) { setResult(ledger); setState((s) => ({ ...s, done: ledger.total, total: ledger.total })); } })
      .catch((err) => { if (alive) setError(String(err && err.message || err)); console.error("[a-faraway-land editor] compile failed:", err); });
    return () => { alive = false; if (raf) cancelAnimationFrame(raf); };
  }, [run]);

  const pct = state.total ? Math.floor((state.done / state.total) * 100) : 0;
  const done = !!result, missing = (result && result.missing.length) || 0;
  // No total yet = the bake prelude / planning, which cannot be measured. Show a moving
  // indeterminate bar instead of a stuck 0%.
  const indeterminate = !done && !error && !state.total;
  const bake = result && result.bake;

  return (
    <div className="scrim" onClick={() => (done || error) && onClose()}>
      <div className="bake-pop" onClick={(e) => e.stopPropagation()}>
        <div className="bh">
          <div className="ic">{done ? <I.Check /> : <I.Bake />}</div>
          <div className="t">
            {error ? t("Compile failed") : done ? t("Compile complete") : t("Compiling to dist…")}
            <span className="s">
              {done
                ? `${result.total} files · ${(result.ms / 1000).toFixed(1)}s · build ${result.buildId}`
                : t("self-contained static build")}
            </span>
          </div>
        </div>
        <div className="bb">
          {error ? (
            <div className="row"><span style={{ color: "var(--danger, #e5484d)" }}>{error}</span></div>
          ) : (
            <>
              <div className="row">
                <span>{done ? t("Complete") : state.phase}</span>
                <span className="v">{indeterminate ? "…" : pct + "%"}</span>
              </div>
              <div className={"bar" + (indeterminate ? " indeterminate" : "")}>
                <div className="fill" style={indeterminate ? undefined : { width: pct + "%" }} />
              </div>
              <div className="row" style={{ marginTop: 6, opacity: 0.7 }}>
                <span>
                  {indeterminate
                    ? t("flattening layers to tiles — this is the slow part")
                    : (() => {
                        // What the bar is counting right now: files while copying, tiles and steps
                        // while baking, materials and texture maps while the terrain's textures pack.
                        const v = { done: state.done.toLocaleString(intlLocale()), total: state.total.toLocaleString(intlLocale()) };
                        switch (done ? "files" : state.unit) {
                          case "tiles": return t("{done} / {total} tiles", v);
                          case "steps": return t("{done} / {total} steps", v);
                          case "materials": return t("{done} / {total} materials", v);
                          case "texture maps": return t("{done} / {total} texture maps", v);
                          default: return t("{done} / {total} files", v);
                        }
                      })()}
                </span>
                {done && <span className="v">{t("dist/index.html")}</span>}
              </div>
              {/* The prelude is non-aborting, so a build can complete on top of a bake that
                  didn't. That combination is exactly the silent-stale-tiles trap, so it gets
                  the loudest line in the dialog rather than a console message. */}
              {done && bake && bake.status === "failed" && (
                <div className="row" style={{ marginTop: 8, color: "var(--danger, #e5484d)" }}>
                  <span>{t("Bake failed — these are the tiles that were already on disk.")} {bake.error}</span>
                </div>
              )}
              {done && bake && bake.status === "partial" && (
                <div className="row" style={{ marginTop: 8, color: "var(--warn, #f5a524)" }}>
                  <span>
                    {tp("Baked with {count} failed subsystem:", "Baked with {count} failed subsystems:", bake.failed)}{" "}
                    {(bake.steps || []).filter((s) => s.status === "failed").map((s) => s.name).join(", ")}
                  </span>
                </div>
              )}
              {/* Only the failure is shown: the savings are in the console and dist.json. */}
              {done && result.optimized && result.optimized.broken && (
                <div className="row" style={{ marginTop: 6, color: "var(--warn, #f5a524)" }}>
                  <span>{typeof result.optimized.broken === "string"
                    ? t("Size pass unavailable — the originals were shipped: {reason}", { reason: result.optimized.broken })
                    : t("Size pass unavailable — the originals were shipped. Restart the dev server and check ffmpeg is installed.")}</span>
                </div>
              )}
              {/* A file the pass could not re-encode ships as it is; the rest of the pass carries on. */}
              {done && result.optimized && !result.optimized.broken && (() => {
                const failed = Object.values(result.optimized.failed || {}).reduce((n, l) => n + l.length, 0);
                const off = Object.keys(result.optimized.kindsOff || {});
                return (failed > 0 || off.length > 0) ? (
                  <div className="row" style={{ marginTop: 6, color: "var(--warn, #f5a524)" }}>
                    <span>
                      {failed > 0 && tp("{count} file could not be re-encoded and shipped as it was (see dist.json).", "{count} files could not be re-encoded and shipped as they were (see dist.json).", failed)}
                      {failed > 0 && off.length > 0 && " "}
                      {off.length > 0 && t("Restart the dev server to optimise: {kinds}.", { kinds: off.join(", ") })}
                    </span>
                  </div>
                ) : null;
              })()}
              {/* Texture compression that FAILED (an encoder error, not "turned off" or "has alpha"):
                  those textures ship uncompressed and take ~4× the graphics memory. This went
                  unreported for a whole build once (perf-report-2026-12-05.md). */}
              {done && (() => {
                const st = (result.optimized && result.optimized.stats) || {};
                const n = Object.values(st).reduce((a, o) => a + ((o && o.ktx2Failed) || 0), 0);
                const why = (Object.values(st).find((o) => o && o.ktx2Error) || {}).ktx2Error;
                const ma = result.materialArrays && result.materialArrays.status === "failed" ? result.materialArrays : null;
                if (!n && !ma) return null;
                return (
                  <div className="row" style={{ marginTop: 6, color: "var(--warn, #f5a524)" }}>
                    <span title={(ma && ma.reason) || why || ""}>
                      {n > 0 && tp("{count} texture could not be compressed and ships uncompressed, using about 4× the graphics memory (see dist.json).", "{count} textures could not be compressed and ship uncompressed, using about 4× the graphics memory (see dist.json).", n)}
                      {n > 0 && ma && " "}
                      {ma && t("The terrain textures could not be compressed and ship as PNG (see dist.json).")}
                    </span>
                  </div>
                );
              })()}
              {done && Array.isArray(result.routesStale) && result.routesStale.length > 0 && (
                // The roads ship from the current solve, the ground from the filed carves; when
                // those disagree the build's roads sink and crumple while the editor (which
                // drapes the ribbon over live ground) looks perfect. See _carveCheck.
                <div className="row" style={{ marginTop: 8, color: "var(--danger, #e5484d)" }}>
                  <div style={{ display: "flex", flexDirection: "column", width: "100%" }}>
                    <span>
                      {tp("{count} stale road/carve — roads will sit wrong in this build: {list}.", "{count} stale roads/carves — roads will sit wrong in this build: {list}.", result.routesStale.length, { list: result.routesStale.map((c) => c.gone ? t("{carve} (gone)", { carve: c.carve }) : c.route).join(", ") })}
                    </span>
                    <RoadFixButton onCompile={() => setRun((n) => n + 1)} />
                  </div>
                </div>
              )}
              {done && missing > 0 && (
                // Worth surfacing rather than burying in the console: a missing sparse tile
                // means an index over-stated what exists, and the runtime negative-caches
                // that 404 permanently.
                <div className="row" style={{ marginTop: 8, color: "var(--warn, #f5a524)" }}>
                  <span>{tp("{count} file could not be copied — see dist/dist.json", "{count} files could not be copied — see dist/dist.json", missing)}</span>
                </div>
              )}
              {done && result && !result.features.lighting && (
                <div className="row" style={{ marginTop: 8, opacity: 0.75 }}>
                  {/* The compile bakes the lighting itself (reusing a fresh bake), so a build
                      without it means that bake failed or had nothing to trace. */}
                  <span>{t("No baked lighting in this build — the lighting bake failed or produced nothing. The console says why; fix that and compile again.")}</span>
                </div>
              )}
            </>
          )}
        </div>
        <div className="bf">
          {(done || error) && <button className="btn" onClick={onClose}>{t("Close")}</button>}
        </div>
      </div>
    </div>
  );
}

function UndoLimitModal({ onClose }) {
  const { t } = useTranslation();
  const B = window.ALandEditor;
  const cur = (B && B.getUndoLimit()) || 200;
  const [val, setVal] = useState(cur);
  const apply = () => {
    if (B) B.setUndoLimit(val);
    onClose();
  };
  return (
    <div className="scrim" onClick={onClose}>
      <div className="modal" style={{ width: 320 }} onClick={(e) => e.stopPropagation()}>
        <div className="mtitle">
          <span className="t">{t("Undo History Limit")}</span>
          <button className="x" onClick={onClose}><I.Close /></button>
        </div>
        <div className="mbody" style={{ padding: "18px 20px", display: "flex", flexDirection: "column", gap: 14 }}>
          <p style={{ margin: 0, fontSize: 12, color: "var(--text-faint)", lineHeight: 1.5 }}>{t("Higher limits let you step back further but keep more data in memory.")}</p>
          <select value={val} onChange={(e) => setVal(Number(e.target.value))}
                  className="dd block">
            <option value={25}>{t("25 steps")}</option>
            <option value={50}>{t("50 steps")}</option>
            <option value={100}>{t("100 steps")}</option>
            <option value={200}>{t("200 steps (default)")}</option>
            <option value={500}>{t("500 steps")}</option>
          </select>
          <div style={{ display: "flex", gap: 8, justifyContent: "flex-end" }}>
            <button className="btn" onClick={onClose}>{t("Cancel")}</button>
            <button className="btn primary" onClick={apply}>{t("Apply")}</button>
          </div>
        </div>
      </div>
    </div>
  );
}

/* Erosion bake — run whole-field hydraulic + thermal erosion against the live composited
 * terrain and drop the result in as a new (undoable) "Erosion bake" layer. Drives
 * ALandEditor.generateErosionBake; the sim is a synchronous JS loop, so we defer it one
 * tick behind a "Baking…" state to let the busy UI paint first. */
function ErosionModal({ onClose }) {
  const { t } = useTranslation();
  const B = window.ALandEditor;
  const ready = !!(B && B.heightReady && B.heightReady());
  const native = (B && B.nativeBakeResolution) ? B.nativeBakeResolution() : 4096;
  const [res, setRes] = useState(Math.min(2048, native)); // channels narrower than a sim cell can't survive write-back
  const [rain, setRain] = useState(50);     // % → droplet density
  const [strength, setStrength] = useState(3); // carry/cut aggressiveness (1 = gentle defaults)
  const [depth, setDepth] = useState(1);    // channel incision (params.incision); 1 ≈ what strength 3 derives
  const [valley, setValley] = useState(12); // stream-power valley carve, meters (0 = droplets only)
  const [talus, setTalus] = useState(35);   // angle of repose, degrees
  const [thermal, setThermal] = useState(8);// thermal relaxation passes
  const [seed, setSeed] = useState(1337);
  const [busy, setBusy] = useState(false);
  const [prog, setProg] = useState(0);      // 0..1 real progress from the worker
  const [phase, setPhase] = useState("");
  const runningRef = useRef(false);         // double-click can race the busy state before re-render

  const run = () => {
    if (!ready || !B.generateErosionBake || busy || runningRef.current) return;
    runningRef.current = true;
    setBusy(true); setProg(0); setPhase("starting");
    const droplets = Math.max(2000, Math.round(res * res * (rain / 100) * 0.5));
    // Worker-backed: streams real progress, never freezes the UI.
    B.generateErosionBake(
      { resolution: res, droplets, strength, incision: depth, valleyDepthMeters: valley, talusAngle: talus, thermalIterations: thermal, seed },
      null,
      (frac, ph) => { setProg(frac || 0); if (ph) setPhase(ph); }
    ).then((id) => {
      runningRef.current = false;
      setBusy(false);
      if (id) onClose();
      else console.warn("[a-faraway-land editor] erosion bake produced nothing");
    }).catch((err) => { runningRef.current = false; setBusy(false); console.error("[a-faraway-land editor] erosion bake error:", err); });
  };

  const pct = Math.round(prog * 100);
  // Offer "Native" only when it isn't already one of the fixed steps (avoid a dup option).
  const showNative = native !== 512 && native !== 1024 && native !== 2048;

  return (
    <div className="scrim" onClick={() => !busy && onClose()}>
      <div className="modal" style={{ width: 360, maxHeight: "88vh", display: "flex", flexDirection: "column" }}
           onClick={(e) => e.stopPropagation()}>
        <div className="mtitle">
          <span className="t">{t("Generate · Erosion Bake")}</span>
          <button className="x" onClick={() => !busy && onClose()}><I.Close /></button>
        </div>
        <div className="mbody" style={{ padding: "16px 20px", display: "flex", flexDirection: "column", gap: 12, minHeight: 0, overflow: "hidden" }}>
          {/* Scrollable field area so the pinned Cancel/Bake row is always reachable, however
              many sliders this grows to. Extra right padding keeps the scrollbar off the sliders. */}
          <div style={{ display: "flex", flexDirection: "column", gap: 12, overflowY: "auto", minHeight: 0, paddingRight: 10 }}>
            <p style={{ margin: 0, fontSize: 12, color: "var(--text-faint)", lineHeight: 1.5 }}>{t("Carves dendritic valleys (Valley carve routes real drainage — rivers deepen and widen downstream), storm channels and talus into the composited terrain, added as a new non-destructive layer. Higher resolution authors at LOD-0 and downsamples to coarser levels, so detail stays consistent as you zoom. Runs in the background — the editor stays responsive.")}</p>
            {!ready && (
              <p style={{ margin: 0, fontSize: 12, color: "var(--warn, #c98a3a)" }}>{t("Terrain isn't streamed yet — pan/zoom to load tiles, then bake.")}</p>
            )}
            <div className="field">
              <div className="lbl"><span>{t("Resolution")}</span></div>
              <select value={res} onChange={(e) => setRes(Number(e.target.value))} disabled={busy}
                      className="dd block">
                <option value={512}>{t("512² · fast")}</option>
                <option value={1024}>{t("1024² · balanced")}</option>
                <option value={2048}>{t("2048² · detailed")}</option>
                {showNative && (
                  <option value={native}>{native > 2048 ? t("Native ({size}²) · full LOD-0 · slow", { size: native }) : t("Native ({size}²) · full LOD-0", { size: native })}</option>
                )}
              </select>
            </div>
            <Slider label="Rain (intensity)" value={rain} min={10} max={100} unit="%" onChange={setRain} />
            <Slider label="Strength (carve)" value={strength} min={1} max={8} unit="×" onChange={setStrength} />
            <Slider label="Channel depth"    value={depth} min={0} max={4} onChange={setDepth} />
            <Slider label="Valley carve"     value={valley} min={0} max={40} unit="m" onChange={setValley} />
            <Slider label="Talus angle"      value={talus} min={20} max={45} unit="°" onChange={setTalus} />
            <Slider label="Thermal passes"   value={thermal} min={1} max={16} onChange={setThermal} />
            <Slider label="Seed"             value={seed} min={1} max={9999} onChange={setSeed} />
            {busy && (
              <div className="bb" style={{ padding: 0 }}>
                <div className="row" style={{ display: "flex", justifyContent: "space-between", fontSize: 12, marginBottom: 4 }}>
                  <span>{phase === "sampling" ? t("Sampling terrain…") : phase === "valleys" ? t("Carving valleys…") : phase === "done" ? t("Finishing…") : t("Eroding…")}</span><span className="v">{pct}%</span>
                </div>
                <div className="bar"><div className="fill" style={{ width: pct + "%" }} /></div>
              </div>
            )}
          </div>
          <div style={{ display: "flex", gap: 8, justifyContent: "flex-end", marginTop: 4, flex: "0 0 auto" }}>
            <button className="btn" onClick={onClose} disabled={busy}>{t("Cancel")}</button>
            <button className="btn primary" onClick={run} disabled={!ready || busy}>
              {busy ? t("Baking…") : t("Bake erosion")}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}

// Import terrain — ONE popover (File → Import Heightmap…). The dark square is the world; each
// imported file is a tile you drag into place. Fit to grid snaps to cells (one tile's footprint,
// 1 px = 1 m) and dropping on another tile swaps the two; grid off is freeform, overlaps allowed,
// and the last tile clicked is on top. "Import N layers" files each tile as its own terrain layer
// (B.terrainImport.commit — bottom of the Terrain group, 'replace' blend).
// Black / White [m] say what a file's greys mean; float files already in metres ignore them.
const TIMP_PX = 512;
function TerrainImportModal({ onClose }) {
  const { t } = useTranslation();
  const B = window.ALandEditor;
  const TI = B && B.terrainImport;
  const world = (B && B.getWorldSize && B.getWorldSize()) || [4096, 4096];
  const k = TIMP_PX / Math.max(world[0], world[1]);            // canvas px per metre
  const W = world[0] * k, H = world[1] * k;
  const [tiles, setTiles] = useState([]);   // z-order, last = top: { key, seq, item, x, z } (metres)
  const [sel, setSel] = useState(null);
  const [grid, setGrid] = useState(true);
  const [drag, setDrag] = useState(null);   // { key, sx, sy, ox, oz, nx, nz }
  const [pending, setPending] = useState(0);
  const [err, setErr] = useState("");
  const [black, setBlack] = useState(0);
  const [white, setWhite] = useState(500);
  const [busy, setBusy] = useState(false);
  const seqRef = useRef(0);
  const fileRef = useRef(null);

  // Grid cell = the footprint of the earliest-added tile still here (tiles from one export match).
  const first = tiles.reduce((a, t) => (!a || t.seq < a.seq ? t : a), null);
  const cell = first ? [first.item.sizeX, first.item.sizeZ] : [world[0] / 4, world[1] / 4];
  const ncx = Math.max(1, Math.floor(world[0] / cell[0] + 1e-6)), ncz = Math.max(1, Math.floor(world[1] / cell[1] + 1e-6));
  const snapAxis = (v, c, n, size) => Math.max(0, Math.min(Math.max(0, n - Math.ceil(size / c - 1e-6)), Math.round(v / c))) * c;
  const snap = (t, x, z) => [snapAxis(x, cell[0], ncx, t.item.sizeX), snapAxis(z, cell[1], ncz, t.item.sizeZ)];
  const freeClamp = (t, x, z) => [
    Math.round(Math.max(-t.item.sizeX / 2, Math.min(world[0] - t.item.sizeX / 2, x))),
    Math.round(Math.max(-t.item.sizeZ / 2, Math.min(world[1] - t.item.sizeZ / 2, z))),
  ];
  const same = (a, b) => Math.abs(a - b) < 1e-3;

  // Nearest free cell to (x, z), given cells already taken ("cx,cz" keys).
  const nearestFree = (t, x, z, taken) => {
    const s = snap(t, x, z);
    if (!taken[s[0] / cell[0] + "," + s[1] / cell[1]]) return s;
    let best = null;
    for (let gz = 0; gz < ncz; gz++) for (let gx = 0; gx < ncx; gx++) {
      if (taken[gx + "," + gz]) continue;
      const d = Math.hypot(gx * cell[0] - x, gz * cell[1] - z);
      if (!best || d < best.d) best = { d, x: gx * cell[0], z: gz * cell[1] };
    }
    return best ? [best.x, best.z] : s;
  };
  const cellKey = (x, z) => Math.round(x / cell[0]) + "," + Math.round(z / cell[1]);

  const addFiles = (fileList) => {
    const files = Array.from(fileList || []);
    if (!files.length || !TI) return;
    setErr("");
    setPending((n) => n + files.length);
    files.forEach((f) => {
      TI.decodeFile(f).then((item) => {
        const key = "t" + (++seqRef.current), seq = seqRef.current;
        setTiles((cur) => {
          // Place in the first free cell (row-major), measured on the grid as it will be once
          // this tile exists (the first tile defines the cell).
          const c0 = cur.length ? cell : [item.sizeX, item.sizeZ];
          const nx = Math.max(1, Math.floor(world[0] / c0[0] + 1e-6)), nz = Math.max(1, Math.floor(world[1] / c0[1] + 1e-6));
          const used = {};
          cur.forEach((t) => { used[Math.round(t.x / c0[0]) + "," + Math.round(t.z / c0[1])] = true; });
          let spot = [0, 0];
          outer: for (let gz = 0; gz < nz; gz++) for (let gx = 0; gx < nx; gx++) {
            if (!used[gx + "," + gz]) { spot = [gx * c0[0], gz * c0[1]]; break outer; }
          }
          return cur.concat([{ key, seq, item, x: spot[0], z: spot[1] }]);
        });
        setSel(key);
      }).catch((e) => {
        setErr(`Couldn't read ${f.name}: ${(e && e.message) || e}`);
      }).finally(() => setPending((n) => n - 1));
    });
  };

  const toFront = (key) => setTiles((cur) => {
    const t = cur.find((x) => x.key === key);
    return t ? cur.filter((x) => x.key !== key).concat([t]) : cur;
  });
  const remove = (key) => {
    setTiles((cur) => cur.filter((t) => t.key !== key));
    if (sel === key) setSel(null);
  };

  const onDown = (t) => (e) => {
    if (e.button !== 0 || busy) return;
    e.preventDefault();
    setSel(t.key);
    toFront(t.key);
    setDrag({ key: t.key, sx: e.clientX, sy: e.clientY, ox: t.x, oz: t.z, nx: t.x, nz: t.z });
  };
  const dragRef = useRef(null);
  dragRef.current = drag;
  useEffect(() => {
    if (!drag) return;
    const move = (e) => setDrag((d) => d && Object.assign({}, d, {
      nx: d.ox + (e.clientX - d.sx) / k, nz: d.oz + (e.clientY - d.sy) / k,
    }));
    const up = () => {
      const d = dragRef.current;
      setDrag(null);
      if (!d) return;
      setTiles((cur) => {
        const t = cur.find((x) => x.key === d.key); if (!t) return cur;
        if (!grid) {
          const p = freeClamp(t, d.nx, d.nz);
          return cur.map((x) => (x.key === d.key ? Object.assign({}, x, { x: p[0], z: p[1] }) : x));
        }
        const p = snap(t, d.nx, d.nz);
        return cur.map((x) => {
          if (x.key === d.key) return Object.assign({}, x, { x: p[0], z: p[1] });
          if (same(x.x, p[0]) && same(x.z, p[1])) return Object.assign({}, x, { x: d.ox, z: d.oz });   // swap
          return x;
        });
      });
    };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
    return () => { window.removeEventListener("pointermove", move); window.removeEventListener("pointerup", up); };
  }, [drag && drag.key, grid, cell[0], cell[1]]);

  const toggleGrid = () => {
    if (grid) { setGrid(false); return; }
    setTiles((cur) => {
      const taken = {};
      return cur.map((t) => {
        const p = nearestFree(t, t.x, t.z, taken);
        taken[cellKey(p[0], p[1])] = true;
        return Object.assign({}, t, { x: p[0], z: p[1] });
      });
    });
    setGrid(true);
  };

  const allMetres = tiles.length > 0 && tiles.every((t) => t.item.metres);
  const rangeBad = !allMetres && !(white > black);
  const n = tiles.length;
  const doImport = () => {
    if (!TI || !n || busy || rangeBad) return;
    setBusy(true); setErr("");
    TI.commit(tiles.map((t) => ({ item: t.item, x: t.x, z: t.z })), { blackM: black, whiteM: white })
      .then(() => onClose())
      .catch((e) => { setBusy(false); setErr(t("Import failed: {reason}", { reason: (e && e.message) || e })); });
  };

  const pos = (t) => (drag && drag.key === t.key ? [drag.nx, drag.nz] : [t.x, t.z]);
  const dragT = drag && tiles.find((t) => t.key === drag.key);
  const target = dragT && grid ? snap(dragT, drag.nx, drag.nz) : null;
  const rows = tiles.slice().sort((a, b) => a.seq - b.seq);
  const hint = err || (pending ? tp("Reading {count} file…", "Reading {count} files…", pending)
    : busy ? t("Importing…") : !n ? "" : grid ? t("Drop on another to swap.") : t("Freeform — last clicked is on top."));

  const gridPath = [];
  if (grid) {
    for (let gx = 1; gx * cell[0] < world[0] - 1e-6; gx++) gridPath.push(`M${gx * cell[0] * k} 0V${H}`);
    for (let gz = 1; gz * cell[1] < world[1] - 1e-6; gz++) gridPath.push(`M0 ${gz * cell[1] * k}H${W}`);
  }

  return (
    <div className="scrim" onClick={() => !busy && onClose()}>
      <div className="modal timp" onClick={(e) => e.stopPropagation()}>
        <div className="mtitle">
          <span className="t" style={{ flex: "none", fontWeight: 500 }}>{t("Import terrain")}</span>
          <span className="timp-dim">{t("World · {w} × {h} m", { w: world[0], h: world[1] })}</span>
          <span style={{ flex: 1 }} />
          <button className="x" onClick={() => !busy && onClose()} aria-label={t("Close")}><I.Close /></button>
        </div>

        <div className="timp-bar">
          <button className="btn" onClick={() => fileRef.current && fileRef.current.click()} disabled={busy}>{t("+ Add files…")}</button>
          <span className="timp-dim">{t("raw · r16 · png · bmp · tif · exr")}</span>
          <input ref={fileRef} type="file" multiple accept={(TI && TI.ACCEPT) || ""} style={{ display: "none" }}
                 onChange={(e) => { addFiles(e.target.files); e.target.value = ""; }} />
          <label className="timp-grid">
            <span>{t("Fit to grid")}</span>
            <button className={grid ? "timp-sw" : "timp-sw off"} onClick={toggleGrid} aria-label={t("Fit to grid")} aria-pressed={grid} />
          </label>
        </div>

        <div className="timp-body">
          <svg width={TIMP_PX + 22} height={TIMP_PX + 22} viewBox={`-11 -11 ${TIMP_PX + 22} ${TIMP_PX + 22}`}
               role="img" aria-label={t("The world with imported terrain tiles you can drag")} className="timp-map">
            <rect x="-11" y="-11" width={TIMP_PX + 22} height={TIMP_PX + 22} className="timp-out" />
            <rect x="0" y="0" width={W} height={H} className="timp-world" />
            {grid && gridPath.length > 0 && <path d={gridPath.join("")} className="timp-gridline" />}
            {target && (
              <rect x={target[0] * k} y={target[1] * k} width={dragT.item.sizeX * k} height={dragT.item.sizeZ * k} className="timp-target" />
            )}
            {tiles.map((t) => {
              const p = pos(t), tw = t.item.sizeX * k, th = t.item.sizeZ * k, on = t.key === sel;
              const isDrag = drag && drag.key === t.key;
              return (
                <g key={t.key} transform={`translate(${p[0] * k} ${p[1] * k})`} onPointerDown={onDown(t)}
                   className={isDrag ? "timp-tile drag" : "timp-tile"} opacity={isDrag ? 0.9 : 1}>
                  <image href={t.item.preview} width={tw} height={th} preserveAspectRatio="none" />
                  {tw >= 48 && th >= 32 && (
                    <g>
                      <rect x="0" y={th - 20} width={tw} height="20" className="timp-label" />
                      <text x="6" y={th - 6} className="timp-name">{t.item.name}</text>
                    </g>
                  )}
                  <rect x="0.75" y="0.75" width={Math.max(0, tw - 1.5)} height={Math.max(0, th - 1.5)} fill="none"
                        className={on ? "timp-edge on" : "timp-edge"} />
                </g>
              );
            })}
          </svg>
          <div className="timp-side">
            <span className="timp-head">{t("Terrains · {count}", { count: n })}</span>
            <div className="timp-list">
              {rows.map((row) => (
                <div key={row.key} className={row.key === sel ? "timp-li on" : "timp-li"}
                     onClick={() => { setSel(row.key); toFront(row.key); }}
                     title={t("{file} · {w}×{h} · {sx} × {sz} m", { file: row.item.file, w: row.item.w, h: row.item.h, sx: Math.round(row.item.sizeX), sz: Math.round(row.item.sizeZ) })}>
                  <img src={row.item.preview} width="20" height="20" alt="" />
                  <span className="nm">{row.item.name}</span>
                  <button className="timp-trash" onClick={(e) => { e.stopPropagation(); remove(row.key); }}
                          aria-label={t("Remove {name}", { name: row.item.name })} disabled={busy}><I.Trash /></button>
                </div>
              ))}
              {!n && !pending && <span className="timp-empty">{t("No terrains yet. Add files to start.")}</span>}
            </div>
          </div>
        </div>

        <div className="timp-foot">
          {!allMetres && n > 0 && (
            <span className="timp-range">
              <label>{t("Black")} <input type="number" value={black} step="1" disabled={busy}
                                  onChange={(e) => setBlack(Number(e.target.value))} /> m</label>
              <label>{t("White")} <input type="number" value={white} step="1" disabled={busy}
                                  onChange={(e) => setWhite(Number(e.target.value))} /> m</label>
            </span>
          )}
          <span className={err ? "timp-hint err" : "timp-hint"}>{rangeBad ? t("White must be higher than Black.") : hint}</span>
          <button className="btn" onClick={onClose} disabled={busy}>{t("Cancel")}</button>
          <button className="btn primary" onClick={doImport} disabled={!n || busy || pending > 0 || rangeBad || !TI}>
            {busy ? t("Importing…") : `Import ${n} ${n === 1 ? "layer" : "layers"}`}
          </button>
        </div>
      </div>
    </div>
  );
}

// File → Export Heightmap…: the composited LOD-0 terrain (all layers) to a file. The world is
// sampled once on open (the slow part); format/size/range only re-encode. bridge.terrainExport.

function TerrainExportModal({ onClose }) {
  const { t } = useTranslation();
  const B = window.ALandEditor;
  const TX = B && B.terrainExport;
  const formats = (TX && TX.FORMATS) || {};
  const [format, setFormat] = useState("png16");
  const [size, setSize] = useState("native");
  const [range, setRange] = useState("fit");
  const [sample, setSample] = useState(null);
  const [prog, setProg] = useState(0);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");

  useEffect(() => {
    if (!TX) { setErr(t("Export isn't available.")); return; }
    let live = true;
    TX.sample((f) => live && setProg(f || 0))
      .then((s) => { if (!live) return; if (s) setSample(s); else setErr(t("Terrain isn't loaded yet.")); })
      .catch((e) => live && setErr(t("Couldn't read the terrain: {reason}", { reason: (e && e.message) || e })));
    return () => { live = false; };
  }, []);

  const F = formats[format] || {};
  const sizes = TX ? TX.sizes(format) : [];
  const sz = sizes.find((z) => z.id === size) || sizes[0];
  const black = sample && !F.metres ? (range === "encoding" ? sample.enc[0] : Math.floor(sample.lo)) : null;
  const white = sample && !F.metres ? (range === "encoding" ? sample.enc[1] : Math.max(black + 1, Math.ceil(sample.hi))) : null;
  const slClip = format === "sl-raw" && sample && (sample.lo < 0 || sample.hi > 508);

  const doExport = () => {
    if (!sample || busy) return;
    setBusy(true); setErr("");
    TX.build(sample, { format, size: sz && sz.id, range })
      .then((r) => {
        TX.download(r); onClose();
        if (window.ALandNotify) window.ALandNotify({ title: t("Heightmap exported"), detail: r.filename });
      })
      .catch((e) => { setBusy(false); setErr(t("Export failed: {reason}", { reason: (e && e.message) || e })); });
  };

  const pct = Math.round(prog * 100);
  const hint = err || (!sample ? t("Reading terrain… {pct}%", { pct })
    : slClip ? t("Heights below 0 m or above 508 m will clamp.")
    : black != null ? t("Black {black} m · White {white} m — enter these when you import.", { black, white })
    : t("Heights are written in metres."));

  return (
    <div className="scrim" onClick={() => !busy && onClose()}>
      <div className="modal" style={{ width: 380 }} onClick={(e) => e.stopPropagation()}>
        <div className="mtitle">
          <span className="t">{t("Export heightmap")}</span>
          <button className="x" onClick={() => !busy && onClose()} aria-label={t("Close")}><I.Close /></button>
        </div>
        <div className="mbody" style={{ padding: "16px 20px", display: "flex", flexDirection: "column", gap: 12 }}>
          <div className="field">
            <div className="lbl"><span>{t("Format")}</span></div>
            <select value={format} onChange={(e) => { setFormat(e.target.value); setSize("native"); }} disabled={busy} className="dd block">
              {Object.keys(formats).map((k) => <option key={k} value={k}>{formats[k].label}</option>)}
            </select>
          </div>
          <div className="field">
            <div className="lbl"><span>{t("Size")}</span></div>
            <select value={sz ? sz.id : ""} onChange={(e) => setSize(e.target.value)} disabled={busy || sizes.length < 2} className="dd block">
              {sizes.map((z) => <option key={z.id} value={z.id}>{z.label}</option>)}
            </select>
          </div>
          {!F.metres && (
            <div className="field">
              <div className="lbl"><span>{t("Height range")}</span></div>
              <select value={range} onChange={(e) => setRange(e.target.value)} disabled={busy} className="dd block">
                <option value="fit">{t("Fit to terrain")}{sample ? ` · ${Math.floor(sample.lo)} – ${Math.ceil(sample.hi)} m` : ""}</option>
                <option value="encoding">{t("World height range")}{sample ? ` · ${sample.enc[0]} – ${sample.enc[1]} m` : ""}</option>
              </select>
            </div>
          )}
          {!sample && !err && (
            <div className="bar"><div className="fill" style={{ width: pct + "%" }} /></div>
          )}
          <span className={err ? "timp-hint err" : "timp-hint"} style={{ whiteSpace: "normal", fontSize: 11 }}>{hint}</span>
          <div style={{ display: "flex", gap: 8, justifyContent: "flex-end", marginTop: 4 }}>
            <button className="btn" onClick={onClose} disabled={busy}>{t("Cancel")}</button>
            <button className="btn primary" onClick={doExport} disabled={!sample || busy}>
              {busy ? t("Writing…") : t("Export")}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}

// Smooth a single terrain layer — a whole-field relaxation recorded as a non-destructive,
// undoable delta op ON that layer. Width controls how far the smoothing reaches; Amount how
// strongly the surface eases toward smooth. Reuses the bake delta path (LOD-consistent).
function SmoothModal({ onClose }) {
  const { t } = useTranslation();
  const B = window.ALandEditor;
  const ready = !!(B && B.heightReady && B.heightReady());
  const active = (B && B.layers && B.layers.getActiveLayer) ? B.layers.getActiveLayer() : null;
  const okLayer = !!active && active.kind === "terrain" && !active.root;
  const native = (B && B.nativeBakeResolution) ? B.nativeBakeResolution() : 4096;
  const [res, setRes] = useState(1024);
  const [width, setWidth] = useState(6);       // box-blur passes → how WIDE the smoothing reaches
  const [amount, setAmount] = useState(60);    // % ease toward the smoothed surface
  const [busy, setBusy] = useState(false);
  const [prog, setProg] = useState(0);
  const [phase, setPhase] = useState("");

  const run = () => {
    if (!ready || !okLayer || !B.generateSmooth || busy) return;
    setBusy(true); setProg(0); setPhase("starting");
    B.generateSmooth(
      active.id,
      { resolution: res, passes: width, strength: amount / 100 },
      (frac, ph) => { setProg(frac || 0); if (ph) setPhase(ph); }
    ).then((id) => {
      setBusy(false);
      if (id) onClose();
      else console.warn("[a-faraway-land editor] smooth produced nothing");
    }).catch((err) => { setBusy(false); console.error("[a-faraway-land editor] smooth error:", err); });
  };

  const pct = Math.round(prog * 100);
  const showNative = native !== 512 && native !== 1024 && native !== 2048;

  return (
    <div className="scrim" onClick={() => !busy && onClose()}>
      <div className="modal" style={{ width: 360 }} onClick={(e) => e.stopPropagation()}>
        <div className="mtitle">
          <span className="t">{t("Smooth · {name}", { name: active ? active.name : t("Layer") })}</span>
          <button className="x" onClick={() => !busy && onClose()}><I.Close /></button>
        </div>
        <div className="mbody" style={{ padding: "16px 20px", display: "flex", flexDirection: "column", gap: 12 }}>
          <p style={{ margin: 0, fontSize: 12, color: "var(--text-faint)", lineHeight: 1.5 }}>{t("Relaxes the terrain toward a smoother surface, recorded as a non-destructive delta on this layer (undo to remove). Width is how far the smoothing spreads; Amount how strongly it pulls toward smooth.")}</p>
          {!ready && (
            <p style={{ margin: 0, fontSize: 12, color: "var(--warn, #c98a3a)" }}>{t("Terrain isn't streamed yet — pan/zoom to load tiles, then smooth.")}</p>
          )}
          {ready && !okLayer && (
            <p style={{ margin: 0, fontSize: 12, color: "var(--warn, #c98a3a)" }}>{t("Select a terrain layer to smooth.")}</p>
          )}
          <div className="field">
            <div className="lbl"><span>{t("Resolution")}</span></div>
            <select value={res} onChange={(e) => setRes(Number(e.target.value))} disabled={busy}
                    className="dd block">
              <option value={512}>{t("512² · fast")}</option>
              <option value={1024}>{t("1024² · balanced")}</option>
              <option value={2048}>{t("2048² · detailed")}</option>
              {showNative && (
                <option value={native}>{native > 2048 ? t("Native ({size}²) · full LOD-0 · slow", { size: native }) : t("Native ({size}²) · full LOD-0", { size: native })}</option>
              )}
            </select>
          </div>
          <Slider label="Width (reach)" value={width} min={1} max={32} unit="p" onChange={setWidth} />
          <Slider label="Amount"        value={amount} min={5} max={100} unit="%" onChange={setAmount} />
          {busy && (
            <div className="bb" style={{ padding: 0 }}>
              <div className="row" style={{ display: "flex", justifyContent: "space-between", fontSize: 12, marginBottom: 4 }}>
                <span>{t("Smoothing…")}</span><span className="v">{pct}%</span>
              </div>
              <div className="bar"><div className="fill" style={{ width: pct + "%" }} /></div>
            </div>
          )}
          <div style={{ display: "flex", gap: 8, justifyContent: "flex-end", marginTop: 4 }}>
            <button className="btn" onClick={onClose} disabled={busy}>{t("Cancel")}</button>
            <button className="btn primary" onClick={run} disabled={!ready || !okLayer || busy}>
              {busy ? t("Smoothing…") : t("Smooth layer")}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}

/* Shore bake — sculpt beaches + a shallow offshore shelf along the ACTUAL waterline
 * (wherever the current terrain crosses the sea level). Erosion-pattern one-shot:
 * B.generateShoreBake samples the composited terrain, computes the shoreline distance
 * field, and commits a new "Shore" layer (undo removes it; re-run after resculpting).
 * Needs a sea level — set in Project Properties; the modal shows the level
 * it will use and disables Apply when none exists. */
const SHORE_PRESETS = {
  // Ocean coast: wide sandy beach, long shallow surf shelf, broad seafloor silting.
  ocean: { beachWidth: 40, beachSlope: 3, shelfWidth: 120, shelfDepth: 10, silt: 35, siltReach: 60 },
  // Lake banks: narrower, steeper, quicker drop — lakes never read like the ocean.
  // Lakebeds silt harder (still water drops everything) at a finer feature size.
  lake:  { beachWidth: 12, beachSlope: 8, shelfWidth: 40,  shelfDepth: 6, silt: 45, siltReach: 40 },
};

function ShoreModal({ onClose }) {
  const { t } = useTranslation();
  const B = window.ALandEditor;
  const ready = !!(B && B.heightReady && B.heightReady());
  const native = (B && B.nativeBakeResolution) ? B.nativeBakeResolution() : 4096;
  const seaM = (B && B.getSeaLevel) ? B.getSeaLevel() : null;
  const lakes = (B && B.listLakeIntents) ? B.listLakeIntents() : [];
  const mats = (B && B.getMaterials) ? (B.getMaterials() || []) : [];
  const [beachMat, setBeachMat] = useState("");    // "" = terrain only, no texture layer
  const [wl, setWl] = useState("ocean");           // "ocean" | a lake intent id
  const lake = wl === "ocean" ? null : lakes.find(l => l.id === wl) || null;
  const kind = lake ? "lake" : "ocean";
  const levelM = lake ? lake.levelM : seaM;
  const hasLevel = levelM != null;
  const [res, setRes] = useState(Math.min(2048, native));
  const [beachWidth, setBeachWidth] = useState(SHORE_PRESETS.ocean.beachWidth);
  const [beachSlope, setBeachSlope] = useState(SHORE_PRESETS.ocean.beachSlope);
  const [shelfWidth, setShelfWidth] = useState(SHORE_PRESETS.ocean.shelfWidth);
  const [shelfDepth, setShelfDepth] = useState(SHORE_PRESETS.ocean.shelfDepth);
  const [silt, setSilt] = useState(SHORE_PRESETS.ocean.silt);
  const [siltReach, setSiltReach] = useState(SHORE_PRESETS.ocean.siltReach);
  const [feather, setFeather] = useState(40);
  const [busy, setBusy] = useState(false);
  const [prog, setProg] = useState(0);

  // Switching between ocean and a lake swaps in that kind's presets (still editable);
  // switching lake→lake keeps whatever the user dialed in.
  const pickWaterline = (v) => {
    const nextKind = v === "ocean" ? "ocean" : "lake";
    if (nextKind !== kind) {
      const p = SHORE_PRESETS[nextKind];
      setBeachWidth(p.beachWidth); setBeachSlope(p.beachSlope);
      setShelfWidth(p.shelfWidth); setShelfDepth(p.shelfDepth);
      setSilt(p.silt); setSiltReach(p.siltReach);
    }
    setWl(v);
  };

  const run = () => {
    if (!ready || !hasLevel || !B.generateShoreBake || busy) return;
    setBusy(true); setProg(0);
    B.generateShoreBake(
      { resolution: res, beachWidth, beachSlope, shelfWidth, shelfDepth, feather: feather / 100,
        silt: silt / 100, siltReach,
        materialId: beachMat || null,
        waterline: lake ? { kind: "lake", x: lake.x, z: lake.z, levelM: lake.levelM } : { kind: "ocean" } },
      (frac) => setProg(frac || 0)
    ).then((id) => {
      setBusy(false);
      if (id) onClose();
      else console.warn("[a-faraway-land editor] shore bake produced nothing (no shoreline at this waterline?)");
    }).catch((err) => { setBusy(false); console.error("[a-faraway-land editor] shore bake error:", err); });
  };

  const pct = Math.round(prog * 100);
  const showNative = native !== 512 && native !== 1024 && native !== 2048;

  return (
    <div className="scrim" onClick={() => !busy && onClose()}>
      <div className="modal" style={{ width: 360 }} onClick={(e) => e.stopPropagation()}>
        <div className="mtitle">
          <span className="t">{t("Shore bake")}</span>
          <button className="x" onClick={() => !busy && onClose()}><I.Close /></button>
        </div>
        {/* Waterline picker + six sliders outgrow short viewports — the body scrolls
            (title stays put) so the Bake button can't fall off the bottom. */}
        <div className="mbody" style={{ padding: "16px 20px", display: "flex", flexDirection: "column", gap: 12,
                                        maxHeight: "min(72vh, 620px)", overflowY: "auto" }}>
          <p style={{ margin: 0, fontSize: 12, color: "var(--text-faint)", lineHeight: 1.5 }}>{t("Sculpts the coastline wherever the terrain crosses the water: a beach easing up from the waterline, and a shallow shelf ramping down offshore before the drop. Lands as a new Shore layer (undo removes it; re-run after resculpting).")}</p>
          {!ready && (
            <p style={{ margin: 0, fontSize: 12, color: "var(--warn, #c98a3a)" }}>{t("Terrain isn't streamed yet — pan/zoom to load tiles first.")}</p>
          )}
          <div className="field">
              <div className="lbl"><span>{t("Waterline")}</span></div>
              <select value={wl} onChange={(e) => pickWaterline(e.target.value)} disabled={busy}
                      className="dd block">
                <option value="ocean">{seaM != null ? `Ocean · ${(+seaM).toFixed(1)} m` : t("Ocean · no sea level set")}</option>
                {lakes.map((l, i) => (
                  <option key={l.id} value={l.id}>
                    {`Lake ${i + 1} · ${(+l.levelM).toFixed(1)} m · (${Math.round(l.x)}, ${Math.round(l.z)})`}
                  </option>
                ))}
              </select>
          </div>
          {ready && !hasLevel && (
            <p style={{ margin: 0, fontSize: 12, color: "var(--warn, #c98a3a)" }}>{t("This project has no sea level — set one in Project Properties (or pick a lake).")}</p>
          )}
          <div className="field">
            <div className="lbl"><span>{t("Resolution")}</span></div>
            <select value={res} onChange={(e) => setRes(Number(e.target.value))} disabled={busy}
                    className="dd block">
              <option value={1024}>{t("1024² · fast")}</option>
              <option value={2048}>{t("2048² · detailed")}</option>
              {showNative && (
                <option value={native}>{native > 2048 ? t("Native ({size}²) · full LOD-0 · slow", { size: native }) : t("Native ({size}²) · full LOD-0", { size: native })}</option>
              )}
            </select>
          </div>
          {/* Beach material: paints the shore band (beach + wet shallows) with this
              material as its own texture layer, so the dressing follows the reshape —
              without it, whatever texture was there runs straight into the water. */}
          <div className="field">
            <div className="lbl"><span>{t("Beach material")}</span></div>
            <select value={beachMat} onChange={(e) => setBeachMat(e.target.value)} disabled={busy}
                    className="dd block">
              <option value="">{t("None · terrain only")}</option>
              {mats.map((m) => <option key={m.name} value={m.name}>{m.name}</option>)}
            </select>
          </div>
          <Slider label="Beach width"  value={beachWidth} min={3}  max={200} unit="m" onChange={setBeachWidth} />
          <Slider label="Beach slope"  value={beachSlope} min={1}  max={25}  unit="°" onChange={setBeachSlope} />
          <Slider label="Shelf width"  value={shelfWidth} min={5}  max={400} unit="m" onChange={setShelfWidth} />
          <Slider label="Shelf depth"  value={shelfDepth} min={1}  max={40}  unit="m" onChange={setShelfDepth} />
          {/* Seafloor silt: everything underwater eases toward a smoothed floor —
              hollows fill harder than peaks shave, so drowned terrain reads worn
              and sedimented instead of keeping its dry-land jaggedness. */}
          <Slider label="Seafloor silt"   value={silt}      min={0}  max={100} unit="%" onChange={setSilt} />
          <Slider label="Silt smoothing"  value={siltReach} min={10} max={300} unit="m" onChange={setSiltReach} />
          <Slider label="Softness"     value={feather}    min={5}  max={90}  unit="%" onChange={setFeather} />
          {busy && (
            <div className="bb" style={{ padding: 0 }}>
              <div className="row" style={{ display: "flex", justifyContent: "space-between", fontSize: 12, marginBottom: 4 }}>
                <span>{t("Shoring…")}</span><span className="v">{pct}%</span>
              </div>
              <div className="bar"><div className="fill" style={{ width: pct + "%" }} /></div>
            </div>
          )}
          <div style={{ display: "flex", gap: 8, justifyContent: "flex-end", marginTop: 4 }}>
            <button className="btn" onClick={onClose} disabled={busy}>{t("Cancel")}</button>
            <button className="btn primary" onClick={run} disabled={!ready || !hasLevel || busy}>
              {busy ? t("Shoring…") : t("Bake shore")}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}

// Saved insolation defaults (the modal's "Save" button) → the .aland manifest, so they
// survive an editor reload AND stay with the project. They were a global localStorage key,
// so a latitude saved in one world was inherited by every world opened after it.
// Read returns null when absent, matching the previous contract.
function readSavedInsolation() {
  const B = window.ALandEditor;
  const s = B && B.projectSettings ? B.projectSettings("insolation") : null;
  return s && Object.keys(s).length ? s : null;
}
function writeSavedInsolation(s) {
  const B = window.ALandEditor;
  if (B && B.setProjectSettings) B.setProjectSettings("insolation", s);
}

/* Insolation bake — accumulate real, shadow-cast solar exposure over the live composited
 * terrain for a chosen place + day, parked as a single-state field (B.getInsolationField())
 * that the `insolation` texture mask samples. Drives ALandEditor.generateInsolationField; the
 * heavy sun-track + horizon march + accumulation run in a Web Worker, so progress is real and
 * the editor stays responsive. See the insolation roadmap: authoring-time DRIVER, ships nothing
 * new to the runtime — it just shadows whatever `insolation`-masked material you've painted. */
// Insolation SETTINGS dialog. It does NOT bake — baking is the Bake/Rebake button on the
// insolation mask in the layer panel (which runs whatever was last Saved here). This is just
// the recipe editor: adjust, Save (persists as default + becomes the recipe the panel bakes).
function InsolationModal({ onClose }) {
  const { t } = useTranslation();
  const B = window.ALandEditor;
  const native = (B && B.nativeBakeResolution) ? B.nativeBakeResolution() : 4096;
  // Settings persistence, two tiers: the session DRAFT (auto-saved on every change, survives
  // close/reopen) and an explicit SAVE to localStorage (survives an editor RELOAD as the default).
  // Seed priority: session draft → saved default → last baked params → built-in default.
  const seed = (B && B.getInsolationParams()) || { lat: 45, lon: 0, year: new Date().getUTCFullYear() };
  const saved = readSavedInsolation();
  const d0 = Object.assign({}, saved || {}, (B && B.getInsolationDraft()) || {});
  const pick = (k, fb) => (d0[k] != null ? d0[k] : fb);
  const [lat, setLat] = useState(pick("lat", seed.lat != null ? seed.lat : 45));
  const [lon, setLon] = useState(pick("lon", seed.lon != null ? seed.lon : 0));
  const [doy, setDoy] = useState(pick("doy", 172)); // CENTRE day-of-year; 172 ≈ June 21
  const [spread, setSpread] = useState(pick("spread", 5)); // Gaussian σ in days — averages ±2σ
  const [maxDays, setMaxDays] = useState(pick("maxDays", 31)); // day-sample budget for wide windows
  const [res, setRes] = useState(pick("res", 1024));
  const [azimuths, setAzimuths] = useState(pick("azimuths", 24)); // horizon shadow directions
  const [step, setStep] = useState(pick("step", 15)); // minutes between sun samples across each day

  // Mirror every setting back to the persisted draft as it changes, so it survives unmount.
  useEffect(() => {
    if (B) B.setInsolationDraft({ lat, lon, doy, spread, maxDays, res, azimuths, step });
  }, [lat, lon, doy, spread, maxDays, res, azimuths, step]);

  const year = seed.year || new Date().getUTCFullYear();
  // Day-of-year → a UTC calendar date (the bake integrates that whole day, dawn→dusk).
  const dayDate = new Date(Date.UTC(year, 0, 1) + (doy - 1) * 86400000);
  const pad = (x) => String(x).padStart(2, "0");
  const ymd = `${dayDate.getUTCFullYear()}-${pad(dayDate.getUTCMonth() + 1)}-${pad(dayDate.getUTCDate())}`;
  const dateLabel = dayDate.toLocaleDateString(intlLocale(), { month: "short", day: "numeric", timeZone: "UTC" });

  // Save = persist as the default (survives reload) AND set the recipe the panel's Bake/Rebake
  // runs, in generateInsolationField's input shape (doy → date). Then close.
  const saveDefaults = () => {
    const s = { lat, lon, doy, spread, maxDays, res, azimuths, step };
    writeSavedInsolation(s);
    if (B) {
      B.setInsolationDraft(s);
      B.setInsolationRecipe({ lat, lon, year, date: ymd, spreadDays: spread, maxDays,
        resolution: res, azimuths, stepMinutes: step, metric: "minutes" });
    }
    onClose();
  };

  const showNative = native !== 512 && native !== 1024 && native !== 2048;

  return (
    <div className="scrim" onClick={onClose}>
      <div className="modal" style={{ width: 420, maxHeight: "88vh", display: "flex", flexDirection: "column" }}
           onClick={(e) => e.stopPropagation()}>
        <div className="mtitle">
          <span className="t">{t("Insolation · Settings")}</span>
          <button className="x" onClick={onClose}><I.Close /></button>
        </div>
        <div className="mbody" style={{ padding: "16px 20px", display: "flex", flexDirection: "column", gap: 12, minHeight: 0, overflow: "hidden" }}>
          {/* Scrollable field area so the pinned Cancel/Save row is always reachable, however
              many sliders this grows to. Extra right padding keeps the scrollbar off the sliders. */}
          <div style={{ display: "flex", flexDirection: "column", gap: 12, overflowY: "auto", minHeight: 0, paddingRight: 10 }}>
            <p style={{ margin: 0, fontSize: 12, color: "var(--text-faint)", lineHeight: 1.5 }}>
              {rich("Sets how <b>minutes of direct sun</b> are baked — true sun positions (A-Starry-Sky) across a Gaussian window of days around the centre date, with ridge cast-shadows. Spread averages the season; a low sun (winter / high latitude) rakes the longest shadows into eroded gullies. <b>Save</b>, then Bake from the insolation mask in the layer panel.")}
            </p>
            <Slider label="Latitude"  value={lat} min={-90}  max={90}  unit="°" onChange={setLat} />
            <Slider label="Longitude" value={lon} min={-180} max={180} unit="°" onChange={setLon} />
            <div>
              <Slider label="Centre day" value={doy} min={1} max={365} onChange={setDoy} />
              <div style={{ fontSize: 11, color: "var(--text-faint)", marginTop: 2, textAlign: "right" }}>{dateLabel}</div>
            </div>
            <Slider label="Season spread" value={spread} min={0} max={182} unit=" σd" onChange={setSpread} />
            <Slider label="Day samples" value={maxDays} min={1} max={90} onChange={setMaxDays} />
            <div className="field">
              <div className="lbl"><span>{t("Resolution")}</span></div>
              <select value={res} onChange={(e) => setRes(Number(e.target.value))}
                      className="dd block">
                <option value={512}>{t("512² · fast")}</option>
                <option value={1024}>{t("1024² · balanced")}</option>
                <option value={2048}>{t("2048² · detailed")}</option>
                {showNative && (
                  <option value={native}>{native > 2048 ? t("Native ({size}²) · full LOD-0 · slow", { size: native }) : t("Native ({size}²) · full LOD-0", { size: native })}</option>
                )}
              </select>
            </div>
            <Slider label="Shadow detail" value={azimuths} min={8} max={48} unit=" dir" onChange={setAzimuths} />
            <div>
              <Slider label="Time step" value={step} min={1} max={60} unit="m" onChange={setStep} />
              <div style={{ fontSize: 11, color: "var(--text-faint)", marginTop: 2, textAlign: "right" }}>
                {t("{count} sun samples/day · randomized within each step", { count: Math.floor(1440 / step) })}
              </div>
            </div>
          </div>
          <div style={{ display: "flex", gap: 8, justifyContent: "flex-end", marginTop: 4, flex: "0 0 auto" }}>
            <button className="btn" onClick={onClose}>{t("Cancel")}</button>
            <button className="btn primary" onClick={saveDefaults}
                    title={t("Save these settings as the default (persists across editor reloads). Bake from the layer's insolation mask.")}>{t("Save")}</button>
          </div>
        </div>
      </div>
    </div>
  );
}

export { AssetBrowseModal, CompilePopover, ErosionModal, ImportModal, InsolationModal, RoadFixButton, ShoreModal, SmoothModal, TerrainExportModal, TerrainImportModal, UndoLimitModal };
