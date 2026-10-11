//check-baseline.js — pins the CURRENT full-replay behaviour before the incremental
//resolve lands. Everything here must keep passing afterwards: these are the properties
//the repair path has to reproduce, stated in terms of the cold full replay.
//
//Run before touching TextureCompositor, then again after each phase.

const C = require('./common');
const ALand = C.loadALand();
const TC = ALand.runtime.layers.TextureCompositor;

//--- the op-log shapes every later check reuses --------------------------------
//Coordinates are in world units; the stub world is tileSize 32 with LOD-0 tiles at
//multiples of 32, so a radius-40 dab at (48,48) straddles four LOD-0 tiles.
const SHAPES = {
  'strokes only': {
    layerId: 'L1',
    ops: [
      C.stroke('brush', [C.dab(20, 20), C.dab(48, 48)]),
      C.stroke('brush', [C.dab(70, 30)], { payload: { radius: 25, strength: 0.5 } })
    ]
  },
  'bucket + strokes': {
    layerId: 'L2',
    ops: [
      C.bucket(),
      C.stroke('eraser', [C.dab(40, 40)], { payload: { radius: 30, strength: 1 } })
    ]
  },
  'bucket then eraser then bucket': {
    layerId: 'L3',
    ops: [
      C.bucket(),
      C.stroke('eraser', [C.dab(32, 32)], { payload: { radius: 35, strength: 1 } }),
      C.bucket()
    ]
  },
  //Leading eraser: it runs against empty coverage (a no-op) but must not perturb the
  //replay of what follows. The trailing brush is what gives the shape non-zero mass, so
  //the identity checks below aren't comparing two empty results.
  'eraser before any paint': {
    layerId: 'L4',
    ops: [
      C.stroke('eraser', [C.dab(30, 30)], { payload: { radius: 40, strength: 1 } }),
      C.stroke('brush', [C.dab(45, 45)], { payload: { radius: 35, strength: 0.75 } })
    ]
  },
  'hardness + squareness': {
    layerId: 'L5',
    ops: [ C.stroke('brush', [C.dab(48, 48)],
      { payload: { radius: 45, strength: 0.9, hardness: 0.6, squareness: 0.8 } }) ]
  },
  'rotated dabs': {
    layerId: 'L6',
    ops: [ C.stroke('brush', [C.dab(30, 30, 0.4), C.dab(60, 60, 1.1)],
      { payload: { radius: 30, strength: 0.7 } }) ]
  }
};

const CTX = C.makeCtx();
const { S1, S2 } = C.tileSets(C.makeWorld(ALand));
const ALL = S1.concat(S2);

//--- 1. the reference actually paints something --------------------------------
//Guards every later identity check: two empty results are trivially identical, so a
//shape that silently paints nothing would make its own checks vacuous.
for(const name in SHAPES){
  const ref = C.coldReference(ALand, SHAPES[name], CTX, ALL);
  C.ok(C.totalMass(ref.tiles) > 0, `reference is non-empty: ${name}`,
       `mass ${C.totalMass(ref.tiles)}`);
}

//--- 2. a cold full replay is deterministic ------------------------------------
//Two independent replays over the same resident set agree bit-for-bit. If this ever
//fails, "byte-identical to a full replay" is not a well-defined target and every other
//check in the suite is meaningless.
for(const name in SHAPES){
  const a = C.coldReference(ALand, SHAPES[name], CTX, ALL);
  const b = C.coldReference(ALand, SHAPES[name], CTX, ALL);
  C.identical(a.tiles, b.tiles, a.world, `cold replay is deterministic: ${name}`);
}

//--- 3. residency order does not change a cold replay --------------------------
//Same tiles resident, added in a different order → same coverage. Coverage is written
//per tile from world-space brush math, so tile insertion order must be irrelevant.
for(const name in SHAPES){
  const fwd = C.coldReference(ALand, SHAPES[name], CTX, ALL);
  const rev = C.coldReference(ALand, SHAPES[name], CTX, ALL.slice().reverse());
  C.identical(fwd.tiles, rev.tiles, fwd.world, `cold replay ignores tile insertion order: ${name}`);
}

//--- 4. THE BUG BEING FIXED, stated as a property ------------------------------
//Resolve with S1 resident, stream S2 in, resolve again → must equal a cold replay with
//S1∪S2 resident. Today this passes only because the whole entry is thrown away and
//re-replayed; after Phase 4 it must still pass via incremental repair.
for(const name in SHAPES){
  const layer = SHAPES[name];
  const w = C.makeWorld(ALand);
  C.addAll(w, S1);
  TC._test.layerCoverage(w.director, layer, CTX, w.tileSize);   //first resolve
  C.addAll(w, S2);                                              //the camera jump
  const grown = TC._test.layerCoverage(w.director, layer, CTX, w.tileSize);

  const ref = C.coldReference(ALand, layer, CTX, S1.concat(S2));
  C.identical(grown, ref.tiles, w, `stream-in matches cold reference: ${name}`);
}

//--- 5. a second resolve with nothing new is a no-op ---------------------------
//Cache hit path: same signature, same resident set → identical result, and the returned
//tiles object is the SAME object (the checkpoint ring aliases it, so a rebind would
//desynchronise the ring — see _pushTexCkpt).
for(const name in SHAPES){
  const layer = SHAPES[name];
  const w = C.makeWorld(ALand);
  C.addAll(w, S1.concat(S2));
  const first = TC._test.layerCoverage(w.director, layer, CTX, w.tileSize);
  const firstCopy = TC._test.cloneTiles(first);
  const second = TC._test.layerCoverage(w.director, layer, CTX, w.tileSize);
  C.identical(second, firstCopy, w, `re-resolve is a no-op: ${name}`);
  C.ok(second === first, `re-resolve preserves the tiles object identity: ${name}`);
}

//--- 6. tail-append equals a cold replay of the longer log ---------------------
//Painting appends an op; the cache replays only the new one over the cached tiles.
//That fast path must land on the same bytes as replaying the whole log cold.
for(const name in SHAPES){
  const base = SHAPES[name];
  const extra = C.stroke('brush', [C.dab(55, 20)], { payload: { radius: 20, strength: 0.6 } });
  const w = C.makeWorld(ALand);
  C.addAll(w, S1.concat(S2));

  const short = { layerId: base.layerId, ops: base.ops };
  TC._test.layerCoverage(w.director, short, CTX, w.tileSize);
  const long = { layerId: base.layerId, ops: base.ops.concat([extra]) };
  const appended = TC._test.layerCoverage(w.director, long, CTX, w.tileSize);

  const ref = C.coldReference(ALand, long, CTX, S1.concat(S2));
  C.identical(appended, ref.tiles, w, `tail-append matches cold reference: ${name}`);
}

//--- 7. undo (signature shrink) restores the checkpointed state ----------------
//Resolve at log N, append → N+1, then drop back to N. The checkpoint ring should return
//coverage identical to a cold replay of the N-op log.
for(const name in SHAPES){
  const base = SHAPES[name];
  const extra = C.stroke('brush', [C.dab(15, 60)], { payload: { radius: 22, strength: 0.9 } });
  const w = C.makeWorld(ALand);
  C.addAll(w, S1.concat(S2));

  const short = { layerId: base.layerId, ops: base.ops };
  TC._test.layerCoverage(w.director, short, CTX, w.tileSize);
  TC._test.layerCoverage(w.director, { layerId: base.layerId, ops: base.ops.concat([extra]) }, CTX, w.tileSize);
  const undone = TC._test.layerCoverage(w.director, short, CTX, w.tileSize);

  const ref = C.coldReference(ALand, short, CTX, S1.concat(S2));
  C.identical(undone, ref.tiles, w, `undo restores the checkpoint: ${name}`);
}

//--- 8. covgrid is tile-local ---------------------------------------------------
//A whole-world generated grid (the shore band). Deposited per tile by world-space
//sampling, so streaming a tile in later must reproduce the cold result exactly.
{
  const asset = C.gridAsset('g1', 16, 16, 0, 0, 96, 96, (u, v) => u * v);
  const ctx = C.makeCtx({ g1: asset });
  const layer = { layerId: 'G1', ops: [
    { op: { kind: 'covgrid', payload: { srcId: 'g1' } } },
    C.stroke('eraser', [C.dab(20, 20)], { payload: { radius: 25, strength: 1 } })
  ] };

  const w = C.makeWorld(ALand);
  C.addAll(w, S1);
  TC._test.layerCoverage(w.director, layer, ctx, w.tileSize);
  C.addAll(w, S2);
  const grown = TC._test.layerCoverage(w.director, layer, ctx, w.tileSize);

  const ref = C.coldReference(ALand, layer, ctx, S1.concat(S2));
  C.ok(C.totalMass(ref.tiles) > 0, 'covgrid reference is non-empty');
  C.identical(grown, ref.tiles, w, 'covgrid stream-in matches cold reference');
}

//--- 8b. covgrid mode 'set' (World workspace push) can LOWER coverage -----------
//data·(1−m) + v·m: a bucket floods to 1, then a set grid of value 0 with weight 1 on the
//left half must empty the left half — the one thing the MAX-fold covgrid can never do.
//A set whose weight grid is missing must be a no-op, never a flood. Tile-local, so
//stream-in still matches the cold reference.
{
  const val = C.gridAsset('v0', 16, 16, 0, 0, 96, 96, () => 0);
  const wgt = C.gridAsset('w0', 16, 16, 0, 0, 96, 96, (u) => (u < 0.5 ? 1 : 0));
  const ctx = C.makeCtx({ v0: val, w0: wgt });
  const filled = { layerId: 'S0', ops: [C.bucket()] };
  const setL = { layerId: 'S1', ops: [C.bucket(), { op: { kind: 'covgrid', payload: { srcId: 'v0', weightId: 'w0', mode: 'set' } } }] };
  const orphan = { layerId: 'S2', ops: [C.bucket(), { op: { kind: 'covgrid', payload: { srcId: 'v0', mode: 'set' } } }] };

  const full = C.coldReference(ALand, filled, ctx, S1.concat(S2));
  const set = C.coldReference(ALand, setL, ctx, S1.concat(S2));
  const orph = C.coldReference(ALand, orphan, ctx, S1.concat(S2));
  const mf = C.totalMass(full.tiles), ms = C.totalMass(set.tiles);
  C.ok(ms < mf * 0.8 && ms > mf * 0.2, `set covgrid empties its weighted half (mass ${ms.toFixed(0)} of ${mf.toFixed(0)})`);
  C.ok(Math.abs(C.totalMass(orph.tiles) - mf) < 1e-3, 'set covgrid without a weight grid is a no-op');

  const w = C.makeWorld(ALand);
  C.addAll(w, S1);
  TC._test.layerCoverage(w.director, setL, ctx, w.tileSize);
  C.addAll(w, S2);
  const grown = TC._test.layerCoverage(w.director, setL, ctx, w.tileSize);
  C.identical(grown, set.tiles, w, 'set covgrid stream-in matches cold reference');
}

//--- 9. blur/smudge is the KNOWN NON-tile-local case ----------------------------
//smooth.prepare reads stroke.snapshot, which _buildSnapshot gathers across tile
//boundaries via field.cache.get. So a blur layer's coverage depends on which tiles were
//resident at replay time. We assert the CURRENT contract — a full replay with everything
//resident is the reference — which is what the Phase 4 fallback must preserve. This check
//documents why blur layers are excluded from incremental repair.
{
  const layer = { layerId: 'B1', ops: [
    C.bucket(),
    C.stroke('blur', [C.dab(48, 48)], { payload: { radius: 40, strength: 1 } })
  ] };
  const w = C.makeWorld(ALand);
  C.addAll(w, S1.concat(S2));
  const full = TC._test.layerCoverage(w.director, layer, CTX, w.tileSize);
  const ref = C.coldReference(ALand, layer, CTX, S1.concat(S2));
  C.identical(full, ref.tiles, w, 'blur layer: all-resident resolve matches cold reference');
}

//--- 10. the memory bound that incremental growth must not break ---------------
//Today the full replay resets the store, so coverage never outlives the resident set.
//After Phase 4 the entry grows instead, and pruning is what keeps this true. Pin it now.
{
  const layer = SHAPES['bucket + strokes'];
  const w = C.makeWorld(ALand);
  C.addAll(w, S1.concat(S2));
  const tiles = TC._test.layerCoverage(w.director, layer, CTX, w.tileSize);
  const n = Object.keys(tiles).length;
  C.ok(n <= w.map.size, 'coverage tiles never exceed the resident set',
       `${n} coverage tiles vs ${w.map.size} resident`);
  let stray = null;
  for(const id in tiles){ if(!w.map.has(Number(id))) { stray = id; break; } }
  C.ok(stray === null, 'no coverage tile outside the resident set', stray);
}

C.done('texture-coverage baseline');
