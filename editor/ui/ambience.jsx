// Ambience Playlist Library — the panel you build a world's background sound in.
//
// Opened by double-clicking an Ambience layer (or from its inspector). Five views behind one
// piece of modal chrome:
//
//   browse      the library — playlists and streams, foldered and searchable. Pick one and
//               "Use for <layer>" assigns it to the layer that opened the panel.
//   edit        a playlist: mode, crossfade, gap, situations, and the reorderable track list.
//   editStream  a stream: URL, relay, and an honest answer to "will this survive a build?"
//   addSound    the sound picker, with the per-track synthesis choice.
//   color       the curated ambience palette.
//
// WHY A LOCAL ModalShell. Every modal in modals.jsx open-codes the same scrim/.modal/.mtitle/
// .mbody/.mfoot chrome — there has never been a shared one. Five views needing identical
// chrome is where open-coding stops paying, so there is one here rather than five copies, and
// it is deliberately local: refactoring the other ten modals onto it is a separate change with
// its own risk, and this panel should not be carrying it.
//
// Colours are CSS vars, not the hexes in the design file. The design's palette IS this
// codebase's palette (#1d1f24 = --bg-panel, #6f8aa6 = --accent, and so on), so using the vars
// means the panel follows the light theme for free instead of being a dark island in it.

// The curated palette lives on the runtime library so the migration (which converts a legacy
// hue into a colour) and the panel cannot disagree about what "Forest" is.
import React, { useEffect, useRef, useState } from "react";
import { I } from "./icons.jsx";
import { COND_TIME_OPTS, COND_WATER_OPTS, COND_WEATHER_OPTS, CheckSet, RangeCond, Slider } from "./leftrail.jsx";
import { useTranslation } from "react-i18next";
import { layerName as dispLayer, rich, t as T, tn, tp } from "./i18n.js";

const AMB_PALETTE = (window.ALand && ALand.runtime && ALand.runtime.AmbienceLibrary)
  ? ALand.runtime.AmbienceLibrary.PALETTE
  : [["Forest", "#4f7a52"]];

// Synthesis modes, with the honest description of each. `stat` is a reduced statistical
// texture synthesis — it matches a texture's band statistics, which is right for rain, wind,
// fire and crowds and does nothing sensible with music. Saying so here is cheaper than
// letting someone discover it by pointing it at a lute ballad.
const SYNTH_OPTS = [
  ["none", tn("None"), tn("Plays as recorded, looping verbatim. A short loop will audibly repeat.")],
  ["stat", tn("Stat"), tn("Statistical texture synthesis — endless, never repeating. Built for textures (rain, wind, fire, crowd, surf); it will not do anything sensible with music.")],
  ["grain", tn("Grain"), tn("Grain-graph random walk — re-stitches the recording's own grains along a similarity graph, so it never repeats exactly but always sounds like the source.")],
];

// A stream entry vs a playlist entry. `url` is the discriminator rather than a `kind` field
// because that is what the record actually differs by — a playlist has tracks, a stream has a
// URL — and one place to ask means the panel and the export cannot disagree about which is
// which. (The export's _resolveBedParams tests the same thing, for the same reason.)
function ambIsStream(entry) { return !!entry && entry.url !== undefined; }
function ambFmtDur(sec) {
  if (sec == null || !isFinite(sec)) return "—";
  const m = Math.floor(sec / 60), r = Math.round(sec % 60);
  return m + ":" + String(r).padStart(2, "0");
}
function ambSigned(n) { return (n > 0 ? "+" : "") + n; }

// ---------------------------------------------------------------------------------------
// Shell
// ---------------------------------------------------------------------------------------
function ModalShell({ title, subtitle, icon, onBack, onClose, width, body, foot }) {
  const { t } = useTranslation();
  // Esc closes. No other modal in the app does this, which is a small papercut every time —
  // a five-view panel you can get several levels deep into is where it starts to matter.
  useEffect(() => {
    const onKey = (e) => {
      if (e.key !== "Escape") return;
      // Deepest level first: Esc should step back out of "add sound", not throw away the
      // playlist you were building.
      e.stopPropagation();
      if (onBack) onBack(); else onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onBack, onClose]);

  const Ico = icon || I.AreaEmit;
  return (
    <div className="scrim" onClick={onClose}>
      <div className="modal" onClick={(e) => e.stopPropagation()}
           style={width ? { width } : undefined}>
        <div className="mtitle">
          {onBack
            ? <button className="x" title={t("Back")} onClick={onBack}><I.Chev dir="left" /></button>
            : <Ico />}
          <span className="t">{title}</span>
          {subtitle && (
            <span style={{ fontSize: 10, color: "var(--text-faint)", fontFamily: "var(--font-mono)", marginLeft: 8 }}>
              {subtitle}
            </span>
          )}
          <div className="grow" />
          <button className="x" onClick={onClose}><I.Close /></button>
        </div>
        {body}
        {foot && <div className="mfoot">{foot}</div>}
      </div>
    </div>
  );
}

// A labelled on/off switch. There is no Toggle component in the codebase — three different
// idioms exist and none of them is a switch — and the playlist panel needs four of them.
function AmbToggle({ on, onChange, label, title }) {
  const { t } = useTranslation();
  return (
    <div title={title} onClick={() => onChange(!on)}
         style={{ display: "flex", alignItems: "center", gap: 8, cursor: "pointer", userSelect: "none" }}>
      <div style={{ width: 30, height: 17, borderRadius: 9, flex: "0 0 auto", position: "relative",
                    transition: "background .15s",
                    background: on ? "var(--accent)" : "var(--bg-panel-2)",
                    border: "1px solid " + (on ? "var(--accent)" : "var(--border)") }}>
        <div style={{ width: 13, height: 13, borderRadius: "50%", background: on ? "#fff" : "var(--text-dim)",
                      position: "absolute", top: 1, left: on ? 14 : 1, transition: "left .15s" }} />
      </div>
      <span style={{ fontSize: 11, color: on ? "var(--text)" : "var(--text-dim)" }}>{t(label)}</span>
    </div>
  );
}

// A round transport button. Latched (playing) buttons take the accent treatment `.btn.on` has.
function AmbRound({ on, onClick, title, disabled, big, children }) {
  const d = big ? 28 : 22;
  return (
    <button type="button" title={title} disabled={disabled} onClick={onClick}
            style={{ width: d, height: d, borderRadius: d / 2, padding: 0, flex: "0 0 auto",
                     display: "grid", placeItems: "center", cursor: disabled ? "not-allowed" : "pointer",
                     opacity: disabled ? .4 : 1,
                     color: on ? "var(--accent-text)" : "var(--text-dim)",
                     background: on ? "var(--accent-soft)" : "var(--bg-elev)",
                     border: "1px solid " + (on ? "var(--accent)" : "var(--border)") }}>
      {children}
    </button>
  );
}

// A bare progress/scrub bar. Slider (leftrail) is integer-only and carries its own label row,
// which is wrong for a transport that has to sit inline in a 28px-tall footer.
function AmbBar({ pct, onScrub, height = 6, color = "var(--accent)" }) {
  const ref = useRef(null);
  const seek = (e) => {
    if (!onScrub || !ref.current) return;
    const r = ref.current.getBoundingClientRect();
    onScrub(Math.max(0, Math.min(1, (e.clientX - r.left) / r.width)));
  };
  return (
    <div ref={ref} onMouseDown={onScrub ? seek : undefined}
         style={{ flex: 1, height, borderRadius: height / 2, position: "relative",
                  background: "var(--bg-panel-2)", cursor: onScrub ? "pointer" : "default" }}>
      <div style={{ position: "absolute", left: 0, top: 0, bottom: 0, borderRadius: height / 2,
                    width: Math.max(0, Math.min(100, pct)) + "%", background: color }} />
    </div>
  );
}

// ---------------------------------------------------------------------------------------
function AmbienceLibraryModal({ onClose, layerId }) {
  const { t } = useTranslation();
  const B = window.ALandEditor;
  const lib = B && B.ambience;
  const A = B && B.audition;

  // Re-render on library change (the useReducer force idiom AssetBrowseModal uses).
  const [, force] = React.useReducer((x) => x + 1, 0);
  useEffect(() => { if (lib && lib.subscribe) return lib.subscribe(force); }, []);
  useEffect(() => { if (B && B.sounds && B.sounds.subscribe) return B.sounds.subscribe(force); }, []);
  useEffect(() => { if (B && B.soundFolders && B.soundFolders.subscribe) return B.soundFolders.subscribe(force); }, []);
  // …and as texture analyses finish, so a row stops saying "analysing…" on its own.
  useEffect(() => { if (B && B.textures && B.textures.subscribe) return B.textures.subscribe(force); }, []);

  const playlists = (lib && lib.getPlaylists()) || [];
  const streams   = (lib && lib.getStreams())   || [];
  const folders   = (lib && lib.getFolders())   || [];
  const clips     = (B && B.sounds && B.sounds.getAssets && B.sounds.getAssets()) || [];
  const clipById  = {}; clips.forEach(c => { clipById[c.id] = c; });

  const layer = (layerId && B && B.layers) ? B.layers.find(layerId) : null;
  const layerName = layer ? dispLayer(layer.name) : null;

  const [view, setView]         = useState("browse");   // browse | edit | editStream | addSound | color
  const [selKind, setSelKind]   = useState(null);       // browse selection
  const [selId, setSelId]       = useState(null);
  const [editId, setEditId]     = useState(null);       // the playlist/stream being edited
  const [folder, setFolder]     = useState("all");
  const [query, setQuery]       = useState("");
  const [renaming, setRenaming] = useState(false);
  const [nameDraft, setNameDraft] = useState("");
  const [colorReturn, setColorReturn] = useState("edit");
  const [sitOpen, setSitOpen]   = useState(false);
  const [soundQuery, setSoundQuery]   = useState("");
  const [soundFolder, setSoundFolder] = useState("all");
  const [picks, setPicks]       = useState({});         // assetId → { synth }
  const [customHex, setCustomHex] = useState("");
  const [check, setCheck]       = useState(null);       // stream check: null | {state,label}
  const [tick, setTick]         = useState(0);          // drives the transport readout
  const dragId   = useRef(null);
  const soundFileRef = useRef(null);
  const [dragOver, setDragOver] = useState(null);

  // Poll the audition state rather than mirroring it. The engine owns "what is playing" —
  // a second copy here would drift the moment a track ended on its own.
  useEffect(() => {
    const id = setInterval(() => setTick(t => t + 1), 200);
    return () => clearInterval(id);
  }, []);
  // Leaving the panel must not leave a preview running under the world.
  useEffect(() => () => { if (A && A.previewStopAll) A.previewStopAll(); }, []);

  const editPl  = playlists.find(p => p.id === editId) || null;
  const editStr = streams.find(s => s.id === editId) || null;
  const entry   = editPl || editStr;

  const auditionOf = (A && A.auditionState) ? A.auditionState() : null;
  const previewingClip = (A && A.previewingClip) ? A.previewingClip() : null;

  const setPl  = (patch) => { if (editPl)  lib.updatePlaylist(editPl.id, patch); };
  const setStr = (patch) => { if (editStr) lib.updateStream(editStr.id, patch); };

  // --- audition helpers ------------------------------------------------------------------
  const isAuditioning = (id) => !!(auditionOf && auditionOf.entryId === id && auditionOf.playing);
  const toggleAudition = (e) => {
    if (!A || !A.auditionPlaylist) return;
    if (auditionOf && auditionOf.entryId === e.id) A.auditionToggle();
    else A.auditionPlaylist(e, { clips: clipById });
  };
  const toggleClip = (assetId) => {
    if (!A || !A.previewClip) return;
    if (previewingClip === assetId) A.stopClipPreview(); else A.previewClip(assetId);
  };

  // --- browse ----------------------------------------------------------------------------
  const q = query.trim().toLowerCase();
  const inScope = (x) => q ? x.name.toLowerCase().includes(q) : (folder === "all" || x.folder === folder);
  const visiblePl  = playlists.filter(inScope);
  const visibleStr = streams.filter(inScope);
  const cards = visiblePl.map(p => ({ kind: "playlist", rec: p }))
                  .concat(visibleStr.map(s => ({ kind: "stream", rec: s })));

  const selRec = selKind === "stream" ? streams.find(s => s.id === selId)
               : selKind === "playlist" ? playlists.find(p => p.id === selId) : null;

  const totalDuration = (p) => {
    let t = 0, known = false;
    p.tracks.forEach(tr => { const c = clipById[tr.assetId]; if (c && c.duration) { t += c.duration; known = true; } });
    return known ? ambFmtDur(t) : "—";
  };
  const trackNoun = (n) => tp("{count} track", "{count} tracks", n);

  const openEdit = (kind, id) => {
    setEditId(id); setRenaming(false);
    setView(kind === "stream" ? "editStream" : "edit");
    setCheck(null);
  };

  // A playlist made while a bed is waiting for one attaches to it IMMEDIATELY. Opening the
  // library from an empty bed says "choose what this plays", and making a new one is choosing
  // — requiring a separate trip back to browse to press "Use for…" is how you end up with a
  // fully authored playlist and a silent region, which is exactly what happened.
  const newPlaylist = () => {
    const p = lib.createPlaylist({ name: t("New Playlist"), folder: folder === "all" ? null : folder });
    if (!p) return;
    setSelKind("playlist"); setSelId(p.id);
    if (layerId && !layerHas) assignEntry("playlist", p.id, false);
    openEdit("playlist", p.id);
  };
  const newStream = () => {
    const s = lib.createStream({ name: t("New Stream"), folder: folder === "all" ? null : folder });
    if (!s) return;
    setSelKind("stream"); setSelId(s.id);
    if (layerId && !layerHas) assignEntry("stream", s.id, false);
    openEdit("stream", s.id);
  };
  const removeCard = (kind, rec) => {
    if (!window.confirm(t("Delete \"{name}\"?\n\nAny Ambience layer using it will be left unassigned.", { name: rec.name }))) return;
    if (kind === "stream") lib.removeStream(rec.id); else lib.removePlaylist(rec.id);
    if (selId === rec.id) { setSelKind(null); setSelId(null); }
    if (editId === rec.id) setView("browse");
  };

  // What the opening layer plays right now — so the panel can say "this IS the one" rather
  // than offering to assign something already assigned, and so a freshly-made playlist can
  // attach itself to a bed that has nothing (see newPlaylist).
  const layerParams = (layer && layer.bed && layer.bed.params) || null;
  const layerHas = layerParams ? (layerParams.playlistId || layerParams.streamId || null) : null;

  const assignEntry = (kind, id, close) => {
    if (!layerId || !id) return;
    lib.assign(layerId, kind, id);
    if (close !== false) { onClose(); return; }
    force();   //the layer stack is not one of this panel's subscriptions; nudge it by hand
  };
  const assign = () => { if (selRec) assignEntry(selKind, selRec.id); };

  const browseBody = () => (
    <div className="mbody">
      <div className="nav">
        <div className="group">{t("Library")}</div>
        <div className={`nitem ${folder === "all" ? "active" : ""}`} onClick={() => setFolder("all")}>
          <I.Folder /><span>{t("All")}</span><span className="count">{playlists.length + streams.length}</span>
        </div>
        {folders.map(f => {
          const n = playlists.filter(p => p.folder === f.id).length + streams.filter(s => s.folder === f.id).length;
          return (
            <div key={f.id} className={`nitem ${folder === f.id ? "active" : ""}`}
                 onClick={() => setFolder(f.id)}
                 onDoubleClick={() => { const v = window.prompt(t("Rename folder"), f.name); if (v) lib.renameFolder(f.id, v.trim()); }}>
              <I.Folder />
              <span style={{ flex: 1, minWidth: 0, overflow: "hidden", textOverflow: "ellipsis" }}>{f.name}</span>
              <span className="count">{n}</span>
              <button className="x" title={t("Delete folder (its contents stay, unfiled)")} style={{ marginLeft: 2 }}
                      onClick={(e) => { e.stopPropagation(); if (window.confirm(t("Delete folder \"{name}\"? Its playlists stay, unfiled.", { name: f.name }))) { lib.deleteFolder(f.id); if (folder === f.id) setFolder("all"); } }}>
                <I.Close />
              </button>
            </div>
          );
        })}
        <div style={{ flex: 1 }} />
        <button className="btn sm" style={{ margin: 8 }}
                onClick={() => { const v = window.prompt(t("Folder name"), t("New Folder")); if (v) lib.createFolder(v.trim()); }}>
          <I.Plus /> {t("Folder")}</button>
      </div>

      <div className="gallery">
        <div className="ghead">
          <div className="search">
            <I.Search />
            <input value={query} onChange={(e) => setQuery(e.target.value)}
                   placeholder={t("Search all playlists and streams…")}
                   style={{ background: "transparent", border: "none", outline: "none", color: "var(--text)", fontSize: 12, width: "100%" }} />
          </div>
          <button className="btn sm" style={{ whiteSpace: "nowrap", flexShrink: 0 }} onClick={newPlaylist}><I.Plus /> {t("Playlist")}</button>
          <button className="btn sm" style={{ whiteSpace: "nowrap", flexShrink: 0 }} onClick={newStream}><I.Plus /> {t("Stream")}</button>
        </div>

        <div style={{ padding: 10, overflowY: "auto", minHeight: 0, display: "flex", flexDirection: "column", gap: 4 }}>
          {cards.map(({ kind, rec }) => {
            const selected = selId === rec.id && selKind === kind;
            const stream = kind === "stream";
            const playing = stream ? (A && A.previewingStream && A.previewingStream() === rec.id) : isAuditioning(rec.id);
            return (
              <div key={rec.id} onClick={() => { setSelKind(kind); setSelId(rec.id); }}
                   onDoubleClick={() => openEdit(kind, rec.id)}
                   style={{ display: "flex", alignItems: "center", gap: 8, height: 38, padding: "0 8px",
                            borderRadius: 4, cursor: "pointer",
                            background: selected ? "var(--accent-soft)" : "var(--bg-panel-2)",
                            border: "1px solid " + (selected ? "var(--accent)" : "var(--border)") }}>
                <span style={{ width: 8, height: 8, borderRadius: 2, flex: "0 0 auto", background: rec.color }} />
                <div style={{ flex: 1, minWidth: 0, fontSize: 11.5, color: "var(--text)",
                              whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>{rec.name}</div>
                <div style={{ fontSize: 9.5, color: "var(--text-faint)", fontFamily: "var(--font-mono)", whiteSpace: "nowrap" }}>
                  {stream ? t("live stream") : `${trackNoun(rec.tracks.length)} · ${totalDuration(rec)}`}
                </div>
                <AmbRound on={playing} title={t("Preview")}
                          onClick={(e) => { e.stopPropagation(); stream ? (A && A.previewStream && A.previewStream(rec)) : toggleAudition(rec); }}>
                  {playing ? <I.Pause /> : <I.Play />}
                </AmbRound>
                <button className="x" title={t("Delete")} onClick={(e) => { e.stopPropagation(); removeCard(kind, rec); }}>
                  <I.Trash />
                </button>
              </div>
            );
          })}
          {!cards.length && (
            <div style={{ padding: "40px 20px", textAlign: "center" }}>
              <div style={{ fontSize: 12.5, color: "var(--text)", marginBottom: 6 }}>
                {playlists.length + streams.length ? t("Nothing matches.") : t("No playlists yet.")}
              </div>
              <div style={{ fontSize: 11, color: "var(--text-faint)", lineHeight: 1.5, maxWidth: 340, margin: "0 auto" }}>
                {playlists.length + streams.length
                  ? t("Try a different folder or search.")
                  : t("A playlist is a named set of sounds an Ambience layer plays — a forest bed, a village's music, a cave's drips. Build one once and paint it anywhere.")}
              </div>
              {!(playlists.length + streams.length) && (
                <button className="btn primary" style={{ marginTop: 14 }} onClick={newPlaylist}><I.Plus /> {t("New Playlist")}</button>
              )}
            </div>
          )}
        </div>
      </div>

      <div className="preview">
        {selRec ? (
          <>
            <div style={{ height: 110, flex: "0 0 auto", background: selRec.color }} />
            <div style={{ padding: "10px 12px", flex: "0 0 auto" }}>
              <div style={{ fontSize: 9.5, color: "var(--text-faint)", textTransform: "uppercase", letterSpacing: ".08em" }}>
                {selKind === "stream" ? t("Stream") : t("Playlist")}
              </div>
              <div style={{ fontSize: 14, color: "var(--text)", margin: "3px 0 8px" }}>{selRec.name}</div>
              <div style={{ display: "flex", flexDirection: "column", gap: 5, fontSize: 10.5, color: "var(--text-dim)" }}>
                {ambIsStream(selRec) ? (
                  <><div>{t("Live stream")}</div><div>{t("Volume {pct}%", { pct: Math.round(selRec.volume * 100) })}</div></>
                ) : (
                  <>
                    <div>{selRec.mode === "together" ? t("Loop together") : t("Play through")}</div>
                    <div>{trackNoun(selRec.tracks.length)} · {totalDuration(selRec)}</div>
                  </>
                )}
              </div>
            </div>
            <div style={{ padding: "0 12px", flex: 1, minHeight: 0, overflowY: "auto" }}>
              {selKind === "stream" ? (
                <>
                  <div style={{ fontSize: 9, color: "var(--text-faint)", textTransform: "uppercase", letterSpacing: ".06em", marginBottom: 4 }}>{t("URL")}</div>
                  <div style={{ fontSize: 10, color: "var(--text-dim)", fontFamily: "var(--font-mono)", wordBreak: "break-all" }}>
                    {selRec.url || t("(no URL set)")}
                  </div>
                </>
              ) : (
                <>
                  <div style={{ fontSize: 9, color: "var(--text-faint)", textTransform: "uppercase", letterSpacing: ".06em", marginBottom: 4 }}>{t("Sounds")}</div>
                  {selRec.tracks.map((t, i) => (
                    <div key={i} style={{ fontSize: 10.5, color: "var(--text-dim)", padding: "3px 0",
                                          whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>
                      {(clipById[t.assetId] || {}).name || t.assetId}
                    </div>
                  ))}
                  {!selRec.tracks.length && <div style={{ fontSize: 10.5, color: "var(--text-faint)" }}>{t("No sounds yet.")}</div>}
                </>
              )}
            </div>
            <div style={{ padding: "10px 12px", borderTop: "1px solid var(--border-soft)",
                          display: "flex", flexDirection: "column", gap: 6, flex: "0 0 auto" }}>
              <button className="btn" style={{ justifyContent: "center" }} onClick={() => openEdit(selKind, selRec.id)}>
                <I.Edit /> {selKind === "stream" ? t("Edit stream…") : t("Edit playlist…")}
              </button>
            </div>
          </>
        ) : (
          <div style={{ flex: 1, display: "flex", alignItems: "center", justifyContent: "center",
                        color: "var(--text-faint)", fontSize: 11, padding: 20, textAlign: "center" }}>{t("Select a playlist or stream to preview and assign it.")}</div>
        )}
      </div>
    </div>
  );

  // --- edit: the mode cards ---------------------------------------------------------------
  const modeCard = (mode, icon, title, blurb) => {
    const on = editPl && editPl.mode === mode;
    return (
      <div onClick={() => setPl({ mode })}
           style={{ borderRadius: 5, padding: "10px 12px", cursor: "pointer",
                    border: "1px solid " + (on ? "var(--accent)" : "var(--border)"),
                    background: on ? "var(--accent-soft)" : "transparent" }}>
        <div style={{ fontSize: 12, marginBottom: 3, display: "flex", alignItems: "center", gap: 6,
                      color: on ? "var(--accent-text)" : "var(--text)" }}>
          {icon}{title}
        </div>
        <div style={{ fontSize: 10, color: "var(--text-dim)", lineHeight: 1.4 }}>{blurb}</div>
      </div>
    );
  };

  // --- edit: one track row ----------------------------------------------------------------
  // "absent" | "analysing" | "ready" | "failed" for a synthesised track.
  const synthState = (t) => (!t.synth || t.synth === "none" || !B.textures)
    ? "none" : B.textures.status(t.assetId, t.synth);

  const trackRow = (trk, i) => {
    const clip = clipById[trk.assetId];
    const isStream = !!(clip && clip.config && clip.config.stream);
    const previewing = previewingClip === trk.assetId;
    const setTrack = (patch) => {
      const next = editPl.tracks.slice();
      next[i] = Object.assign({}, next[i], patch);
      setPl({ tracks: next });
    };
    const move = (from, to) => {
      if (from === to || from < 0 || to < 0) return;
      const next = editPl.tracks.slice();
      next.splice(to, 0, next.splice(from, 1)[0]);
      setPl({ tracks: next });
    };
    const synth = SYNTH_OPTS.find(([k]) => k === trk.synth) || SYNTH_OPTS[0];

    return (
      <div key={i} draggable
           onDragStart={() => { dragId.current = i; }}
           onDragEnter={() => setDragOver(i)}
           onDragOver={(e) => e.preventDefault()}
           onDrop={(e) => { e.preventDefault(); move(dragId.current, i); dragId.current = null; setDragOver(null); }}
           onDragEnd={() => { dragId.current = null; setDragOver(null); }}
           style={{ display: "flex", alignItems: "center", gap: 8, padding: "7px 8px", marginBottom: 4,
                    borderRadius: 4, background: "var(--bg-panel-2)",
                    borderTop: "3px solid " + (dragOver === i && dragId.current !== i ? "var(--accent)" : "transparent") }}>
        <span className="handle" style={{ color: "var(--text-faint)", cursor: "grab", display: "flex" }}><I.Grip /></span>
        {/* A position number only in Play through — in Loop together everything plays at once,
            so numbering the rows would promise an order that does not exist. */}
        {editPl.mode === "through" && (
          <span style={{ width: 16, textAlign: "center", fontFamily: "var(--font-mono)", fontSize: 10, color: "var(--text-faint)" }}>{i + 1}</span>
        )}
        <div style={{ width: 28, height: 28, borderRadius: 3, background: "#0e1014", flex: "0 0 auto",
                      display: "grid", placeItems: "center", overflow: "hidden" }}>
          {clip && clip.thumbnail
            ? <img src={clip.thumbnail} alt="" style={{ width: "100%", height: "100%", objectFit: "cover" }} />
            : <span style={{ color: "var(--text-faint)", display: "flex" }}>{isStream ? <I.Radio /> : <I.Sound />}</span>}
        </div>
        <div style={{ flex: 1, minWidth: 0 }}>
          <div style={{ fontSize: 11.5, color: clip ? "var(--text)" : "var(--danger)",
                        whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>
            {clip ? clip.name : t("missing clip · {id}", { id: trk.assetId })}
          </div>
          <div style={{ fontSize: 9.5, color: "var(--text-faint)", fontFamily: "var(--font-mono)" }}>
            {isStream ? t("live") : ambFmtDur(clip && clip.duration)}
            {trk.synth !== "none" && (
              // The synthesis state, said plainly. "analysing" is the one that matters: until
              // it finishes the track plays as an ordinary loop, and silently looking like a
              // texture while sounding like a loop is exactly the confusion to avoid.
              <span title={t(synth[2])} style={{ color: synthState(trk) === "failed" ? "var(--danger)"
                                                   : synthState(trk) === "ready" ? "var(--accent-text)"
                                                   : "var(--warn)" }}>
                {" · " + t(synth[1]).toLowerCase()}
                {synthState(trk) === "analysing" ? " " + t("(analysing…)")
                  : synthState(trk) === "failed" ? " " + t("(failed — playing as a loop)")
                  : synthState(trk) === "absent" ? " " + t("(not analysed)") : ""}
              </span>
            )}
          </div>
        </div>

        <div style={{ display: "flex", alignItems: "center", gap: 4, flex: "0 0 auto" }} title={t("Volume")}>
          <span style={{ fontSize: 9, color: "var(--text-dim)", width: 30, textAlign: "right", fontFamily: "var(--font-mono)" }}>
            {Math.round(trk.volume * 100)}%
          </span>
          <div style={{ width: 64 }}>
            <AmbBar height={12} pct={(trk.volume / 2) * 100} color="var(--accent-soft)"
                    onScrub={(f) => setTrack({ volume: Math.round(f * 200) / 100 })} />
          </div>
        </div>

        {/* Semitones, not a rate. The manifest stores a playbackRate; nobody can author "×1.06". */}
        <div style={{ display: "flex", alignItems: "center", gap: 2, flex: "0 0 auto" }} title={t("Pitch, in semitones")}>
          <button className="btn sm" style={{ padding: "0 5px" }}
                  onClick={() => setTrack({ semitones: Math.max(-12, trk.semitones - 1) })}>−</button>
          <span style={{ fontSize: 9.5, color: "var(--text-dim)", width: 34, textAlign: "center", fontFamily: "var(--font-mono)" }}>
            {ambSigned(trk.semitones)} st
          </span>
          <button className="btn sm" style={{ padding: "0 5px" }}
                  onClick={() => setTrack({ semitones: Math.min(12, trk.semitones + 1) })}>+</button>
        </div>

        {/* Change how this track is synthesised without removing and re-adding it — the old
            inspector's only way to change anything about a track was to delete it. */}
        <div className="seg" style={{ flex: "0 0 auto", width: 108 }} title={t(synth[2])}>
          {SYNTH_OPTS.map(([k, label, title]) => (
            <div key={k} className={`opt ${trk.synth === k ? "active" : ""}`} title={t(title)}
                 onClick={() => {
                   setTrack({ synth: k });
                   if (k !== "none" && B.textures) B.textures.analyse(trk.assetId, k);
                 }}>{t(label)}</div>
          ))}
        </div>

        <AmbRound on={previewing} title={t("Preview this track")} onClick={() => toggleClip(trk.assetId)}>
          {previewing ? <I.Pause /> : <I.Play />}
        </AmbRound>
        <button className="x" title={t("Remove")} onClick={() => setPl({ tracks: editPl.tracks.filter((_, j) => j !== i) })}>
          <I.Close />
        </button>

        {/* A stream in Play through has no end of its own, so the playlist would pin on it. */}
        {editPl.mode === "through" && isStream && (
          <div style={{ flexBasis: "100%", display: "flex", gap: 6, alignItems: "center", paddingLeft: 26, marginTop: 4 }}>
            <span style={{ fontSize: 10, color: "var(--text-dim)" }}>{t("Play for")}</span>
            <input className="inp sm" type="number" min={0} style={{ width: 64 }}
                   value={trk.advanceAfterSec != null ? trk.advanceAfterSec : ""} placeholder="∞"
                   onChange={(e) => setTrack({ advanceAfterSec: e.target.value === "" ? undefined : +e.target.value })} />
            <span style={{ fontSize: 10, color: "var(--text-faint)" }}>{t("sec — a stream never ends on its own")}</span>
          </div>
        )}
      </div>
    );
  };

  // --- edit: situations -------------------------------------------------------------------
  const situationsSummary = (c) => {
    const parts = [];
    if (c.timeOfDay.length) parts.push(c.timeOfDay.map((x) => t(x)).join("/"));
    if (c.weather.length) parts.push(c.weather.map((x) => t(x)).join("/"));
    if (c.waterZone.length) parts.push(c.waterZone.map((x) => t(x)).join("/"));
    if (c.windEnabled) parts.push(t("wind {min}–{max} km/h", { min: c.windMin, max: c.windMax }));
    return parts.length ? parts.join(" · ") : t("Always");
  };

  const editBody = () => {
    if (!editPl) return <div className="mbody" style={{ gridTemplateColumns: "1fr", padding: 20 }}>{t("This playlist no longer exists.")}</div>;
    const c = editPl.condition;
    const patchCond = (p) => setPl({ condition: Object.assign({}, c, p) });
    const through = editPl.mode === "through";
    const aud = (auditionOf && auditionOf.entryId === editPl.id) ? auditionOf : null;

    return (
      <div className="mbody" style={{ gridTemplateColumns: "1fr", gridTemplateRows: "auto 1fr auto", minHeight: 0 }}>
        <div style={{ padding: "12px 16px", borderBottom: "1px solid var(--border-soft)", overflowY: "auto" }}>
          <div style={{ display: "flex", alignItems: "center", gap: 12, marginBottom: 12 }}>
            <button title={t("Colour")} onClick={() => { setColorReturn("edit"); setView("color"); }}
                    style={{ width: 26, height: 26, borderRadius: 5, flex: "0 0 auto", cursor: "pointer",
                             background: editPl.color, border: "1px solid var(--border)" }} />
            {renaming ? (
              <input className="inp" autoFocus value={nameDraft} style={{ fontSize: 14, flex: 1 }}
                     onChange={(e) => setNameDraft(e.target.value)}
                     onBlur={() => { const v = nameDraft.trim(); if (v) setPl({ name: v }); setRenaming(false); }}
                     onKeyDown={(e) => { if (e.key === "Enter") e.target.blur(); if (e.key === "Escape") setRenaming(false); }} />
            ) : (
              <div onClick={() => { setNameDraft(editPl.name); setRenaming(true); }} title={t("Click to rename")}
                   style={{ fontSize: 15, color: "var(--text)", cursor: "text", flex: 1, minWidth: 0,
                            whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>{editPl.name}</div>
            )}
            <button className="btn sm" title={t("Duplicate this playlist")}
                    onClick={() => { const d = lib.duplicatePlaylist(editPl.id); if (d) setEditId(d.id); }}>
              <I.Duplicate /> {t("Duplicate")}</button>
          </div>

          {/* The most consequential control in the panel: it decides whether this is a place's
              background or a jukebox. Two cards with a sentence each, not a dropdown. */}
          <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 8 }}>
            {modeCard("together", <I.Together />, t("Loop together"),
                      t("Every track plays at once, looping. A place's background."))}
            {modeCard("through", <I.Play />, t("Play through"),
                      t("One track at a time, fading between."))}
          </div>

          <div style={{ display: "flex", gap: 20, marginTop: 12, alignItems: "center", flexWrap: "wrap" }}>
            <AmbToggle on={editPl.acoustics} onChange={(v) => setPl({ acoustics: v })} label="Reacts to acoustics"
                       title={t("Off, this surrounds you unchanged wherever you are — what music wants. On, it picks up the room: a forest bed heard from inside a cave gets the cave, and comes from the direction of the opening.")} />
            {through && <AmbToggle on={editPl.order === "shuffle"} label="Shuffle order"
                                   onChange={(v) => setPl({ order: v ? "shuffle" : "ordered" })} />}
          </div>

          {through && (
            <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr 1fr", gap: 16, marginTop: 10 }}>
              <Slider label="Crossfade" value={editPl.crossfadeSec} min={0} max={15} unit="s"
                      onChange={(x) => setPl({ crossfadeSec: x })} />
              <Slider label="Gap — shortest" value={editPl.gapSec[0]} min={0} max={60} unit="s"
                      onChange={(x) => setPl({ gapSec: [x, Math.max(x, editPl.gapSec[1])] })} />
              <Slider label="Gap — longest" value={editPl.gapSec[1]} min={0} max={60} unit="s"
                      onChange={(x) => setPl({ gapSec: [Math.min(x, editPl.gapSec[0]), x] })} />
            </div>
          )}

          <div style={{ marginTop: 12, borderTop: "1px solid var(--border-soft)", paddingTop: 10 }}>
            <div onClick={() => setSitOpen(!sitOpen)}
                 style={{ display: "flex", alignItems: "center", gap: 6, cursor: "pointer", fontSize: 10.5, color: "var(--text-dim)" }}>
              <span style={{ display: "flex", color: "var(--text-faint)" }}><I.Chev dir={sitOpen ? "down" : "right"} /></span>
              <span>{t("Situations")}</span>
              <span style={{ color: "var(--text-faint)" }}>· {situationsSummary(c)}</span>
            </div>
            {sitOpen && (
              <div style={{ marginTop: 6 }}>
                <CheckSet label="Time of day" options={COND_TIME_OPTS} values={c.timeOfDay} onChange={(v) => patchCond({ timeOfDay: v })} />
                <CheckSet label="Weather" options={COND_WEATHER_OPTS} values={c.weather} onChange={(v) => patchCond({ weather: v })} />
                <CheckSet label="Water zone" options={COND_WATER_OPTS} values={c.waterZone} onChange={(v) => patchCond({ waterZone: v })} />
                <RangeCond label="Wind velocity" enabled={c.windEnabled} onToggle={(b) => patchCond({ windEnabled: b })}
                           min={c.windMin} max={c.windMax} lo={0} hi={120} unit=" km/h"
                           onMinChange={(x) => patchCond({ windMin: x })} onMaxChange={(x) => patchCond({ windMax: x })} />
                <div className="opt-note" style={{ fontSize: 10, color: "var(--text-faint)", lineHeight: 1.4, marginTop: 4 }}>
                  {rich("Nothing ticked means \"always\". The game reports the situation at runtime; in the editor, set it in the Listen panel's <b>Preview as</b>.")}
                </div>
              </div>
            )}
          </div>
        </div>

        <div style={{ overflowY: "auto", padding: "10px 16px", minHeight: 0 }}>
          <div style={{ fontSize: 9.5, color: "var(--text-faint)", textTransform: "uppercase",
                        letterSpacing: ".06em", marginBottom: 8 }}>
            {t("Tracks")} · {trackNoun(editPl.tracks.length)}
          </div>
          {editPl.tracks.map(trackRow)}
          {!editPl.tracks.length && (
            <div style={{ fontSize: 11, color: "var(--text-faint)", padding: "8px 0" }}>{t("Nothing here yet. Add a sound to start the bed.")}</div>
          )}
          <button className="btn" style={{ marginTop: 8 }} onClick={() => { setPicks({}); setView("addSound"); }}>
            <I.Plus /> {t("Add sound")}</button>
        </div>

        {/* Audition. Randomness and fades you cannot hear cannot be tuned. */}
        <div style={{ borderTop: "1px solid var(--border-soft)", padding: "8px 16px", background: "var(--bg-panel-2)",
                      display: "flex", alignItems: "center", gap: 8, flex: "0 0 auto" }}>
          <AmbRound title={t("Previous")} disabled={!through} onClick={() => A && A.auditionPrev && A.auditionPrev()}><I.Prev /></AmbRound>
          <AmbRound big on={!!(aud && aud.playing)} title={t("Play / pause")} onClick={() => toggleAudition(editPl)}>
            {aud && aud.playing ? <I.Pause /> : <I.Play />}
          </AmbRound>
          <AmbRound title={t("Stop")} onClick={() => A && A.auditionStop && A.auditionStop()}><I.Stop /></AmbRound>
          <AmbRound title={t("Next")} disabled={!through} onClick={() => A && A.auditionNext && A.auditionNext()}><I.Next /></AmbRound>
          <div style={{ width: 1, alignSelf: "stretch", background: "var(--border)" }} />
          <div style={{ minWidth: 110, fontSize: 10.5, color: "var(--text)", whiteSpace: "nowrap",
                        overflow: "hidden", textOverflow: "ellipsis" }}>
            {aud && aud.name ? aud.name : (through ? "—" : `${trackNoun(editPl.tracks.length)} together`)}
          </div>
          <AmbBar pct={aud ? aud.progress * 100 : 0} onScrub={through && A && A.auditionSeek ? (f) => A.auditionSeek(f) : null} />
          <div style={{ fontSize: 9.5, color: "var(--text-faint)", fontFamily: "var(--font-mono)", whiteSpace: "nowrap" }}>
            {aud ? `${ambFmtDur(aud.progress * (aud.duration || 0))} / ${ambFmtDur(aud.duration)}` : "0:00"}
          </div>
        </div>
      </div>
    );
  };

  // --- editStream -------------------------------------------------------------------------
  const runCheck = () => {
    if (!editStr || !editStr.url.trim() || !A || !A.checkStream) return;
    setCheck({ state: "busy", label: t("Checking…") });
    A.checkStream(editStr.url.trim()).then((r) => {
      // Three honest states. The editor relays through the dev server, so authoring works
      // either way — the question this answers is whether a COMPILED BUILD will be silent.
      if (!r.ok) setCheck({ state: "red", label: t("Unreachable ({status})", { status: r.status || t("no response") }) });
      else if (r.corsOk) setCheck({ state: "green", label: t("Sends CORS — will play in a shipped build") });
      else if (editStr.relay.trim()) setCheck({ state: "amber", label: t("No CORS, but you have set a relay — that relay must be live in the build") });
      else setCheck({ state: "red", label: t("No CORS and no relay — SILENT in a shipped build") });
    }, () => setCheck({ state: "red", label: t("Check failed") }));
  };
  const CHECK_COLOR = { green: "var(--good)", amber: "var(--warn)", red: "var(--danger)", busy: "var(--text-faint)" };

  const streamBody = () => {
    if (!editStr) return <div className="mbody" style={{ gridTemplateColumns: "1fr", padding: 20 }}>{t("This stream no longer exists.")}</div>;
    const playing = !!(A && A.previewingStream && A.previewingStream() === editStr.id);
    return (
      <div className="mbody" style={{ gridTemplateColumns: "1fr", gridTemplateRows: "auto 1fr auto", minHeight: 0 }}>
        <div style={{ padding: "12px 16px", borderBottom: "1px solid var(--border-soft)",
                      display: "flex", alignItems: "center", gap: 12 }}>
          <button title={t("Colour")} onClick={() => { setColorReturn("editStream"); setView("color"); }}
                  style={{ width: 26, height: 26, borderRadius: 5, flex: "0 0 auto", cursor: "pointer",
                           background: editStr.color, border: "1px solid var(--border)" }} />
          {renaming ? (
            <input className="inp" autoFocus value={nameDraft} style={{ fontSize: 14, flex: 1 }}
                   onChange={(e) => setNameDraft(e.target.value)}
                   onBlur={() => { const v = nameDraft.trim(); if (v) setStr({ name: v }); setRenaming(false); }}
                   onKeyDown={(e) => { if (e.key === "Enter") e.target.blur(); if (e.key === "Escape") setRenaming(false); }} />
          ) : (
            <div onClick={() => { setNameDraft(editStr.name); setRenaming(true); }} title={t("Click to rename")}
                 style={{ fontSize: 15, color: "var(--text)", cursor: "text", flex: 1, minWidth: 0,
                          whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>{editStr.name}</div>
          )}
        </div>

        <div style={{ padding: 20, display: "flex", flexDirection: "column", gap: 14, maxWidth: 520, overflowY: "auto" }}>
          <div>
            <div style={{ fontSize: 10.5, color: "var(--text-dim)", marginBottom: 5 }}>{t("Stream URL")}</div>
            <input className="inp" style={{ width: "100%" }} placeholder={t("https://…")} value={editStr.url}
                   onChange={(e) => { setStr({ url: e.target.value }); setCheck(null); }} />
          </div>
          <div>
            <div style={{ fontSize: 10.5, color: "var(--text-dim)", marginBottom: 5 }}>{t("Relay through (optional)")}</div>
            <input className="inp" style={{ width: "100%" }} placeholder={t("https://my-relay.example/?url={url}")} value={editStr.relay}
                   onChange={(e) => { setStr({ relay: e.target.value }); setCheck(null); }} />
          </div>
          <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
            <button className="btn" disabled={!editStr.url.trim()} onClick={runCheck}>{t("Check stream")}</button>
            {check && (
              <div style={{ display: "flex", alignItems: "center", gap: 6, fontSize: 10.5, color: CHECK_COLOR[check.state] }}>
                <span style={{ width: 8, height: 8, borderRadius: "50%", flex: "0 0 auto", background: CHECK_COLOR[check.state] }} />
                {check.label}
              </div>
            )}
          </div>
          <div style={{ fontSize: 10, color: "var(--text-faint)", lineHeight: 1.5 }}>
            {rich("Most radio endpoints send no CORS header, which makes them silent in a shipped build unless relayed. The editor relays through its own dev server, so a stream can sound fine here and be silent once compiled — that is what <b>Check stream</b> is for. Streams have no duration and can't be reordered or scrubbed; just volume and on/off.")}
          </div>
          <Slider label="Volume" value={Math.round(editStr.volume * 100)} min={0} max={200} unit="%"
                  onChange={(x) => setStr({ volume: x / 100 })} />
        </div>

        <div style={{ borderTop: "1px solid var(--border-soft)", padding: "8px 16px", background: "var(--bg-panel-2)",
                      display: "flex", alignItems: "center", gap: 10, flex: "0 0 auto" }}>
          <AmbRound big on={playing} title={t("Play / pause")} disabled={!editStr.url.trim()}
                    onClick={() => A && A.previewStream && A.previewStream(editStr)}>
            {playing ? <I.Pause /> : <I.Play />}
          </AmbRound>
          {playing && <span style={{ width: 7, height: 7, borderRadius: "50%", background: "var(--danger)", flex: "0 0 auto" }} />}
          <div style={{ fontSize: 10.5, color: "var(--text-dim)" }}>{playing ? t("Playing (preview)") : t("Stopped")}</div>
        </div>
      </div>
    );
  };

  // --- addSound ---------------------------------------------------------------------------
  const soundFolders = (B && B.soundFolders && B.soundFolders.getFolders && B.soundFolders.getFolders()) || [];
  const sq = soundQuery.trim().toLowerCase();
  const visibleClips = clips.filter(a => sq ? a.name.toLowerCase().includes(sq)
                                            : (soundFolder === "all" || a.folder === soundFolder));
  const pickIds = Object.keys(picks);

  // Freshly imported clips are pre-selected, because "Import…" from inside Add sound means
  // "I want THESE in the playlist" — landing them in the library unselected would make the
  // author hunt for the names they just picked in a file dialog.
  const onImportSounds = (e) => {
    const files = e.target.files;
    if (files && files.length && B && B.sounds && B.sounds.importFiles) {
      // importFiles reports a COUNT, not the assets, so diff the library around the call.
      const before = {}; clips.forEach(c => { before[c.id] = 1; });
      // Into the open folder, like the Sound Library's own Import.
      B.sounds.importFiles(files, { folder: soundFolder !== "all" ? soundFolder : null });
      const ids = ((B.sounds.getAssets && B.sounds.getAssets()) || [])
                    .filter(a => !before[a.id]).map(a => a.id);
      if (ids.length) setPicks(prev => {
        const n = Object.assign({}, prev);
        ids.forEach(id => { if (!n[id]) n[id] = { synth: "none" }; });
        return n;
      });
    }
    e.target.value = "";
  };

  // Same prompt-based create as the Sound Library; the new folder opens, so an Import right
  // after it files straight in.
  const newSoundFolder = () => {
    const v = window.prompt(t("Folder name"), t("New Folder"));
    if (v && B && B.soundFolders) setSoundFolder(B.soundFolders.createFolder(v.trim() || t("New Folder")));
  };

  const addSoundBody = () => (
    <div className="mbody" style={{ gridTemplateColumns: "170px 1fr 240px" }}>
      <div className="nav">
        <div className="group">{t("Sounds")}</div>
        <div className={`nitem ${soundFolder === "all" ? "active" : ""}`} onClick={() => setSoundFolder("all")}>
          <I.Folder /><span>{t("All Sounds")}</span><span className="count">{clips.length}</span>
        </div>
        {soundFolders.map(f => (
          <div key={f.id} className={`nitem ${soundFolder === f.id ? "active" : ""}`} onClick={() => setSoundFolder(f.id)}>
            <I.Folder /><span style={{ flex: 1, minWidth: 0, overflow: "hidden", textOverflow: "ellipsis" }}>{f.name}</span>
            <span className="count">{clips.filter(a => a.folder === f.id).length}</span>
          </div>
        ))}
        <div style={{ flex: 1 }} />
        <button className="btn sm" style={{ margin: "8px 8px 0" }} onClick={newSoundFolder}>
          <I.Plus /> {t("Folder")}</button>
        {/* Imports INLINE rather than dispatching aland:open-sounds. The app holds one modal
            at a time, so opening the sound browser tore this panel down mid-playlist and its
            "use this clip" wired back to the active TOOL, not to the playlist that asked. The
            file dialog is all the sound browser was contributing here anyway; new clips show
            up in the list on the next render (this panel subscribes to B.sounds). */}
        <input ref={soundFileRef} type="file" accept="audio/*,.wav,.mp3,.ogg,.flac,.m4a,.aac"
               multiple style={{ display: "none" }} onChange={onImportSounds} />
        <button className="btn sm" style={{ margin: 8 }}
                onClick={() => soundFileRef.current && soundFileRef.current.click()}>
          <I.Import /> {t("Import…")}</button>
      </div>

      <div className="gallery">
        <div className="ghead">
          <div className="search">
            <I.Search />
            <input value={soundQuery} onChange={(e) => setSoundQuery(e.target.value)} placeholder={t("Search sounds…")}
                   style={{ background: "transparent", border: "none", outline: "none", color: "var(--text)", fontSize: 12, width: "100%" }} />
          </div>
        </div>
        <div style={{ padding: "6px 10px 0", fontSize: 9.5, color: "var(--text-faint)" }}>{t("Click to select one · Shift-click to select several")}</div>
        <div style={{ padding: 10, display: "flex", flexDirection: "column", gap: 3, flex: 1, minHeight: 0, overflowY: "auto" }}>
          {visibleClips.map(a => {
            const picked = !!picks[a.id];
            const playing = previewingClip === a.id;
            return (
              <div key={a.id} onMouseDown={(e) => { if (e.shiftKey) e.preventDefault(); }}
                   onClick={(e) => {
                     setPicks(prev => {
                       if (e.shiftKey || e.altKey) {
                         const n = Object.assign({}, prev);
                         if (n[a.id]) delete n[a.id]; else n[a.id] = { synth: "none" };
                         return n;
                       }
                       const keys = Object.keys(prev);
                       if (keys.length === 1 && keys[0] === a.id) return {};
                       return { [a.id]: prev[a.id] || { synth: "none" } };
                     });
                   }}
                   style={{ display: "flex", alignItems: "center", gap: 8, height: 34, padding: "0 8px",
                            borderRadius: 3, cursor: "pointer", userSelect: "none",
                            background: picked ? "var(--accent-soft)" : "transparent",
                            border: "1px solid " + (picked ? "var(--accent)" : "transparent") }}>
                <AmbRound on={playing} title={t("Preview")} onClick={(e) => { e.stopPropagation(); toggleClip(a.id); }}>
                  {playing ? <I.Pause /> : <I.Play />}
                </AmbRound>
                <div style={{ flex: 1, minWidth: 0, fontSize: 11, color: "var(--text)",
                              whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>{a.name}</div>
                <div style={{ fontSize: 9.5, color: "var(--text-faint)", fontFamily: "var(--font-mono)" }}>
                  {ambFmtDur(a.duration)} · {(a.format || "audio").toUpperCase()}
                </div>
              </div>
            );
          })}
          {!visibleClips.length && (
            <div style={{ padding: "30px 10px", textAlign: "center", color: "var(--text-faint)", fontSize: 11 }}>
              {clips.length ? t("Nothing matches.") : t("No sounds imported yet — use Import…")}
            </div>
          )}
        </div>
      </div>

      <div className="preview" style={{ padding: 10 }}>
        <div style={{ fontSize: 9.5, color: "var(--text-faint)", textTransform: "uppercase",
                      letterSpacing: ".06em", marginBottom: 8 }}>
          {t("To add · {count}", { count: pickIds.length })}
        </div>
        <div style={{ display: "flex", flexDirection: "column", gap: 4, flex: 1, minHeight: 0, overflowY: "auto" }}>
          {pickIds.map(id => {
            const a = clipById[id]; if (!a) return null;
            const cur = picks[id].synth;
            return (
              <div key={id} style={{ padding: 6, borderRadius: 3, background: "var(--bg-panel-2)" }}>
                <div style={{ display: "flex", alignItems: "center", gap: 6, marginBottom: 5 }}>
                  <div style={{ flex: 1, minWidth: 0, fontSize: 10.5, color: "var(--text)",
                                whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>{a.name}</div>
                  <button className="x" onClick={() => setPicks(p => { const n = Object.assign({}, p); delete n[id]; return n; })}>
                    <I.Close />
                  </button>
                </div>
                <div className="seg">
                  {SYNTH_OPTS.map(([k, label, title]) => (
                    <div key={k} className={`opt ${cur === k ? "active" : ""}`} title={t(title)}
                         onClick={() => setPicks(p => Object.assign({}, p, { [id]: { synth: k } }))}>{t(label)}</div>
                  ))}
                </div>
              </div>
            );
          })}
          {!pickIds.length && <div style={{ fontSize: 10, color: "var(--text-faint)", padding: "8px 2px" }}>{t("Nothing selected yet.")}</div>}
        </div>
        <div style={{ fontSize: 9.5, color: "var(--text-faint)", lineHeight: 1.45, marginTop: 8, paddingTop: 8,
                      borderTop: "1px solid var(--border-soft)" }}>
          {rich("<b>Stat</b> and <b>Grain</b> make a short recording endless. Both analyse the clip once when you add it — that takes a moment, and only makes sense for textures.")}
        </div>
      </div>
    </div>
  );

  const confirmAdd = () => {
    if (!editPl || !pickIds.length) return;
    const added = pickIds.map(id => ({ assetId: id, volume: 1, semitones: 0, synth: picks[id].synth }));
    setPl({ tracks: editPl.tracks.concat(added) });
    // Kick the analysis now rather than at first playback: it is seconds of work over the
    // whole recording, and the moment the author confirms is the moment they are least
    // surprised to wait. The track plays as an ordinary loop until it lands.
    if (B.textures) added.forEach(t => {
      if (t.synth && t.synth !== "none") B.textures.analyse(t.assetId, t.synth);
    });
    setPicks({});
    setView("edit");
  };

  // --- color ------------------------------------------------------------------------------
  const applyColor = (hex) => {
    if (colorReturn === "editStream") setStr({ color: hex }); else setPl({ color: hex });
  };
  const colorBody = () => (
    <div className="mbody" style={{ gridTemplateColumns: "1fr", padding: 20, display: "block", overflowY: "auto" }}>
      <div style={{ fontSize: 10.5, color: "var(--text-dim)", marginBottom: 4 }}>{t("Ambience palette")}</div>
      <div style={{ fontSize: 10, color: "var(--text-faint)", marginBottom: 12, maxWidth: 460, lineHeight: 1.5 }}>{t("A dozen swatches rather than the whole spectrum, so a world's soundscape map reads semantically and stays legible where regions overlap.")}</div>
      <div style={{ display: "grid", gridTemplateColumns: "repeat(6,1fr)", gap: 10, maxWidth: 460 }}>
        {AMB_PALETTE.map(([name, hex]) => (
          <div key={hex} onClick={() => applyColor(hex)}
               style={{ display: "flex", flexDirection: "column", alignItems: "center", gap: 4, cursor: "pointer" }}>
            <div style={{ width: 44, height: 44, borderRadius: 6, background: hex,
                          border: "2px solid " + (entry && entry.color === hex ? "var(--text)" : "transparent") }} />
            <div style={{ fontSize: 9.5, color: "var(--text-dim)" }}>{name}</div>
          </div>
        ))}
      </div>
      <div style={{ marginTop: 20, maxWidth: 320 }}>
        <div style={{ fontSize: 10.5, color: "var(--text-dim)", marginBottom: 5 }}>{t("Custom hex")}</div>
        <div style={{ display: "flex", gap: 8 }}>
          <input className="inp" style={{ flex: 1, fontFamily: "var(--font-mono)" }} placeholder="#5a7a8a"
                 value={customHex} onChange={(e) => setCustomHex(e.target.value)} />
          <button className="btn" disabled={!/^#[0-9a-fA-F]{6}$/.test(customHex.trim())}
                  onClick={() => applyColor(customHex.trim().toLowerCase())}>{t("Use")}</button>
        </div>
      </div>
    </div>
  );

  // --- assembly ---------------------------------------------------------------------------
  const back = view === "browse" ? null
             : view === "addSound" ? () => setView("edit")
             : view === "color" ? () => setView(colorReturn)
             : () => setView("browse");

  let title = t("Playlists & Streams"), subtitle = null, body = null, foot = null;

  if (view === "browse") {
    body = browseBody();
    foot = (
      <>
        <span className="hint">
          {selRec ? selRec.name : (layerName ? t("Choose what {layer} plays", { layer: layerName }) : t("Double-click to edit"))}
        </span>
        <div className="grow" />
        <button className="btn" onClick={onClose}>{t("Cancel")}</button>
        <button className="btn primary" disabled={!selRec || !layerId} onClick={assign}>
          <I.Check /> {layerName ? t("Use for {layer}", { layer: layerName }) : t("Use this")}
        </button>
      </>
    );
  } else if (view === "edit" || view === "editStream") {
    const kind = view === "edit" ? "playlist" : "stream";
    const rec  = view === "edit" ? editPl : editStr;
    const mine = !!(rec && layerHas === rec.id);
    title = rec ? rec.name : (kind === "stream" ? t("Stream") : t("Playlist"));
    subtitle = layerName ? (mine ? t("playing on {layer}", { layer: layerName }) : t("not assigned to {layer}", { layer: layerName })) : null;
    body = view === "edit" ? editBody() : streamBody();
    // Every edit here writes through the moment it is made — the library is the document, and
    // a playlist is shared by every bed using it, so there is nothing to "apply". The footer
    // exists to say so, to get back to the library, and above all to carry the ASSIGNMENT:
    // an author who builds a playlist and closes the panel should not discover later that the
    // region they painted plays nothing.
    foot = (
      <>
        <span className="hint">
          {!layerName ? t("Changes save as you make them")
            : mine ? t("Changes save as you make them · {layer} plays this", { layer: layerName })
            : t("{layer} does not play this yet", { layer: layerName })}
        </span>
        <div className="grow" />
        <button className="btn" onClick={() => setView("browse")}>{t("Back to library")}</button>
        {(layerId && rec && !mine)
          ? <button className="btn primary" onClick={() => assignEntry(kind, rec.id)}>
              <I.Check /> {t("Use for {layer}", { layer: layerName })}
            </button>
          : <button className="btn primary" onClick={onClose}><I.Check /> {t("Done")}</button>}
      </>
    );
  } else if (view === "addSound") {
    title = t("Add sound");
    subtitle = editPl ? t("to {name}", { name: editPl.name }) : null;
    body = addSoundBody();
    foot = (
      <>
        <span className="hint">{pickIds.length ? t("{count} selected", { count: pickIds.length }) : t("Pick one or more sounds")}</span>
        <div className="grow" />
        <button className="btn" onClick={() => { setPicks({}); setView("edit"); }}>{t("Cancel")}</button>
        <button className="btn primary" disabled={!pickIds.length} onClick={confirmAdd}>
          <I.Check /> {pickIds.length > 1 ? t("Add {count} sounds", { count: pickIds.length }) : t("Add sound")}
        </button>
      </>
    );
  } else if (view === "color") {
    title = "Colour";
    subtitle = entry ? entry.name : null;
    body = colorBody();
    foot = (<><div className="grow" /><button className="btn primary" onClick={() => setView(colorReturn)}><I.Check /> {t("Done")}</button></>);
  }

  return <ModalShell title={title} subtitle={subtitle} icon={I.AreaEmit}
                     onBack={back} onClose={onClose} width={view === "edit" ? 900 : undefined}
                     body={body} foot={foot} />;
}

export { AmbienceLibraryModal };
