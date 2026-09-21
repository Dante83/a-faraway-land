//check-undo.js — guards the two undo paths against the Ctrl+Z freeze (2026-07-16).
//
//The freeze: painting on plain add layers never folds, so the layer cache + ckpt ring
//were stone cold at undo time; undoActive's recompute then FULL-REPLAYED the layer's
//entire op log through the BrushEngine — once per Ctrl+Z press (O(history) each).
//
//Fix A (editor, layer-bridge): the live session command (byte patches + journal deltas)
//  is kept per stroke; undo of the freshest stroke byte-reverts it and skips the fold.
//  Here we verify the primitive that fast path rests on: undoing the tail commands in
//  reverse order reproduces the ground-truth world (tiles AND journal) byte-exactly.
//Fix B (runtime, TerrainCompositor): a fallback full replay checkpoints the boundary
//  one op short of the tail, so the NEXT undo in a chain is a ring hit, not another
//  full replay. Verified structurally (the boundary sig is in the ring) and by time.
//
//Ground truth for "state after undoing k strokes" = a FRESH world where only the first
//N−k strokes were painted incrementally in the same order.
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
  'src/js/runtime/layers/Operation.js',
  'src/js/runtime/layers/OpLog.js',
  'src/js/runtime/layers/LayerReplay.js',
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
  //Same accumulate-and-prune journal as TerrainDirector.addHeightJournalDelta.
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

//Deterministic stroke plan (mix of raise + neighbour-reading smooth).
const N_STROKES = 40, DABS = 12, RADIUS = 50;
const worldSpan = TILES * tileSize;
function strokePlan(){
  let rngState = 42;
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

//Paint the first `count` strokes incrementally (one applyStroke per dab, exactly like
//bridge.js). keepCmds mirrors bridge._sessionCommand: one command per stroke drag.
function paintWorld(ALand, world, plan, count, keepCmds){
  const L = ALand.runtime.layers;
  const cmds = [], ops = [];
  for(let s = 0; s < count; s++){
    const st = plan[s], patches = [];
    for(const dab of st.dabs){
      const cmd = world.engine.applyStroke({
        tool: ALand.runtime.tools.registry.get(st.toolId),
        field: new ALand.runtime.tools.HeightField(world.director),
        worldX: dab.worldX, worldZ: dab.worldZ,
        radius: RADIUS, strength: 0.35, invert: false, params: {}, hardness: 0, squareness: 0
      });
      if(keepCmds && cmd && cmd.patches) for(const p of cmd.patches) patches.push(p);
    }
    if(keepCmds) cmds.push({
      patches,
      undo(){ for(let i = patches.length - 1; i >= 0; i--) patches[i].undo(); },
      redo(){ for(let i = 0; i < patches.length; i++) patches[i].redo(); }
    });
    ops.push(L.Operation({ layerId: 'L1', kind: 'stroke', toolId: st.toolId,
      payload: { radius: RADIUS, strength: 0.35, invert: false, dabs: st.dabs } }));
  }
  return { cmds, ops };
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

let failures = 0;
function check(ok, label, detail){
  console.log(`[${ok ? ' ok ' : 'FAIL'}] ${label}${detail != null ? ' — ' + detail : ''}`);
  if(!ok) failures++;
}

const plan = strokePlan();

//Ground truths: worlds painted to N−1 and N−2 strokes.
const AL_gt1 = loadALand(); const gt1 = makeWorld(AL_gt1); paintWorld(AL_gt1, gt1, plan, N_STROKES - 1, false);
const AL_gt2 = loadALand(); const gt2 = makeWorld(AL_gt2); paintWorld(AL_gt2, gt2, plan, N_STROKES - 2, false);

//=== A) session-command fast undo: byte-exact tail revert ============================
{
  const AL = loadALand();
  const world = makeWorld(AL);
  const { cmds } = paintWorld(AL, world, plan, N_STROKES, true);
  cmds[N_STROKES - 1].undo();
  check(maxTileDiff(world, gt1) === 0, 'fast undo #1 tiles byte-equal ground truth');
  cmds[N_STROKES - 2].undo();
  check(maxTileDiff(world, gt2) === 0, 'fast undo #2 tiles byte-equal ground truth');
  check(journalDiff(world.director._heightJournal, gt2.director._heightJournal) === 0,
        'journal byte-equal after 2 fast undos');
  cmds[N_STROKES - 2].redo();
  check(maxTileDiff(world, gt1) === 0, 'fast redo returns byte-equal to N−1 state');
}

//=== B) compositor fallback: boundary checkpoint ======================================
{
  const AL = loadALand();
  const L = AL.runtime.layers;
  const world = makeWorld(AL);
  const { ops } = paintWorld(AL, world, plan, N_STROKES, false);
  const ctx = { field: () => new AL.runtime.tools.HeightField(world.director),
                resolveTip: () => null, resolveBake: () => null };
  const planFor = o => [{ layerId: 'L1', blend: 'add', opacity: 1, mask: null, ops: o.map(op => ({ op })) }];
  const sigOf = o => o.map(op => op.action + '.').join('');

  ops.pop();                                     //undo #1: cold cache → full replay
  let t = performance.now();
  L.TerrainCompositor.recompute(world.director, planFor(ops), ctx);
  const t1 = performance.now() - t;
  check(maxTileDiff(world, gt1) < 2e-6, 'fallback undo #1 matches ground truth', `maxDiff ${maxTileDiff(world, gt1).toExponential(2)}`);
  //The boundary checkpoint for the NEXT undo (sig of ops minus one more) must be in the ring.
  const nextSig = sigOf(ops.slice(0, ops.length - 1));
  const ring = (world.director._layerCkpt && world.director._layerCkpt['L1']) || [];
  check(ring.some(e => e.sig === nextSig), 'full replay checkpointed the N−1 boundary', `ring holds ${ring.length} sigs`);

  ops.pop();                                     //undo #2: must be a ring hit, not a replay
  t = performance.now();
  L.TerrainCompositor.recompute(world.director, planFor(ops), ctx);
  const t2 = performance.now() - t;
  check(maxTileDiff(world, gt2) < 2e-6, 'fallback undo #2 matches ground truth', `maxDiff ${maxTileDiff(world, gt2).toExponential(2)}`);
  check(t2 < t1 / 3, 'fallback undo #2 rides the checkpoint (no second full replay)',
        `undo#1 ${t1.toFixed(0)}ms vs undo#2 ${t2.toFixed(0)}ms`);
}

console.log(failures ? `\n${failures} check(s) FAILED` : '\nall checks passed');
process.exit(failures ? 1 : 0);
