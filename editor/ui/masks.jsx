// masks.jsx — saved, reusable masks: the MASKS CHUNK of the Layers panel, its properties
// pane, and the mask slot on a layer/folder.
//
// A mask is a whole-world black→white grid built from its own op log (B.masks): generator
// steps (noise, or live height/slope/… reads of the ground) combined in with Add/Subtract/…,
// then painted on top. Masks live in their own section of the Layers panel; selecting one
// (B.maskEdit) arms the Masks tools and shows it in RED on the ground — red = painted = where
// the layers using it come through. Layers and folders LINK a mask (layer.maskRef), so
// repainting it updates every user; "Make unique" forks a private copy for one layer.
//
// Loaded after rightpanel.jsx (reuses MaskEditor / Slider / InfoTip / EditableName as globals).

// Re-render whenever the mask library changes (contents, names, links).
import React, { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { I } from "./icons.jsx";
import { tn, tp } from "./i18n.js";
import { InfoTip, Seg, Slider } from "./leftrail.jsx";
import { EditableName, MaskEditor } from "./rightpanel.jsx";

function useMaskLib() {
  const B = window.ALandEditor;
  const [, force] = React.useReducer((x) => x + 1, 0);
  useEffect(() => {
    window.addEventListener("aland:mask-edit", force);
    const off = (B && B.masks && B.masks.subscribe) ? B.masks.subscribe(force) : null;
    return () => { window.removeEventListener("aland:mask-edit", force); if (off) off(); };
  }, []);
  return B && B.masks;
}

// A mask's greyscale thumbnail. `rev` re-draws it when the mask changes.
function MaskThumb({ maskId, size = 40, rev, onClick, title, ring }) {
  const ref = useRef(null);
  const B = window.ALandEditor;
  useEffect(() => {
    const c = ref.current;
    if (!c || !B || !B.masks || !maskId) return;
    const N = 64, px = B.masks.thumbnail(maskId, N);
    c.width = N; c.height = N;
    c.getContext("2d").putImageData(new ImageData(px, N, N), 0, 0);
  }, [maskId, rev]);
  return (
    <canvas ref={ref} onClick={onClick} title={title}
            style={{ width: size, height: size, flex: "0 0 auto", borderRadius: 2, imageRendering: "auto",
                     cursor: onClick ? "pointer" : "default", background: "#000",
                     border: "1px solid " + (ring ? "var(--accent)" : "var(--border)"),
                     boxShadow: ring ? "0 0 0 1px var(--accent)" : "none" }} />
  );
}

const MASK_GEN_ITEMS = [
  { type: "noise",      label: tn("Noise") },
  { type: "height",     label: tn("Height") },
  { type: "slope",      label: tn("Slope") },
  { type: "aspect",     label: tn("Aspect") },
  { type: "curvature",  label: tn("Curvature") },
  { type: "insolation", label: tn("Insolation") },
  { type: "wind",       label: tn("Wind exposure") },
  { type: "shoreline",  label: tn("Shoreline") },
  { type: "water",      label: tn("Below water") },
  { type: "fill",       label: tn("Solid fill") },
];
const MASK_COMBINES = [
  { value: "add", label: tn("Add") }, { value: "sub", label: tn("Sub"), title: tn("Subtract") },
  { value: "mul", label: tn("Mul"), title: tn("Multiply") }, { value: "max", label: tn("Max") },
  { value: "min", label: tn("Min") }, { value: "set", label: tn("Set"), title: tn("Replace") },
];

// NoiseField.TYPES are ids; the picker capitalises them and runs the result through t(), so the
// words are listed here for the key extractor.
const NOISE_TYPE_NAMES = [tn("Dunes"), tn("Hills"), tn("Mountains"), tn("Mesas"), tn("Canyons"), tn("Karst"),
  tn("Badlands"), tn("Glacial"), tn("Volcanic"), tn("Terraces"), tn("Strato")];

function maskGenDefaults(type) {
  const L = window.ALand.runtime.layers;
  if (type === "noise") {
    const NF = window.ALand.runtime.terrain && window.ALand.runtime.terrain.NoiseField;
    return { type: "hills", seed: ((Math.random() * 0x7fffffff) | 0) || 1, params: NF ? NF.defaults("hills") : {} };
  }
  if (type === "fill") return { value: 1 };
  return L.maskDefaults(type);
}

// "+ Generate" — a small menu of generator kinds. Shift-click = Subtract (the alternate action).
function MaskGenMenu({ maskId, onDone }) {
  const { t } = useTranslation();
  const B = window.ALandEditor;
  const [open, setOpen] = useState(false);
  const [err, setErr] = useState(null);
  const add = (type, e) => {
    const combine = e.shiftKey ? "sub" : (type === "fill" ? "set" : "add");
    const op = B.masks.addGenerator(maskId, { type, params: maskGenDefaults(type) }, { combine });
    setOpen(false);
    if (op) { setErr(null); onDone && onDone(op.payload.genUid); }
  };
  return (
    <div style={{ position: "relative", padding: "2px 8px" }}>
      <button className="btn" style={{ width: "100%", minHeight: 22, fontSize: 10.5 }} onClick={() => setOpen(!open)}>{t("+ Generate")}</button>
      {err && <div style={{ fontSize: 9.5, color: "#e8b04a", padding: "3px 0" }}>{err}</div>}
      {open && (
        <div style={{ position: "absolute", left: 8, right: 8, top: 26, zIndex: 50, background: "var(--bg-panel)",
                      border: "1px solid var(--border)", borderRadius: 3, boxShadow: "var(--shadow-pop)", padding: 3 }}
             onMouseLeave={() => setOpen(false)}>
          {MASK_GEN_ITEMS.map(g => (
            <div key={g.type} className="menu-item" onClick={(e) => add(g.type, e)}
                 style={{ padding: "4px 8px", fontSize: 11, cursor: "pointer", borderRadius: 2 }}
                 onMouseEnter={(e) => (e.currentTarget.style.background = "var(--bg-hover)")}
                 onMouseLeave={(e) => (e.currentTarget.style.background = "transparent")}>{t(g.label)}</div>
          ))}
        </div>
      )}
    </div>
  );
}

// One generator step's controls. Edits are DEBOUNCED into one superseding op: every edit
// refolds the mask's users, so a slider drag must not file 60 of them.
function MaskGenEditor({ maskId, op }) {
  const { t } = useTranslation();
  const B = window.ALandEditor;
  const p = op.payload, type = p.gen.type;
  const [draft, setDraft] = useState(null);
  const timer = useRef(null);
  const cur = draft || p;
  const push = (patch) => {
    const next = { ...cur, ...patch, gen: patch.gen ? { ...cur.gen, ...patch.gen } : cur.gen };
    setDraft(next);
    clearTimeout(timer.current);
    timer.current = setTimeout(() => {
      const out = {};
      ["combine", "amount", "invert", "levels"].forEach(k => { if (next[k] !== p[k]) out[k] = next[k]; });
      if (JSON.stringify(next.gen) !== JSON.stringify(p.gen)) out.gen = next.gen;
      if (Object.keys(out).length) B.masks.updateGenerator(maskId, p.genUid, out);
      setDraft(null);
    }, 280);
  };
  useEffect(() => () => clearTimeout(timer.current), []);
  const NF = window.ALand.runtime.terrain && window.ALand.runtime.terrain.NoiseField;
  const gp = cur.gen.params || {};
  const levels = cur.levels || [0, 1];
  return (
    <div className="mask-gen-ed" style={{ paddingBottom: 4 }}>
      <Seg label="Combine" options={MASK_COMBINES} value={cur.combine} onChange={(v) => push({ combine: v })} />
      <Slider label="Amount" value={Math.round((cur.amount != null ? cur.amount : 1) * 100)} min={0} max={100} unit="%"
              onChange={(v) => push({ amount: v / 100 })} />
      <Slider label="Black point" value={Math.round(levels[0] * 100)} min={0} max={100} unit="%"
              onChange={(v) => push({ levels: [Math.min(v / 100, levels[1]), levels[1]] })} />
      <Slider label="White point" value={Math.round(levels[1] * 100)} min={0} max={100} unit="%"
              onChange={(v) => push({ levels: [levels[0], Math.max(v / 100, levels[0])] })} />
      <div style={{ padding: "0 8px" }}>
        <button type="button" className={`btn sm ${cur.invert ? "on" : ""}`} style={{ width: "100%", justifyContent: "center" }}
                onClick={() => push({ invert: !cur.invert })}>{t("Invert")}</button>
      </div>
      {type === "noise" && NF && (
        <>
          <div className="mask-editor" style={{ borderBottom: 0, paddingBottom: 0 }}>
            <div className="mask-head">
              <select className="mask-type" value={gp.type || "hills"}
                      onChange={(e) => push({ gen: { params: { ...gp, type: e.target.value, params: NF.defaults(e.target.value) } } })}>
                {NF.TYPES.map(ty => <option key={ty} value={ty}>{t(ty.charAt(0).toUpperCase() + ty.slice(1))}</option>)}
              </select>
              <button className="btn" style={{ minHeight: 22, fontSize: 10 }} title={t("New random seed")}
                      onClick={() => push({ gen: { params: { ...gp, seed: ((Math.random() * 0x7fffffff) | 0) || 1 } } })}>{t("Reseed")}</button>
            </div>
          </div>
          <Slider label="Scale" value={Math.round((gp.params && gp.params.scale) || 300)} min={10} max={4000} unit=" m" log
                  onChange={(v) => push({ gen: { params: { ...gp, params: { ...(gp.params || {}), scale: v } } } })} />
        </>
      )}
      {type === "fill" && (
        <Slider label="Value" value={Math.round((gp.value != null ? gp.value : 1) * 100)} min={0} max={100} unit="%"
                onChange={(v) => push({ gen: { params: { value: v / 100 } } })} />
      )}
      {B.masks.isTerrainGen(type) && (
        <>
          <MaskEditor spec={{ ...gp, type }}
                      onChange={(patch) => {
                        if (patch.type && patch.type !== type) {
                          if (patch.type === "none") return;
                          push({ gen: { type: patch.type, params: window.ALand.runtime.layers.maskDefaults(patch.type) } });
                        } else push({ gen: { params: { ...gp, ...patch } } });
                      }} />
        </>
      )}
    </div>
  );
}

// The ordered steps of a mask: generator rows (expandable) and runs of paint.
function MaskSteps({ maskId, rev }) {
  const { t } = useTranslation();
  const B = window.ALandEditor;
  const [openUid, setOpenUid] = useState(null);
  const steps = B.masks.steps(maskId);
  const L = window.ALand.runtime.layers;
  return (
    <div className="mask-steps" style={{ display: "flex", flexDirection: "column", gap: 1, padding: "2px 0" }}>
      {steps.map((s, i) => {
        if (s.kind === "paint") {
          return (
            <div key={"p" + i} className="mask-step" style={stepRow}>
              <span style={{ flex: 1 }}>{t("Painted")} · {tp("{count} stroke", "{count} strokes", s.count)}</span>
              <button className="iconbtn" title={t("Delete these strokes")}
                      onClick={() => s.ops.slice().reverse().forEach(o => B.masks.deleteOp(o.action))}><I.Trash /></button>
            </div>
          );
        }
        const uid = s.op.payload.genUid, isOpen = openUid === uid;
        return (
          <div key={uid}>
            <div className="mask-step" style={{ ...stepRow, background: isOpen ? "var(--bg-hover)" : undefined }}>
              <span className="chev" style={{ cursor: "pointer", transform: isOpen ? "rotate(0)" : "rotate(-90deg)", display: "grid" }}
                    onClick={() => setOpenUid(isOpen ? null : uid)}><I.Chev /></span>
              <span style={{ flex: 1, cursor: "pointer" }} onClick={() => setOpenUid(isOpen ? null : uid)}>{t(L.opLabel(s.op).replace(/^Generate · /, ""))}</span>
              <button className="iconbtn" title={t("Remove this step")} onClick={() => B.masks.removeGenerator(maskId, uid)}><I.Trash /></button>
            </div>
            {isOpen && <MaskGenEditor key={s.op.action} maskId={maskId} op={s.op} />}
          </div>
        );
      })}
      {!steps.length && <div style={{ fontSize: 10, color: "var(--text-faint)", padding: "2px 8px" }}>{t("Empty")}</div>}
    </div>
  );
}
const stepRow = { display: "flex", alignItems: "center", gap: 4, height: 22, padding: "0 4px 0 8px", fontSize: 10.5, color: "var(--text-dim)" };

// The selected mask's id (Layers panel → Masks), or null.
function selectedMaskId() {
  const B = window.ALandEditor;
  const c = B && B.maskEdit && B.maskEdit.current();
  return c ? c.maskId : null;
}
// Is the Masks ROOT row selected (the Masks chunk active, no mask picked)?
function masksRootSelected() {
  const B = window.ALandEditor;
  const c = B && B.maskEdit && B.maskEdit.current();
  return !!(c && !c.maskId);
}

// The PAINTED mask slot of a layer or folder: which saved mask it links, invert/amount and the
// link count. The mask's own content (steps, painting) lives on the mask — "Edit" selects it.
function MaskSlot({ layer }) {
  const { t } = useTranslation();
  const B = window.ALandEditor;
  const M = useMaskLib();
  const A = B && B.layers;
  if (!M || !A || !layer) return null;
  const ref = layer.maskRef;
  const list = M.list();
  const mask = ref ? M.get(ref.id) : null;
  const users = mask ? M.users(mask.id).length : 0;
  const edit = (id) => { if (B.maskEdit) B.maskEdit.enter(id); };

  const pick = (v) => {
    if (v === "__none") { M.assign(layer.id, null); return; }
    if (v === "__black" || v === "__white") {
      const m = M.createFor(layer.id, { name: layer.name + " mask", base: v === "__white" ? 1 : 0 });
      if (m) edit(m.id);     // a new mask is for painting: go straight to it
      return;
    }
    M.assign(layer.id, v);
  };

  return (
    <div className={`mask-editor ${mask ? "on" : ""}`}>
      <div className="mask-head">
        {mask && <MaskThumb maskId={mask.id} size={30} rev={M.rev()} onClick={() => edit(mask.id)} title={t("Edit this mask")} />}
        <select className="mask-type" value={mask ? mask.id : "__none"} onChange={(e) => pick(e.target.value)}>
          <option value="__none">{t("None")}</option>
          {list.map(m => <option key={m.id} value={m.id}>{m.name}</option>)}
          <option value="__black">{t("New mask (black)")}</option>
          <option value="__white">{t("New mask (white)")}</option>
        </select>
        {mask && (
          <label className="mask-inv" title={t("Use the mask inverted")}>
            <input type="checkbox" checked={!!ref.invert} onChange={(e) => A.setMaskRef(layer.id, { invert: e.target.checked })} />
            <span>{t("Invert")}</span>
          </label>
        )}
        <InfoTip>{t("A mask from the Masks section of the Layers panel. White (red on the ground) lets this layer or folder through; black hides it. One mask can serve many layers. Edit selects it to paint it or change its steps.")}</InfoTip>
      </div>
      {mask && (
        <>
          <Slider label="Amount" value={Math.round(ref.amount * 100)} min={0} max={100} unit="%"
                  onChange={(v) => A.setMaskRef(layer.id, { amount: v / 100 })} />
          <div style={{ display: "flex", gap: 4, padding: "0 8px", alignItems: "center" }}>
            <span style={{ fontSize: 9.5, color: users > 1 ? "var(--accent-text)" : "var(--text-faint)", fontFamily: "var(--font-mono)" }}
                  title={t("How many layers and folders use this mask")}>{t("linked ×{count}", { count: users })}</span>
            <span style={{ flex: 1 }} />
            {users > 1 && <button className="btn" style={{ minHeight: 20, fontSize: 10 }} title={t("Give this layer its own copy")}
                                  onClick={() => M.makeUnique(layer.id)}>{t("Make unique")}</button>}
            <button className="btn" style={{ minHeight: 20, fontSize: 10 }} onClick={() => edit(mask.id)}>{t("Edit")}</button>
          </div>
        </>
      )}
      {ref && !mask && <div style={{ fontSize: 10, color: "#e8b04a", padding: "0 8px" }}>{t("Linked mask is missing — pick another.")}</div>}
    </div>
  );
}

// ── The Masks chunk in the Layers panel ──────────────────────────────────────────────────────
// A root row (always last, like a chunk root: fixed icon, locked name, not deletable), the
// library's folders under it, and one row per mask. Clicking the root selects the Masks chunk
// (the toolbar's + and folder buttons then make masks / mask folders); clicking a mask SELECTS
// it (mask edit); clicking it again, or any layer row, leaves. Folders only organise — a mask
// is the same thing wherever it is filed. Drag a mask's thumbnail onto a folder (or the root)
// to file it. Collapse state is a per-viewer convenience → localStorage.
const MASKS_FOLD_KEY = "aland.masksFold";
function masksFold() { try { return JSON.parse(localStorage.getItem(MASKS_FOLD_KEY) || "{}") || {}; } catch (e) { return {}; } }

function MaskStackRows({ pickerOnly }) {
  const { t } = useTranslation();
  const B = window.ALandEditor;
  const M = useMaskLib();
  const [fold, setFold] = useState(masksFold);
  const drag = useRef(null);
  if (!M) return null;
  const toggle = (k) => setFold(f => {
    const next = { ...f, [k]: !f[k] };
    try { localStorage.setItem(MASKS_FOLD_KEY, JSON.stringify(next)); } catch (e) {}
    return next;
  });
  const sel = selectedMaskId();
  const rootSel = masksRootSelected();
  const masks = M.list(), folders = M.folders();
  const select = (id) => { if (!B.maskEdit) return; if (sel === id) B.maskEdit.exit(); else B.maskEdit.enter(id); };
  const del = (m) => {
    const users = M.users(m.id);
    if (users.length && !confirm(tp("Delete \"{name}\"? {count} layer will lose this mask.", "Delete \"{name}\"? {count} layers will lose this mask.", users.length, { name: m.name }))) return;
    M.remove(m.id);
  };
  const fileInto = (folder) => { if (drag.current) M.update(drag.current, { folder: folder || null }); drag.current = null; };

  const maskRow = (m, depth) => (
    <div key={m.id} className={`stack-node is-layer ${sel === m.id ? "active" : ""}`} style={{ paddingLeft: 6 + depth * 14 }}
         onClick={() => select(m.id)}>
      <span className="vis" style={{ visibility: "hidden" }}><I.Eye /></span>
      <span className="handle" draggable={!pickerOnly} title={pickerOnly ? undefined : t("Drag onto a folder to file it")}
            onDragStart={(e) => { e.stopPropagation(); drag.current = m.id; }}>
        <MaskThumb maskId={m.id} size={22} rev={M.rev()} />
      </span>
      <div className="meta">
        <div className="name"><EditableName value={m.name} active={sel === m.id} onCommit={(n) => M.rename(m.id, n)} /></div>
        <div className="kind">{t("mask · ×{count} linked", { count: M.users(m.id).length })}</div>
      </div>
      {!pickerOnly && <button className="row-del" title={t("Delete mask")} onClick={(e) => { e.stopPropagation(); del(m); }}><I.Trash /></button>}
    </div>
  );

  return (
    <>
      <div className={`stack-node is-group is-root ${rootSel ? "active" : ""}`} style={{ paddingLeft: 6 }}
           onClick={() => { if (B.maskEdit) B.maskEdit.enterRoot(); }}
           onDragOver={(e) => e.preventDefault()} onDrop={(e) => { e.preventDefault(); fileInto(null); }}>
        <span className="chev" onClick={(e) => { e.stopPropagation(); toggle("root"); }}
              style={{ transform: fold.root ? "rotate(-90deg)" : "rotate(0)" }}><I.Chev /></span>
        <span className="handle"><I.Mask /></span>
        <div className="meta"><div className="name"><span className="name-text locked">{t("Masks")}</span></div></div>
      </div>
      {!fold.root && <>
        {folders.map(f => (
          <React.Fragment key={f.id}>
            <div className="stack-node is-group" style={{ paddingLeft: 20 }}
                 onClick={() => toggle(f.id)} title={t("Folders only organise masks")}

                 onDragOver={(e) => e.preventDefault()} onDrop={(e) => { e.preventDefault(); fileInto(f.id); }}>
              <span className="chev" style={{ transform: fold[f.id] ? "rotate(-90deg)" : "rotate(0)" }}><I.Chev /></span>
              <span className="handle"><I.Folder /></span>
              <div className="meta"><div className="name">
                {pickerOnly ? <span className="name-text">{f.name}</span>
                            : <EditableName value={f.name} active={false} onCommit={(n) => M.renameFolder(f.id, n)} />}
              </div></div>
              {!pickerOnly && <button className="row-del" title={t("Delete folder (keeps its masks)")}
                                      onClick={(e) => { e.stopPropagation(); M.deleteFolder(f.id); }}><I.Trash /></button>}
            </div>
            {!fold[f.id] && masks.filter(m => m.folder === f.id).map(m => maskRow(m, 2))}
          </React.Fragment>
        ))}
        {masks.filter(m => !m.folder || !folders.some(f => f.id === m.folder)).map(m => maskRow(m, 1))}
        {!masks.length && (
          <div style={{ fontSize: 10, color: "var(--text-faint)", padding: "4px 8px 6px 34px" }}>
            {t("No masks yet.")}
          </div>
        )}
      </>}
    </>
  );
}

// ── The selected mask's properties ──────────────────────────────────────────────────────────
// [id, label, body] sections for the Layers panel's properties pane.
function maskPropSections(maskId) {
  return [
    ["maskInfo", tn("Mask"), <MaskInfo maskId={maskId} />],
    ["maskSteps", tn("Steps"), <MaskStepsBody maskId={maskId} />],
  ];
}

function MaskInfo({ maskId }) {
  const { t } = useTranslation();
  const B = window.ALandEditor;
  const M = useMaskLib();
  const m = M && M.get(maskId);
  if (!m) return null;
  const users = M.users(m.id);
  const A = B.layers;
  return (
    <div className="mask-editor on" style={{ display: "flex", flexDirection: "column", gap: 6 }}>
      <div style={{ display: "flex", flexWrap: "wrap", gap: 4, alignItems: "center" }}>
        <button className="btn sm" style={{ flex: "1 1 auto", justifyContent: "center" }}
                onClick={() => { const d = M.duplicate(m.id); if (d && B.maskEdit) B.maskEdit.enter(d.id); }}>{t("Duplicate")}</button>
        <button className="btn sm" style={{ flex: "1 1 auto", justifyContent: "center" }}
                onClick={() => B.maskEdit && B.maskEdit.exit()}>{t("Done")}</button>
        <InfoTip>{t("Paint it with the Masks tools: white (red on the ground) lets the layers using it through, black hides them. Steps build it up from generators first; painting lands on top. Link it from a layer's Painted mask. Esc or picking a layer finishes.")}</InfoTip>
      </div>
      <div style={{ fontSize: 10, color: "var(--text-dim)", textTransform: "uppercase", letterSpacing: ".06em" }}>
        {users.length ? t("Used by · {count}", { count: users.length }) : t("Not used by any layer")}
      </div>
      {users.length > 0 && (
        <div style={{ maxHeight: 96, overflowY: "auto", border: "1px solid var(--border-soft)", borderRadius: 2,
                      background: "var(--bg-app)", padding: "2px 0" }}>
          {users.map(u => (
            <div key={u.id} className="mask-user" title={t("Select this layer")} onClick={() => A && A.select && A.select(u.id)}
                 style={{ fontSize: 10.5, color: "var(--accent-text)", cursor: "pointer", padding: "2px 8px",
                          overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{u.name}</div>
          ))}
        </div>
      )}
    </div>
  );
}

function MaskStepsBody({ maskId }) {
  const M = useMaskLib();
  if (!M || !M.get(maskId)) return null;
  return (
    <>
      <MaskSteps maskId={maskId} rev={M.rev()} />
      <MaskGenMenu maskId={maskId} />
    </>
  );
}

export { MaskSlot, MaskStackRows, maskPropSections, masksRootSelected, selectedMaskId, useMaskLib };
