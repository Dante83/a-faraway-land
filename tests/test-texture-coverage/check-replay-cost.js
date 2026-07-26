//check-replay-cost.js — the Phase 1 gates must remove WORK without changing RESULTS.
//
//Two independent claims:
//  1. `opts.replay` changes only the returned command, never a single written texel — on
//     BOTH CoverageField and HeightField, so the flag can't be misapplied to terrain.
//  2. the pre-stroke snapshot is built exactly when something reads it: for every kernel
//     that touches stroke.snapshot, and unconditionally on the height path (because
//     _recordJournalLod0 reads it for un-streamed LOD-0 tiles).
//
//Plus a source guard, because (2) is a correspondence between two files that nothing else
//enforces: a kernel that starts reading stroke.snapshot without declaring needsSnapshot
//would silently read null.

const fs = require('fs');
const path = require('path');
const C = require('./common');
const ALand = C.loadALand();
const TC = ALand.runtime.layers.TextureCompositor;

const CTX = C.makeCtx();
const { S1, S2 } = C.tileSets(C.makeWorld(ALand));
const ALL = S1.concat(S2);

//--- 1. replay vs non-replay write identical coverage --------------------------
//Drive the BrushEngine directly so the only difference is the flag.
function paintDirect(world, replay){
  const store = { tiles: {} };
  const field = new ALand.runtime.tools.CoverageField(world.director, store);
  const cover = { id: 'cover', value: function(ctx){
    const w = ctx.strength * ctx.falloff;
    if(w <= 0) return ctx.current;
    return ctx.sign < 0 ? ctx.current * (1 - w) : ctx.current + (1 - ctx.current) * w;
  } };
  const cmds = [];
  for(const d of [[20, 20], [48, 48], [70, 35]]){
    cmds.push(world.director.paintStroke({
      tool: cover, field, worldX: d[0], worldZ: d[1],
      radius: 38, strength: 0.7, hardness: 0.3, squareness: 0.4, replay
    }));
  }
  return { tiles: store.tiles, cmds };
}
{
  const a = C.makeWorld(ALand); C.addAll(a, ALL);
  const b = C.makeWorld(ALand); C.addAll(b, ALL);
  const withReplay = paintDirect(a, true);
  const without = paintDirect(b, false);

  C.ok(C.totalMass(without.tiles) > 0, 'coverage replay-flag check paints something',
       `mass ${C.totalMass(without.tiles)}`);
  C.identical(withReplay.tiles, without.tiles, a,
    'CoverageField: opts.replay writes byte-identical coverage');
  C.ok(withReplay.cmds.every(c => c === null), 'CoverageField: replay returns no undo command');
  C.ok(without.cmds.some(c => c !== null), 'CoverageField: non-replay still returns a command');
}

//--- 2. the SAME must hold for HeightField (the flag must not corrupt terrain) --
//A real height world: tiles carry Float32 data and the director stubs the journal hooks
//HeightField.markModified / _recordJournalLod0 reach for.
function makeHeightWorld(){
  const tileSize = 32, maxLod = 1;
  const tm = ALand.core.tileMath;
  const map = new Map();
  const cache = { map, get(id){ const e = map.get(id); return e ? e.tile : null; }, has(id){ return map.has(id); } };
  const director = {
    _ready: true,
    heightSource: { tileSize, maxLod },
    heightCache: cache,
    splatCache: { map: new Map(), get(){ return null; }, has(){ return false; } },
    mapJson: { bounds: { verticalRange: [0, 100], heightEncoding: [0, 100] } },
    worldAuthority: { invalidateTile(){} },
    _modifiedHeightTiles: new Set(),
    _heightJournal: new Map(),
    addHeightJournalDelta(id, x, y, texel, w, h, delta){
      let m = director._heightJournal.get(id);
      if(!m){ m = new Map(); director._heightJournal.set(id, m); }
      m.set(texel, (m.get(texel) || 0) + delta);
    },
    paintStroke(o){ return director.getBrushEngine().applyStroke(o); }
  };
  const engine = new ALand.runtime.tools.BrushEngine(director);
  director.getBrushEngine = () => engine;
  //Deliberately NOT flat: smooth/flatten/erode/ridge are all no-ops on a constant field,
  //which would make the "stroke changes terrain" guard vacuous for exactly the kernels
  //this check exists to cover. A deterministic ripple gives every kernel real relief.
  for(let lod = 0; lod <= maxLod; lod++){
    const n = lod === 0 ? 3 : 2;
    for(let ty = 0; ty < n; ty++) for(let tx = 0; tx < n; tx++){
      const data = new Float32Array(tileSize * tileSize);
      const lws = tileSize * (1 << lod), wpp = lws / (tileSize - 1);
      for(let py = 0; py < tileSize; py++){
        const wz = ty * lws + py * wpp;
        for(let px = 0; px < tileSize; px++){
          const wx = tx * lws + px * wpp;
          data[py * tileSize + px] = 0.5 + 0.15 * Math.sin(wx * 0.21) * Math.cos(wz * 0.17);
        }
      }
      map.set(tm.tileId(lod, tx, ty), { tile: {
        data, width: tileSize, height: tileSize, x: tx, y: ty, lod, texture: {}
      }, lastUsed: 0 });
    }
  }
  return { director, map, tm, tileSize,
           field: new ALand.runtime.tools.HeightField(director) };
}
function heightSnapshot(w){
  const out = new Map();
  w.map.forEach((e, id) => out.set(id, e.tile.data.slice()));
  return out;
}
function heightDiff(a, b){
  for(const [id, av] of a){
    const bv = b.get(id);
    if(!bv) return `tile ${id} missing`;
    for(let i = 0; i < av.length; i++) if(av[i] !== bv[i]) return `tile ${id} texel ${i}: ${av[i]} !== ${bv[i]}`;
  }
  return null;
}
//Run every registered kernel — including all four snapshot readers — so the gate is
//exercised on the tools that actually depend on it.
const KERNELS = ['raise', 'lower', 'smooth', 'flatten', 'erode', 'ridge', 'noise'];
for(const kid of KERNELS){
  const tool = ALand.runtime.tools.registry.get(kid);
  if(!tool){ C.ok(false, `kernel '${kid}' is registered`); continue; }

  function run(replay){
    const w = makeHeightWorld();
    w.director.paintStroke({ tool, field: w.field, worldX: 40, worldZ: 40,
      radius: 30, strength: 0.8, replay });
    return heightSnapshot(w);
  }
  const a = run(true), b = run(false);
  C.ok(heightDiff(a, b) === null, `HeightField/${kid}: opts.replay writes byte-identical heights`,
       heightDiff(a, b));

  //And the stroke must actually move terrain, else the comparison above is vacuous.
  const w = makeHeightWorld();
  const before = heightSnapshot(w);
  w.director.paintStroke({ tool, field: w.field, worldX: 40, worldZ: 40, radius: 30, strength: 0.8 });
  C.ok(heightDiff(before, heightSnapshot(w)) !== null, `HeightField/${kid}: stroke changes terrain`);
}

//--- 3. the snapshot is built exactly when it is read --------------------------
//Instrument _buildSnapshot to count calls, then check each kernel against its declaration.
{
  const proto = ALand.runtime.tools.BrushEngine.prototype;
  const real = proto._buildSnapshot;
  let built = 0;
  proto._buildSnapshot = function(){ built++; return real.apply(this, arguments); };

  //Height path: ALWAYS builds, whatever the kernel declares (_recordJournalLod0 reads it).
  for(const kid of KERNELS){
    const tool = ALand.runtime.tools.registry.get(kid);
    const w = makeHeightWorld();
    built = 0;
    w.director.paintStroke({ tool, field: w.field, worldX: 40, worldZ: 40, radius: 30, strength: 0.8 });
    C.ok(built === 1, `height path always builds the snapshot (${kid})`, `built ${built}`);
  }

  //Coverage path: builds only for kernels that declare needsSnapshot.
  for(const kid of ['smooth', 'flatten', 'erode', 'ridge']){
    const tool = ALand.runtime.tools.registry.get(kid);
    const w = C.makeWorld(ALand); C.addAll(w, S1);
    const store = { tiles: {} };
    built = 0;
    w.director.paintStroke({ tool, field: new ALand.runtime.tools.CoverageField(w.director, store),
      worldX: 40, worldZ: 40, radius: 30, strength: 0.8, replay: true });
    C.ok(built === 1, `coverage path builds the snapshot for needsSnapshot kernel '${kid}'`, `built ${built}`);
  }

  //The COVER kernel the texture replay actually uses declares nothing and reads nothing.
  {
    const cover = { id: 'cover', value: function(ctx){ return ctx.current + (1 - ctx.current) * ctx.strength * ctx.falloff; } };
    const w = C.makeWorld(ALand); C.addAll(w, S1);
    built = 0;
    w.director.paintStroke({ tool: cover, field: new ALand.runtime.tools.CoverageField(w.director, { tiles: {} }),
      worldX: 40, worldZ: 40, radius: 30, strength: 0.8, replay: true });
    C.ok(built === 0, 'coverage path skips the snapshot for COVER', `built ${built}`);
  }

  //And a whole op-log replay of a plain painted layer builds none at all — this is the
  //allocation that made camera-jump replays expensive.
  {
    const layer = { layerId: 'P1', ops: [
      C.stroke('brush', [C.dab(20, 20), C.dab(48, 48), C.dab(70, 35)]),
      C.stroke('eraser', [C.dab(35, 55)], { payload: { radius: 25, strength: 1 } })
    ] };
    const w = C.makeWorld(ALand); C.addAll(w, ALL);
    built = 0;
    const tiles = TC._test.replayCoverage(w.director, layer, CTX, { tiles: {} }, 0);
    C.ok(C.totalMass(tiles) > 0, 'op-log replay paints something');
    C.ok(built === 0, 'painted-layer op-log replay builds zero snapshots', `built ${built}`);
  }

  proto._buildSnapshot = real;
}

//--- 4. source guard: needsSnapshot declarations track stroke.snapshot reads ----
//A kernel that starts reading stroke.snapshot without declaring needsSnapshot would get
//null and throw (or worse, silently misbehave on the coverage path only). Nothing else
//couples these two files, so assert the correspondence directly on the source.
{
  const dir = path.join(C.ROOT, 'src/js/runtime/tools');
  const skip = { 'BrushEngine.js': 1, 'BrushTip.js': 1, 'HeightField.js': 1,
                 'CoverageField.js': 1, 'SelectionMask.js': 1, 'SplatField.js': 1, 'registry.js': 1 };
  let checked = 0;
  for(const f of fs.readdirSync(dir)){
    if(!f.endsWith('.js') || skip[f]) continue;
    const src = fs.readFileSync(path.join(dir, f), 'utf8');
    //Strip line comments so the doc-comments in erode/ridge that MENTION snapshot don't
    //count as reads — only real code does.
    const code = src.split('\n').filter(l => !/^\s*\/\//.test(l)).join('\n');
    const reads = /stroke\.snapshot|\.stroke\.snapshot/.test(code);
    const declares = /needsSnapshot\s*:\s*true/.test(src);
    checked++;
    C.ok(reads === declares,
      `${f}: needsSnapshot declaration matches stroke.snapshot use`,
      `reads=${reads} declares=${declares}`);
  }
  C.ok(checked >= 6, 'source guard scanned the kernel directory', `${checked} kernels`);
}

C.done('texture-coverage replay cost');
