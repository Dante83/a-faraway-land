/* a-land — main shell */

import React, { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { layerName } from "./i18n.js";
import { AmbienceLibraryModal } from "./ambience.jsx";
import { AboutModal, DocumentationModal } from "./helpdocs.jsx";
import { HistoryPanel } from "./historypanel.jsx";
import { I } from "./icons.jsx";
import { LeftRail, MODES, TOOL_OPTS, WORLD_TOOLS } from "./leftrail.jsx";
import { MenuBar } from "./menubar.jsx";
import { AssetBrowseModal, CompilePopover, ErosionModal, ImportModal, InsolationModal, ShoreModal, SmoothModal, TerrainExportModal, TerrainImportModal, UndoLimitModal } from "./modals.jsx";
import { RightPanel } from "./rightpanel.jsx";
import { LoadingScreen, NewProjectModal, PreferencesModal, ProjectPropertiesModal, StartPageModal, readRecents, writeRecents } from "./startpage.jsx";
import { Viewport } from "./viewport.jsx";

const DEFAULT_STATE = /*EDITMODE-BEGIN*/{
  "theme": "dark",
  "workspace": "terrain",
  "mode": "geom",
  "tool": "raise",
  "navMode": "orbit",
  "viewMode": "preview",
  "snapStep": 0,
  "snapOffset": 0,
  "camType": "persp",
  "focal": 50,
  "showLeft": true,
  "showRight": true,
  "showStatus": true,
  "showGrid": true,
  "showAxis": true,
  "showMinimap": true,
  "showCursor": true,
  "dockLeft": false,
  "dockRight": true,
  "pLayers": true,
  "pAssets": false,
  "pInspect": false,
  "worldRange": null,
  "worldHeightM": null,
  "worldRelief": 35
}/*EDITMODE-END*/;

// Subscribe any component to the layer store (window.ALandEditor.layers). Returns
// the cached snapshot; re-renders only when the store mutates. getSnapshot returns a
// stable reference between emits, so useSyncExternalStore never tears or loops.
function useStore() {
  const B = window.ALandEditor;
  const subscribe = React.useCallback(
    (cb) => (B && B.layers ? B.layers.subscribe(cb) : () => {}), []);
  const getSnapshot = React.useCallback(
    () => (B && B.layers ? B.layers.getState() : null), []);
  return React.useSyncExternalStore(subscribe, getSnapshot);
}

const HAS_MEM = typeof performance !== "undefined" && !!performance.memory;

// World workspace footer: what the map is and where the paint will land.
function WorldStatus() {
  const { t } = useTranslation();
  const snap = useStore();
  const B = window.ALandEditor;
  const size = (B && B.getWorldSize && B.getWorldSize()) || null;
  const active = snap && (snap.layers || []).find(l => l.id === snap.activeId);
  return <>
    <div className="sb-item">{t("WORLD")} <span className="v">{size ? `${Math.round(size[0])} × ${Math.round(size[1])} m` : "—"}</span></div>
    <div className="grow" />
    <div className="sb-item">{t("PAINTING INTO")} <span className="v">{active ? layerName(active.name) : "—"}</span></div>
  </>;
}

// GPU + RAM readout from editor/src/mem-watch.js. GPU = this page's own WebGL allocation
// ledger (all contexts); VRAM/RAM = the OS (dev server). Amber/red as RAM runs out: the
// editor's hard crashes were kernel OOM kills, so free RAM is the number that matters.
function MemReadout({ s }) {
  const { t } = useTranslation();
  const sys = s.sys;
  const gb = (m) => (m / 1024).toFixed(1);
  const color = s.level >= 2 ? "#ff5a5a" : s.level === 1 ? "#ffb020" : undefined;
  const tip = [
    ...s.contexts.map(c => `${c.label}: ${c.totalMB} MB (${c.textures} tex, peak ${c.peakMB} MB)${c.lost ? " LOST" : ""}`),
    sys && sys.browser ? `browser RSS ${gb(sys.browser.totalMB)} GB` : null,
    "ALandMemWatch.report() in the console lists the biggest allocations",
  ].filter(Boolean).join("\n");
  return <div className="sb-item" title={tip} style={color ? { color } : undefined}>
    {t("GPU")} <span className="v">{gb(s.gpuMB)}{sys && sys.vram ? ` · ${gb(sys.vram.usedMB)}/${gb(sys.vram.totalMB)}` : ""} GB</span>
    {sys && sys.ramAvailMB != null && <>{" "}{t("RAM FREE")} <span className="v">{gb(sys.ramAvailMB)} GB</span></>}
  </div>;
}

function StatusBar({ state, onOpenUndoLimit }) {
  const { t } = useTranslation();
  const [undoCount, setUndoCount] = useState(0);
  const [undoMax, setUndoMax] = useState(200);
  const [mem, setMem] = useState(null);
  const [memw, setMemw] = useState(null);

  useEffect(() => {
    const tick = () => {
      const B = window.ALandEditor;
      if (B && B.layers) {
        const l = B.layers.getActiveLayer();
        setUndoCount(l && l.opLog ? l.opLog.ops.length : 0);
        setUndoMax(200);
      } else if (B && B.history) {
        setUndoCount(B.history.undoStack.length);
        setUndoMax(B.history.maxCommands);
      }
      if (HAS_MEM) {
        const m = performance.memory;
        setMem({ used: m.usedJSHeapSize, total: m.jsHeapSizeLimit });
      }
      if (window.ALandMemWatch) setMemw(window.ALandMemWatch.snapshot());
    };
    tick();
    const id = setInterval(tick, 500);
    return () => clearInterval(id);
  }, []);

  if (state.workspace === "world") {
    return <div className="statusbar"><WorldStatus /></div>;
  }

  return (
    <div className="statusbar">
      <div className="sb-item">{t("TOOL")} <span className="v">{TOOL_OPTS[state.tool]?.title ? t(TOOL_OPTS[state.tool].title) : state.tool}</span></div>
      <div className="sb-item">{t("MODE")} <span className="v">{t(MODES.find(m => m.id === state.mode)?.label ?? "")}</span></div>
      <div className="sb-item">{t("NAV")} <span className="v">{state.navMode.toUpperCase()}</span></div>
      <div className="grow" />
      {memw && <MemReadout s={memw} />}
      {HAS_MEM && mem && !memw && (
        <div className="sb-item">{t("MEM")} <span className="v">{(mem.used / 1e9).toFixed(1)} / {(mem.total / 1e9).toFixed(1)} GB</span></div>
      )}
      <div className="sb-item sb-btn" title={t("Change undo limit")} onClick={onOpenUndoLimit}
           style={{ cursor: "pointer" }}>
        {t("UNDO")} <span className="v">{undoCount} / {undoMax}</span>
      </div>
      <div className="sb-item">⌘B <span className="v">{t("to compile")}</span></div>
    </div>
  );
}

function App() {
  const { t } = useTranslation();
  const [state, setState] = useState({ ...DEFAULT_STATE, toolValues: {} });
  const [modal, setModal] = useState(null); // "import" | "compile" | "history" | "undoLimit" | null
  const [materialTarget, setMaterialTarget] = useState(null); // texture layerId the import modal assigns to
  const [materialPick, setMaterialPick] = useState(null);     // { onPick, label } — a caller that wants a name back
  const [ambienceTarget, setAmbienceTarget] = useState(null); // bed layerId the playlist library assigns to

  // Boot gate: Start Page → (New Project wizard) → Loading → the editor shell above.
  // The shell (and its Viewport, which mounts the real scene) renders unconditionally the
  // whole time — the gate is a full-viewport overlay on top, not a delay of the mount
  // itself — so the real load chain the Loading screen watches is already progressing.
  // Arriving from an openProject() navigation? Then the project was already chosen —
  // go straight to loading instead of showing the Start Page again, which would make
  // opening a world take two picks.
  const [bootPhase, setBootPhase] = useState(() => {
    const B = window.ALandEditor;
    return (B && B.consumeAutoOpen && B.consumeAutoOpen()) ? "loading" : "start";
  }); // "start" | "wizard" | "loading" | "ready"

  // Seeded, NOT null, because the auto-open path starts straight in "loading" without
  // anyone having called openProject() in THIS page load — the pick happened before the
  // navigation. A null here meant LoadingScreen rendered `project.name` on undefined and
  // threw, React unmounted the tree, and the editor came up blank; reloading then worked
  // because the second load has no breadcrumb, shows the Start Page, and picking the
  // project you are already in needs no navigation at all. That is the "I have to open it
  // twice" bug, and it fires on every REAL project switch — which only became the common
  // case once projects moved out of the repo and there was more than one to switch to.
  const [pendingProject, setPendingProject] = useState(() => {
    const B = window.ALandEditor;
    const id = (B && B.projectId) || null;
    return id ? { id, name: id, path: id } : null;
  });
  const [loadVariant, setLoadVariant] = useState("existing");

  // Opening a project means RELOADING into it: the whole runtime (tile caches,
  // compositor base, journal, material library) is scoped to one world, so there is no
  // in-place swap. project.js reads ?project= on the way back up. Already being in the
  // requested project is the no-op case — just reveal the editor.
  const enterProject = (entry) => {
    const B = window.ALandEditor;
    // A project is identified by its bare id ("my-world"), not a path. Recents persisted
    // by an older build hold "examples/my-world"; strip it here as well as in project.js's
    // sanitizer, so the comparison below sees the same shape on both sides and does not
    // reload into the world it is already in.
    let want = entry && entry.path ? String(entry.path).replace(/^\/+/, "").replace(/\/+$/, "") : null;
    if (want && want.indexOf("examples/") === 0) want = want.slice("examples/".length);
    if (want && B && B.projectId !== want && B.openProject) { B.openProject(want); return false; }
    return true;
  };

  const openProject = (entry) => {
    setPendingProject(entry); setLoadVariant("existing");
    if (enterProject(entry)) setBootPhase("loading");
  };
  // The wizard has already scaffolded the world on disk by the time this runs, so this
  // is just "go there" — the size and elevation range were baked in at creation.
  const createProject = (entry) => {
    setPendingProject(entry); setLoadVariant("new");
    if (enterProject(entry)) setBootPhase("loading");
  };
  const loadingDone = () => setBootPhase("ready");

  useEffect(() => {
    document.documentElement.setAttribute("data-theme", state.theme);
  }, [state.theme]);

  // Auto-switch mode to match the active layer's chunk, so painting lands on the right
  // tools: terrain → Geometry (sculpt), texture → Paint (coverage brushes), objects →
  // Objects. Only fires on a real chunk change so it never fights a manual mode switch
  // within the same chunk (e.g. picking Selection while sculpting).
  const snap = useStore();
  const activeChunk = React.useMemo(() => {
    if (!snap) return null;
    const layers = snap.layers || [];
    const byId = {}; layers.forEach(l => { byId[l.id] = l; });
    let n = layers.find(l => l.id === snap.activeId), g = 0;
    while (n && g++ < 64) { if (n.chunk) return n.chunk; n = n.parentId ? byId[n.parentId] : null; }
    return null;
  }, [snap]);
  const lastChunk = React.useRef(null);
  const activeChunkRef = React.useRef(null);
  activeChunkRef.current = activeChunk;
  const CHUNK_MODE = { terrain: "geom", texture: "paint", objects: "objects", sound: "sound", bed: "ambience", water: "water", paths: "paths", lighting: "lighting", navmesh: "navmesh" };
  useEffect(() => {
    if (!activeChunk || activeChunk === lastChunk.current) return;
    lastChunk.current = activeChunk;
    const mode = CHUNK_MODE[activeChunk];
    if (!mode) return;
    setState(s => {
      if (s.mode === mode) return s;
      const md = (MODES || []).find(m => m.id === mode);
      const tool = md ? md.sections[0].tools[0].id : s.tool;
      return { ...s, mode, tool };
    });
  }, [activeChunk]);

  // Masks are their own chunk: selecting a mask in the Layers panel switches to the Masks
  // tools; leaving it (picking a layer) goes back to that layer's chunk mode, like any chunk
  // change. The masks chunk has no layers, so it can't ride activeChunk above.
  useEffect(() => {
    const on = (e) => {
      const d = e.detail || {};
      if (d.on) setState(s => {
        if (s.mode === "mask") return s;
        // Keep a brush you were already holding (Paint's tools are the Masks tools too).
        const keep = { brush: 1, eraser: 1, bucket: 1, marquee: 1, lasso: 1 }[s.tool];
        return { ...s, mode: "mask", tool: keep ? s.tool : "brush" };
      });
      else {
        const mode = CHUNK_MODE[activeChunkRef.current] || "geom";
        lastChunk.current = activeChunkRef.current;
        setState(s => {
          if (s.mode !== "mask") return s;
          const md = (MODES || []).find(m => m.id === mode);
          const ids = md ? md.sections.flatMap(sec => sec.tools.map(t => t.id)) : [];
          return { ...s, mode, tool: ids.includes(s.tool) ? s.tool : (ids[0] || s.tool) };
        });
      }
    };
    window.addEventListener("aland:mask-edit", on);
    return () => window.removeEventListener("aland:mask-edit", on);
  }, []);

  // World workspace: only paintable layers (hand-sculpted terrain, painted texture, ambience
  // beds) are offered, so entering it with anything else active picks the top paintable layer;
  // and a tool that has no World version (Ridge, Move…) falls back to the mode's first one.
  // The enter/leave itself (sample the map in, push the paint out) is WorldCanvas's mount.
  useEffect(() => {
    if (state.workspace !== "world") return;
    const B = window.ALandEditor, WP = B && B.worldPainter;
    if (!WP || !B.layers || !B.layers.ready()) return;
    if (B.maskEdit && B.maskEdit.current()) return;   // a selected mask is World's target
    const active = B.layers.getActiveLayer && B.layers.getActiveLayer();
    if (!active || !WP.isPaintable(active)) {
      const first = B.layers.list().find(l => WP.isPaintable(l));
      if (first) B.layers.select(first.id);
    }
  }, [state.workspace]);
  // …and the reverse on the way out: the World-only tools (Height Brush/Fill, Eyedropper)
  // have no 3D kernel, so back in Terrain they'd silently paint nothing.
  useEffect(() => {
    if (state.workspace === "world") return;
    if (!{ heightBrush: 1, heightFill: 1, worldPick: 1 }[state.tool]) return;
    const md = (MODES || []).find(m => m.id === state.mode);
    if (md) setState(s => ({ ...s, tool: md.sections[0].tools[0].id }));
  }, [state.workspace, state.tool]);
  useEffect(() => {
    if (state.workspace !== "world") return;
    const W = WORLD_TOOLS && WORLD_TOOLS[state.mode];
    if (!W) return;
    const ids = W.flatMap(sec => sec.tools.map(t => t.id));
    if (!ids.includes(state.tool)) setState(s => ({ ...s, tool: ids[0] }));
  }, [state.workspace, state.mode, state.tool]);

  // Push UI intent down to the runtime bridge. Kept as SEPARATE effects so each only fires on its
  // own change — calling setMode on a mere tool switch would wrongly clear mode-scoped state (e.g.
  // the Scale Marker reference gizmos, which should survive tool switches and only clear on mode exit).
  // The Masks tab is the Paint tools aimed at a mask (mask-edit.js routes the strokes), so the
  // bridge sees 'paint': selection, the bucket's fill record and brush tips all key off it.
  useEffect(() => { const B = window.ALandEditor; if (B) B.setMode(state.mode === "mask" ? "paint" : state.mode); }, [state.mode]);
  useEffect(() => { const B = window.ALandEditor; if (B) B.setTool(state.tool); }, [state.tool]);
  useEffect(() => { const B = window.ALandEditor; if (B) B.setToolValues(state.toolValues[state.tool] || {}); }, [state.tool, state.toolValues]);
  // The one bridge → panel write: a tool can set its OWN values from the viewport (Flatten's
  // Shift-click picks a height). Goes through React state so the panel shows it and the
  // setToolValues effect above pushes it back down like any other edit.
  useEffect(() => {
    const B = window.ALandEditor;
    if (B) B.patchToolValues = (tool, patch) => setState(s => ({
      ...s, toolValues: { ...s.toolValues, [tool]: { ...(s.toolValues[tool] || {}), ...patch } }
    }));
    return () => { if (B) B.patchToolValues = null; };
  }, []);

  // Viewport controls → runtime bridge. Nav gesture, view mode, snap grid, and camera
  // projection are all live UI state pushed down the same way as mode/tool above.
  useEffect(() => { const B = window.ALandEditor; if (B && B.setNavMode) B.setNavMode(state.navMode); }, [state.navMode]);
  useEffect(() => { const B = window.ALandEditor; if (B && B.setViewMode) B.setViewMode(state.viewMode); }, [state.viewMode]);
  useEffect(() => { const B = window.ALandEditor; if (B && B.setSnap) B.setSnap({ step: state.snapStep, offset: state.snapOffset }); }, [state.snapStep, state.snapOffset]);

  // The camera is changed ONLY imperatively (the Camera popover + numpad views call the
  // bridge directly) so the project's default fov is never touched on load. We just
  // mirror whatever the bridge reports back into React so the popover label is truthful.
  useEffect(() => {
    const B = window.ALandEditor;
    if (B) B.onCameraChange = () => setState(s => ({ ...s, camType: B.cameraProj.type, focal: B.cameraProj.focal }));
    return () => { if (B) B.onCameraChange = null; };
  }, []);

  // Recalculate row template when status bar visibility changes
  const rows = `28px 26px 1fr ${state.showStatus ? "22px" : "0px"}`;

  // Let the bridge (keyboard, etc.) open the history panel too.
  useEffect(() => {
    const B = window.ALandEditor;
    if (B) B.onOpenHistory = () => setModal("history");
  }, []);

  // Decoupled entry points: any control can open an asset library by dispatching an event
  // — avoids prop-drilling onAction. Material importer optionally targets a texture layer.
  useEffect(() => {
    const openImp = (e) => {
      const d = e.detail || {};
      setMaterialTarget(d.layerId || null);
      setMaterialPick(typeof d.onPick === "function" ? { onPick: d.onPick, label: d.pickLabel || null } : null);
      setModal("import");
    };
    const openObj = () => setModal("object");
    const openSnd = () => setModal("sound");
    const openCke = () => setModal("cookie");
    const openInsol = () => setModal("insolation");
    // The ambience library carries WHICH LAYER opened it, because "Use for Deep Woods" has to
    // name the layer it will assign to. Double-clicking a bed layer in the stack is the main
    // way in; the bed inspector's button is the other.
    const openAmb = (e) => { setAmbienceTarget((e.detail && e.detail.layerId) || null); setModal("ambience"); };
    window.addEventListener("aland:open-ambience", openAmb);
    window.addEventListener("aland:open-import", openImp);
    window.addEventListener("aland:open-objects", openObj);
    window.addEventListener("aland:open-sounds", openSnd);
    window.addEventListener("aland:open-cookies", openCke);
    window.addEventListener("aland:open-insolation", openInsol);
    return () => {
      window.removeEventListener("aland:open-ambience", openAmb);
      window.removeEventListener("aland:open-import", openImp);
      window.removeEventListener("aland:open-objects", openObj);
      window.removeEventListener("aland:open-sounds", openSnd);
      window.removeEventListener("aland:open-cookies", openCke);
      window.removeEventListener("aland:open-insolation", openInsol);
    };
  }, []);

  // Browse-modal selection → set the active object tool's asset (object library is the
  // library; picking here is "use this one").
  const useObjectAsset = (id) => setState(s => ({
    ...s, toolValues: { ...s.toolValues, [s.tool]: { ...(s.toolValues[s.tool] || {}), asset: id } }
  }));
  // A saved linked object from the Object Library: arm Objects ▸ Single with it (only Single
  // stamps one; in another mode it's waiting there the next time you open Single).
  // Picking a saved linked object in the Object Library takes you straight to Objects ▸ Single
  // with it in the picker, like picking any object: the objects layer becomes active (mode
  // follows the active layer's chunk) and the tool switches to Single.
  const useLinkedSet = (id) => {
    const B = window.ALandEditor;
    if (activeChunkRef.current !== "objects" && B && B.targetObjectLayerId && B.layers && B.layers.select) {
      const lid = B.targetObjectLayerId();
      if (lid != null) B.layers.select(lid);
    }
    setState(s => ({
      ...s, mode: "objects", tool: "place",
      toolValues: { ...s.toolValues, place: { ...(s.toolValues.place || {}), asset: id } }
    }));
  };
  // Same idea for sounds: picking a clip in the Sound Library sets the active tool's clip.
  const useSoundClip = (id) => setState(s => ({
    ...s, toolValues: { ...s.toolValues, [s.tool]: { ...(s.toolValues[s.tool] || {}), clip: id } }
  }));
  // …and for cookies: picking one in the Cookie Library sets the active tool's projection.
  const useCookie = (id) => setState(s => ({
    ...s, toolValues: { ...s.toolValues, [s.tool]: { ...(s.toolValues[s.tool] || {}), cookie: id } }
  }));

  const onAction = (id, payload) => {
    const B = window.ALandEditor;
    if (id === "openImport") { setMaterialTarget(null); setModal("import"); }
    // Double-click a texture layer thumb → open the picker targeting that layer.
    else if (id === "openMaterial") { setMaterialTarget(payload || null); setModal("import"); }
    else if (id === "openHeightmap") setModal("heightmap");
    else if (id === "openExportHeightmap") setModal("exportHeightmap");
    else if (id === "openObjects") setModal("object");
    else if (id === "openSounds") setModal("sound");
    else if (id === "openAmbience") { setAmbienceTarget(null); setModal("ambience"); }
    else if (id === "openCookies") setModal("cookie");
    // Compile Land → a self-contained static dist/ build. It bakes first (compile.js
    // _bakePrelude), so this is the single button that takes authoring all the way to
    // something you can upload.
    else if (id === "openCompile") setModal("compile");
    // File ▸ Save. Was unhandled, so the menu item silently did nothing and ⌘S (wired in
    // bridge.js) was the only way to save. Note this writes the op log only — flattening
    // edits into tiles happens in Compile Land.
    else if (id === "save") {
      const B = window.ALandEditor;
      if (B && B.doSave) B.doSave().catch((err) => console.error("[a-faraway-land editor] save failed:", err));
    }
    // Terrain ▸ Generate (layers-panel button) and the Terrain menu's "Hydraulic Erosion…"
    // both open the erosion bake modal.
    else if (id === "openErosion" || id === "erode") setModal("erosion");
    else if (id === "openInsolation" || id === "insolate") setModal("insolation");
    // Per-layer terrain ops: Smooth opens its modal; Clear wipes the active layer outright.
    else if (id === "openSmooth" || id === "smooth") setModal("smooth");
    // Noise layer: created immediately with defaults — no modal; the live inspector in
    // the right panel (NoiseEditor) is the whole tuning UI.
    else if (id === "addNoise") { if (B && B.addNoiseLayer) B.addNoiseLayer(); }
    // Shore bake: sculpt beaches along the current waterline (needs a sea level).
    else if (id === "openShore") setModal("shore");
    else if (id === "clearLayer") { if (B && B.layers && B.layers.clearLayer) B.layers.clearLayer(B.layers.activeId()); }
    else if (id === "openHistory") setModal("history");
    else if (id === "openProjectProperties") setModal("properties");
    else if (id === "openPreferences") setModal("preferences");
    else if (id === "openDocs") setModal("docs");
    else if (id === "openAbout") setModal("about");
    // File ▸ New Project… / Open… re-enter the boot gate from inside a live session.
    else if (id === "openNewProject") setBootPhase("wizard");
    else if (id === "openStartPage") setBootPhase("start");
    // File ▸ Open Recent ▸ <project>: what the Start Page's Open does, including the
    // lastOpened bump that keeps the list in most-recent order.
    else if (id === "openRecent" && payload) {
      writeRecents(readRecents().map((r) => (r.id === payload.id ? { ...r, lastOpened: Date.now() } : r)));
      openProject(payload);
    }
    // Edit-menu items and the toolbar buttons route here; drive the real bridge
    // undo/redo stack (same one Ctrl-Z / ⇧Ctrl-Z use). The terrain updates itself
    // via the command patches; B.onChange refreshes the status UI.
    else if (id === "undo") { if (B) B.undo(); }
    else if (id === "redo") { if (B) B.redo(); }
    // Copy / Cut / Paste — dispatch by mode inside the bridge (objects vs pixel selection).
    // Same handlers as Ctrl-C/X/V; paste lands at the last cursor point.
    else if (id === "copy")  { if (B && B.copySelection) B.copySelection(); }
    else if (id === "cut")   { if (B && B.cutSelection) B.cutSelection(); }
    else if (id === "paste") { if (B && B.pasteClipboard) B.pasteClipboard(); }
  };

  // The bridge's global key handler (bridge/shortcuts.js) reaches menu actions through this,
  // since it can't see React state. A ref so it always calls the latest closure.
  const onActionRef = useRef(onAction);
  onActionRef.current = onAction;
  useEffect(() => {
    const B = window.ALandEditor;
    if (!B) return;
    B.onMenuAction = (id, payload) => onActionRef.current(id, payload);
    return () => { if (B.onMenuAction) delete B.onMenuAction; };
  }, []);

  // Hotkeys (src/hotkeys.js) are a plain script that can't see React state either. It asks this
  // host which mode is on and to pick a tool / flip a view switch; every tool and mode in the
  // tables above becomes a rebindable action (once, on mount).
  const stateRef = useRef(state);
  stateRef.current = state;
  useEffect(() => {
    const B = window.ALandEditor;
    if (!B || !B.hotkeys) return;
    B.hotkeys.registerTools(MODES, WORLD_TOOLS);
    const toolIds = (s) => {
      const secs = s.workspace === "world" && WORLD_TOOLS[s.mode]
        ? WORLD_TOOLS[s.mode]
        : ((MODES.find(m => m.id === s.mode) || {}).sections || []);
      return secs.flatMap(sec => sec.tools.map(t => t && t.id));
    };
    B.hotkeyHost = {
      mode: () => stateRef.current.mode,
      selectTool: (mode, tool) => {
        const s = stateRef.current;
        if (s.mode === mode && toolIds(s).includes(tool)) setState(p => ({ ...p, tool }));
      },
      toggle: (key) => setState(p => ({ ...p, [key]: !p[key] })),
      toggleWorkspace: () => setState(p => ({ ...p, workspace: p.workspace === "world" ? "terrain" : "world" })),
    };
    return () => { delete B.hotkeyHost; };
  }, []);

  const _B = window.ALandEditor;
  const projectTitle = (_B && ((_B.manifest && _B.manifest() && _B.manifest().name) || _B.projectId)) || "untitled terrain";
  useEffect(() => { document.title = projectTitle; }, [projectTitle]);

  return (
    <div className="app" style={{ gridTemplateRows: rows }}>
      <div className="titlebar">
        <div className="brand">
          <span className="dot" />
          <span>{t("a-faraway-land editor")}</span>
        </div>
        <div className="meta">
          <span className="file">{projectTitle}</span>
        </div>
      </div>

      <MenuBar state={state} setState={setState} onAction={onAction} />

      <div className="workspace">
        {state.showLeft && <LeftRail state={state} setState={setState} />}
        {state.showLeft && (
          <div className="splitter" onMouseDown={(e) => {
            // resize left rail
            const sx = e.clientX;
            const sw = parseInt(getComputedStyle(document.documentElement).getPropertyValue("--rail-w"));
            const move = (ev) => {
              const nw = Math.max(150, Math.min(360, sw + (ev.clientX - sx)));
              document.documentElement.style.setProperty("--rail-w", nw + "px");
            };
            const up = () => { window.removeEventListener("mousemove", move); window.removeEventListener("mouseup", up); };
            window.addEventListener("mousemove", move); window.addEventListener("mouseup", up);
          }} />
        )}

        <Viewport state={state} setState={setState} onAction={onAction} />

        {state.showRight && (
          <div className="splitter" onMouseDown={(e) => {
            const sx = e.clientX;
            const sw = parseInt(getComputedStyle(document.documentElement).getPropertyValue("--right-w"));
            const move = (ev) => {
              const nw = Math.max(200, Math.min(440, sw - (ev.clientX - sx)));
              document.documentElement.style.setProperty("--right-w", nw + "px");
            };
            const up = () => { window.removeEventListener("mousemove", move); window.removeEventListener("mouseup", up); };
            window.addEventListener("mousemove", move); window.addEventListener("mouseup", up);
          }} />
        )}
        <RightPanel state={state} setState={setState} onAction={onAction} />
      </div>

      {state.showStatus && (
        <StatusBar state={state} onOpenUndoLimit={() => setModal("undoLimit")} />
      )}

      {modal === "import"    && <ImportModal    layerId={materialTarget} onPick={materialPick && materialPick.onPick} pickLabel={materialPick && materialPick.label} onClose={() => { setModal(null); setMaterialTarget(null); setMaterialPick(null); }} />}
      {modal === "object"    && <AssetBrowseModal kind="object"    onClose={() => setModal(null)} onSelect={useObjectAsset} onPickLinkedSet={useLinkedSet} />}
      {modal === "sound"     && <AssetBrowseModal kind="sound"     onClose={() => setModal(null)} onSelect={useSoundClip} />}
      {modal === "cookie"    && <AssetBrowseModal kind="cookie"    onClose={() => setModal(null)} onSelect={useCookie} />}
      {modal === "ambience"  && <AmbienceLibraryModal layerId={ambienceTarget} onClose={() => { setModal(null); setAmbienceTarget(null); }} />}
      {modal === "heightmap" && <TerrainImportModal onClose={() => setModal(null)} />}
      {modal === "exportHeightmap" && <TerrainExportModal onClose={() => setModal(null)} />}
      {modal === "compile"   && <CompilePopover onClose={() => setModal(null)} />}
      {modal === "erosion"   && <ErosionModal   onClose={() => setModal(null)} />}
      {modal === "insolation"&& <InsolationModal onClose={() => setModal(null)} />}
      {modal === "smooth"    && <SmoothModal    onClose={() => setModal(null)} />}
      {modal === "shore"     && <ShoreModal     onClose={() => setModal(null)} />}
      <Snackbar />
      {modal === "history"   && <HistoryPanel   onClose={() => setModal(null)} />}
      {modal === "undoLimit" && <UndoLimitModal onClose={() => setModal(null)} />}
      {modal === "properties" && <ProjectPropertiesModal onClose={() => setModal(null)} />}
      {modal === "preferences" && <PreferencesModal onClose={() => setModal(null)} />}
      {modal === "docs"      && <DocumentationModal onClose={() => setModal(null)} />}
      {modal === "about"     && <AboutModal onClose={() => setModal(null)} />}
      <FoldProgressOverlay />

      {bootPhase !== "ready" && (
        <div className="boot-gate">
          {bootPhase === "start" && (
            <StartPageModal
              onOpen={openProject}
              onNewProject={() => setBootPhase("wizard")}
            />
          )}
          {bootPhase === "wizard" && (
            <NewProjectModal
              onCancel={() => setBootPhase("start")}
              onCreate={createProject}
            />
          )}
          {bootPhase === "loading" && (
            <LoadingScreen
              variant={loadVariant}
              project={pendingProject}
              onDone={loadingDone}
              onBack={() => setBootPhase("start")}
            />
          )}
        </div>
      )}
    </div>
  );
}

// Shown while a terrain history rebuild runs in the worker (undo/visibility fallback —
// see layer-bridge B.foldJob). Covers the app so mouse edits can't land mid-rebuild
// (keyboard nav still flies); the bar is dab-weighted, so it moves honestly. Polls
// rather than subscribes: progress ticks ~12/s and nothing else re-renders for them.
//
// DELIBERATELY NOT SHOWN FOR BAKES, even though a bake raises foldJob hundreds of times.
// CompilePopover reports the bake itself now (save.js takes an
// onProgress and reports real phases), so raising this too stacked a second card on top of
// a popover already saying the same thing — and with no denominator, since foldJob counts
// one replay rather than the bake. save.js suppresses foldJob's overlay by feeding its
// progress to that sink instead; this component stays exactly what it always was.
function FoldProgressOverlay() {
  const { t } = useTranslation();
  const [job, setJob] = useState(null);
  useEffect(() => {
    const id = setInterval(() => {
      const B = window.ALandEditor;
      // A bake owns the screen through its own popover; never double up. Gate on
      // bakeActive, NOT bakeJob: bakeJob is only raised when nothing else is drawing the
      // bar, so during a compile (whose popover consumes the progress) it is null and this
      // check would pass straight through — which is how this overlay kept appearing on top
      // of "Compiling to dist…".
      if (B && B.bakeActive) { setJob(null); return; }
      const j = B && B.foldJob;
      setJob(j && j.active ? { done: j.done || 0, total: j.total || 1 } : null);
    }, 120);
    return () => clearInterval(id);
  }, []);
  if (!job) return null;
  const pct = Math.min(100, Math.round((job.done / (job.total || 1)) * 100));
  return (
    <div className="fold-overlay">
      <div className="fold-card">
        <div className="fold-title">{t("Rebuilding terrain history…")}</div>
        <div className="fold-bar"><div className="fold-fill" style={{ width: pct + "%" }} /></div>
        <div className="fold-sub">{t("{pct}% — undo/redo will land when this finishes", { pct })}</div>
      </div>
    </div>
  );
}

// Snackbar — bottom-left, auto-dismissing. Anything long-running (or any save-to-disk) calls
// window.ALandNotify({ title, detail?, kind? }) when it finishes: `title` is the headline,
// `detail` a smaller line under it (a file name / path), kind "err" tints it as a failure, "warn" as a heads-up (a rebound hotkey).
// Bridge code (editor/src) has no t(): it passes English keys with tr: true (title) or "both" (title and
// detail), and lists them in engine-strings.js.
// Newest replaces the current one — a stack of stale confirmations helps nobody.
function Snackbar() {
  const { t } = useTranslation();
  const [item, setItem] = useState(null);
  const timer = useRef(null);
  useEffect(() => {
    window.ALandNotify = (n) => {
      if (!n) return;
      clearTimeout(timer.current);
      setItem({ ...n, id: Date.now() + Math.random() });
      timer.current = setTimeout(() => setItem(null), n.kind === "err" ? 7000 : n.kind === "warn" ? 6000 : 4500);
    };
    return () => { delete window.ALandNotify; clearTimeout(timer.current); };
  }, []);
  if (!item) return null;
  return (
    <div className={`snackbar ${item.kind === "err" ? "err" : item.kind === "warn" ? "warn" : ""}`} key={item.id} role="status">
      <div className="sn-ic">{item.kind === "err" ? <I.Close /> : item.kind === "warn" ? <I.Pin /> : <I.Check />}</div>
      <div className="sn-body">
        <div className="sn-title">{item.tr ? t(item.title) : item.title}</div>
        {item.detail && <div className="sn-detail" title={item.detail}>{item.tr === "both" ? t(item.detail) : item.detail}</div>}
      </div>
      <button className="sn-x" onClick={() => setItem(null)} title={t("Dismiss")}><I.Close /></button>
    </div>
  );
}


export { App, useStore };
