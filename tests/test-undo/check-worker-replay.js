//check-worker-replay.js — guards the off-thread undo fallback (2026-07-16).
//
//TerrainCompositor.recomputeAsync ships heavy full replays to a worker running
//LayerReplayJob, installs the result as cache/ckpt entries, then re-runs the sync
//recompute as pure hits. Here the "worker" is LayerReplayJob called in-process through
//a Promise (same code the real worker shell runs), gathered exactly the way
//layer-bridge._replayAsync gathers (base-or-live tile copies, plain ops). Checks:
//  • async end state is byte-identical to the sync recompute on a twin world
//    (tiles AND the recomposed live journal),
//  • the classifier actually dispatched a job (the freeze path went off-thread),
//  • the NEXT undo dispatches NO job (the installed boundary ckpt serves it).
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '../..');
const FILES = [
  'src/js/core/schema.js',
  'src/js/core/tile-math.js',
  'src/js/runtime/tools/registry.js',
  'src/js/runtime/tools/raise.js',
  'src/js/runtime/tools/smooth.js',
  'src/js/runtime/tools/SelectionMask.js',
  'src/js/runtime/streaming/TileCache.js',   //owns streaming.tileTouched (every height write)
  'src/js/runtime/tools/HeightField.js',
  'src/js/runtime/tools/BrushEngine.js',
  'src/js/runtime/tools/BrushTip.js',
  'src/js/runtime/layers/Operation.js',
  'src/js/runtime/layers/OpLog.js',
  'src/js/runtime/layers/LayerReplay.js',
  'src/js/runtime/layers/LayerReplayJob.js',
  'src/js/runtime/layers/TerrainCompositor.js'
];

function loadALand(){
  const ALand = {};
  for(const f of FILES) new Function('ALand', fs.readFileSync(path.resolve(ROOT, f), 'utf8'))(ALand);
  const L = ALand.runtime.layers;
  if(!L.normalizeBlend) L.normalizeBlend = b => b || 'add';
  if(!L.normalizeMask)  L.normalizeMask  = m => m || null;
  if(!L.maskActive)     L.maskActive     = () => false;
  return ALand;
}

const tileSize = 256, TILES = 4, maxLod = 2;

function makeWorld(ALand){
  const tm = ALand.core.tileMath;
  const map = new Map();
  const cache = { map, get(id){ const e = map.get(id); return e ? e.tile : null; } };
  const director = {
    _ready: true,
    heightSource: { tileSize, maxLod },
    heightCache: cache,
    mapJson: { bounds: { verticalRange: [0, 100] } },
    worldAuthority: { invalidateTile(){} },
    _modifiedHeightTiles: new Set(),
    _heightJournal: new Map(),
    _compBase: {},
    _onTilePreEdit(id, lod, tile){
      if(director._compBase[id] === undefined && tile && tile.data) director._compBase[id] = tile.data.slice();
    }
  };
  director.addHeightJournalDelta = function(lod0TileId, x, y, texel, w, h, delta){
    if(!delta) return;
    var entry = this._heightJournal.get(lod0TileId);
    if(!entry){ entry = {x: x, y: y, w: w, h: h, vals: new Map()}; this._heightJournal.set(lod0TileId, entry); }
    var sum = (entry.vals.get(texel) || 0) + delta;
    if(sum > -1e-7 && sum < 1e-7){
      entry.vals['delete'](texel);
      if(entry.vals.size === 0) this._heightJournal['delete'](lod0TileId);
    } else entry.vals.set(texel, sum);
  };
  function addTile(lod, tx, ty){
    const data = new Float32Array(tileSize * tileSize).fill(0.5);
    map.set(tm.tileId(lod, tx, ty), { tile: { data, width: tileSize, height: tileSize, x: tx, y: ty, lod, texture: {} }, lastUsed: 0 });
  }
  for(let ty = 0; ty < TILES; ty++) for(let tx = 0; tx < TILES; tx++) addTile(0, tx, ty);
  for(let lod = 1; lod <= maxLod; lod++){
    const n = Math.max(1, TILES >> lod);
    for(let ty = 0; ty < n; ty++) for(let tx = 0; tx < n; tx++) addTile(lod, tx, ty);
  }
  const engine = new ALand.runtime.tools.BrushEngine(director);
  director.getBrushEngine = () => engine;
  director.paintStroke = opts => engine.applyStroke(opts);
  return { director, engine, map, tm };
}

const N_STROKES = 30, DABS = 12, RADIUS = 50;
const worldSpan = TILES * tileSize;
function strokePlan(){
  let rngState = 7;
  const rng = () => (rngState = (rngState * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff;
  const plan = [];
  for(let s = 0; s < N_STROKES; s++){
    const cx = 60 + rng() * (worldSpan - 120), cz = 60 + rng() * (worldSpan - 120);
    const ang = rng() * Math.PI * 2, len = 80 + rng() * 80;
    const toolId = (s % 5 === 4) ? 'smooth' : 'raise';
    const dabs = [];
    for(let d = 0; d < DABS; d++){
      const t = d / (DABS - 1);
      dabs.push({ worldX: cx + Math.cos(ang) * len * (t - 0.5), worldZ: cz + Math.sin(ang) * len * (t - 0.5) });
    }
    plan.push({ toolId, dabs });
  }
  return plan;
}

function paintWorld(ALand, world, plan){
  const L = ALand.runtime.layers;
  const ops = [];
  for(const st of plan){
    for(const dab of st.dabs){
      world.engine.applyStroke({
        tool: ALand.runtime.tools.registry.get(st.toolId),
        field: new ALand.runtime.tools.HeightField(world.director),
        worldX: dab.worldX, worldZ: dab.worldZ,
        radius: RADIUS, strength: 0.35, invert: false, params: {}, hardness: 0, squareness: 0
      });
    }
    ops.push(L.Operation({ layerId: 'L1', kind: 'stroke', toolId: st.toolId,
      payload: { radius: RADIUS, strength: 0.35, invert: false, dabs: st.dabs } }));
  }
  return ops;
}

function maxTileDiff(worldA, worldB){
  let maxD = 0;
  worldA.map.forEach((e, id) => {
    const a = e.tile.data, b = worldB.map.get(id).tile.data;
    for(let i = 0; i < a.length; i++){
      const d = Math.abs(a[i] - b[i]);
      if(d > maxD) maxD = d;
    }
  });
  return maxD;
}
function journalDiff(a, b){
  let max = 0;
  const keys = new Set([...a.keys(), ...b.keys()]);
  for(const k of keys){
    const ea = a.get(k), eb = b.get(k);
    const tex = new Set([...(ea ? ea.vals.keys() : []), ...(eb ? eb.vals.keys() : [])]);
    for(const x of tex){
      const va = ea ? (ea.vals.get(x) || 0) : 0, vb = eb ? (eb.vals.get(x) || 0) : 0;
      max = Math.max(max, Math.abs(va - vb));
    }
  }
  return max;
}

//The layer-bridge gather, in miniature: resident tiles as base-or-live copies.
function gatherSpec(world, ops, boundary, onProgress){
  const d = world.director, tiles = [];
  d.heightCache.map.forEach((e, id) => {
    const t = e.tile; if(!t || !t.data) return;
    const src = (d._compBase && d._compBase[id]) || t.data;
    tiles.push({ id, lod: t.lod, x: t.x, y: t.y, width: t.width, height: t.height, data: src.slice() });
  });
  return { tileSize, maxLod, verticalRange: [0, 100], tiles, ops, tips: {}, bakes: {}, boundary, onProgress };
}

let failures = 0;
function check(ok, label, detail){
  console.log(`[${ok ? ' ok ' : 'FAIL'}] ${label}${detail != null ? ' — ' + detail : ''}`);
  if(!ok) failures++;
}

const plan = strokePlan();

(async function(){
  //Twin worlds, identical paint. W_sync undoes via the pure sync recompute (ground
  //truth); W_async undoes via recomputeAsync + in-process LayerReplayJob "worker".
  const AL_s = loadALand(); const Ws = makeWorld(AL_s); const opsS = paintWorld(AL_s, Ws, plan);
  const AL_a = loadALand(); const Wa = makeWorld(AL_a); const opsA = paintWorld(AL_a, Wa, plan);
  const ctxOf = (AL, W) => ({
    field: () => new AL.runtime.tools.HeightField(W.director),
    resolveTip: () => null, resolveBake: () => null
  });
  const planFor = o => [{ layerId: 'L1', blend: 'add', opacity: 1, mask: null, ops: o.map(op => ({ op })) }];

  //--- undo #1 -------------------------------------------------------------------------
  opsS.pop();
  AL_s.runtime.layers.TerrainCompositor.recompute(Ws.director, planFor(opsS), ctxOf(AL_s, Ws));

  opsA.pop();
  let dispatches = 0, progressed = 0;
  const ctxA = ctxOf(AL_a, Wa);
  ctxA.replayAsync = job => {
    dispatches++;
    return Promise.resolve(AL_a.runtime.layers.LayerReplayJob.run(
      gatherSpec(Wa, job.ops, job.boundary, () => progressed++)));
  };
  const used1 = await AL_a.runtime.layers.TerrainCompositor.recomputeAsync(
    Wa.director, planFor(opsA), ctxA, { getPlan: () => planFor(opsA) });

  check(used1 === true && dispatches === 1, 'undo #1 dispatched exactly one worker job', `dispatches ${dispatches}`);
  check(progressed > 0, 'job streamed progress', `${progressed} ticks`);
  check(maxTileDiff(Wa, Ws) === 0, 'async undo #1 tiles byte-equal sync recompute');
  check(journalDiff(Wa.director._heightJournal, Ws.director._heightJournal) === 0,
        'async undo #1 journal byte-equal sync recompute');

  //--- undo #2: the installed boundary ckpt must serve it — no new dispatch -------------
  opsS.pop();
  AL_s.runtime.layers.TerrainCompositor.recompute(Ws.director, planFor(opsS), ctxOf(AL_s, Ws));

  opsA.pop();
  dispatches = 0;
  const used2 = await AL_a.runtime.layers.TerrainCompositor.recomputeAsync(
    Wa.director, planFor(opsA), ctxA, { getPlan: () => planFor(opsA) });

  check(used2 === false && dispatches === 0, 'undo #2 rode the installed boundary ckpt (no dispatch)', `dispatches ${dispatches}`);
  check(maxTileDiff(Wa, Ws) === 0, 'async undo #2 tiles byte-equal sync recompute');
  check(journalDiff(Wa.director._heightJournal, Ws.director._heightJournal) === 0,
        'async undo #2 journal byte-equal sync recompute');

  console.log(failures ? `\n${failures} check(s) FAILED` : '\nall checks passed');
  process.exit(failures ? 1 : 0);
})().catch(err => { console.error(err); process.exit(1); });
