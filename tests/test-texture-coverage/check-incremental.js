//check-incremental.js — the allow-set (Phase 2) and the incremental repair built on it
//(Phase 4) must be indistinguishable from a cold full replay.
//
//THE CENTRAL CLAIM: for a tile-local layer, replaying the op log with `allow` restricted to
//a set of tiles produces, for those tiles, exactly the bytes a cold replay of the whole log
//with everything resident produces. That is what lets a camera jump repair only the newly
//streamed tiles instead of rebuilding the world.
//
//Everything here compares against C.coldReference. Where a check needs to distinguish
//"covered but empty" from "not covered", it says so explicitly — that distinction is
//bookkeeping (covTiles), never a coverage difference.

const C = require('./common');
const ALand = C.loadALand();
const TC = ALand.runtime.layers.TextureCompositor;

const CTX = C.makeCtx();
const W0 = C.makeWorld(ALand);
const { S1, S2 } = C.tileSets(W0);
const ALL = S1.concat(S2);
const key = t => W0.tm.tileId(t[0], t[1], t[2]);

//Tile-local op-log shapes: no transform, no blur/smudge. These are the ones eligible for
//incremental repair (see _texTileLocal).
const LOCAL = {
  'strokes only': [
    C.stroke('brush', [C.dab(20, 20), C.dab(48, 48)]),
    C.stroke('brush', [C.dab(70, 30)], { payload: { radius: 25, strength: 0.5 } })
  ],
  'bucket + eraser': [
    C.bucket(),
    C.stroke('eraser', [C.dab(40, 40)], { payload: { radius: 30, strength: 1 } })
  ],
  'bucket, eraser, bucket': [
    C.bucket(),
    C.stroke('eraser', [C.dab(32, 32)], { payload: { radius: 35, strength: 1 } }),
    C.bucket()
  ],
  'hardness + squareness': [
    C.stroke('brush', [C.dab(48, 48)],
      { payload: { radius: 45, strength: 0.9, hardness: 0.6, squareness: 0.8 } })
  ],
  'rotated dabs': [
    C.stroke('brush', [C.dab(30, 30, 0.4), C.dab(60, 60, 1.1)],
      { payload: { radius: 30, strength: 0.7 } })
  ],
  'overlapping strokes (accumulation order)': [
    C.stroke('brush', [C.dab(40, 40)], { payload: { radius: 40, strength: 0.5 } }),
    C.stroke('brush', [C.dab(45, 45)], { payload: { radius: 40, strength: 0.5 } }),
    C.stroke('eraser', [C.dab(42, 42)], { payload: { radius: 20, strength: 0.6 } })
  ]
};

//--- 1. allow-restricted replay ≡ cold replay, on the allowed tiles -------------
//Build the allow-set from S2 (the "just streamed in" half), replay the whole log into a
//fresh store restricted to it, and compare those tiles against the cold reference.
for(const name in LOCAL){
  const layer = { layerId: 'A_' + name, ops: LOCAL[name] };
  const allow = {};
  for(const t of S2) allow[key(t)] = true;

  const w = C.makeWorld(ALand);
  C.addAll(w, ALL);
  const partial = TC._test.replayCoverage(w.director, layer, CTX, { tiles: {} }, 0, allow);
  const ref = C.coldReference(ALand, layer, CTX, ALL);

  //Every allowed tile must match the reference exactly...
  let bad = null;
  for(const t of S2){
    const id = key(t);
    const a = partial[id] ? partial[id].data : null;
    const b = ref.tiles[id] ? ref.tiles[id].data : null;
    if(!a && !b) continue;                          //both empty — agreement
    if(!a || !b){ bad = `tile ${id}: one side has no buffer (${!!a}/${!!b})`; break; }
    for(let i = 0; i < a.length; i++) if(a[i] !== b[i]){ bad = `tile ${id} texel ${i}: ${a[i]} !== ${b[i]}`; break; }
    if(bad) break;
  }
  C.ok(bad === null, `allow-restricted replay matches cold reference on allowed tiles: ${name}`, bad);

  //...and NO excluded tile may have been written at all.
  let leaked = null;
  for(const t of S1){ if(partial[key(t)]){ leaked = key(t); break; } }
  C.ok(leaked === null, `allow-restricted replay writes no excluded tile: ${name}`, leaked);
}

//--- 2. the allow-set must be checked before the store lookup ------------------
//Regression guard for CoverageField.cache.get ordering. If the store were consulted first,
//an already-populated tile would be handed to the brush and painted a SECOND time. Seed the
//store with a tile that is NOT in the allow-set, replay, and assert it is untouched.
{
  const layer = { layerId: 'ORDER', ops: LOCAL['strokes only'] };
  const w = C.makeWorld(ALand);
  C.addAll(w, ALL);

  const seededId = key(S1[0]);
  const seeded = new Float32Array(w.tileSize * w.tileSize).fill(0.25);
  const store = { tiles: { [seededId]: {
    data: seeded, width: w.tileSize, height: w.tileSize,
    x: S1[0][1], y: S1[0][2], lod: S1[0][0], texture: { needsUpdate: false }
  } } };

  const allow = {};
  for(const t of S2) allow[key(t)] = true;
  TC._test.replayCoverage(w.director, layer, CTX, store, 0, allow);

  let untouched = true;
  for(let i = 0; i < seeded.length; i++) if(seeded[i] !== 0.25){ untouched = false; break; }
  C.ok(untouched, 'allow-set is checked BEFORE the store lookup (no double-paint)');
}

//--- 3. the bypass paths honour the allow-set ----------------------------------
//_primeCoverage (bucket) and the covgrid walk iterate director.splatCache directly, so the
//CoverageField allow-set does not reach them. They take it explicitly; prove it.
{
  const allow = {}; for(const t of S2) allow[key(t)] = true;

  //bucket
  const w = C.makeWorld(ALand); C.addAll(w, ALL);
  const store = { tiles: {} };
  TC._test.primeCoverage(w.director, store, 1, allow);
  const primedIn = S2.every(t => !!store.tiles[key(t)]);
  const primedOut = S1.some(t => !!store.tiles[key(t)]);
  C.ok(primedIn && !primedOut, '_primeCoverage honours the allow-set',
       `in=${primedIn} leaked=${primedOut}`);

  //covgrid
  const asset = C.gridAsset('g1', 16, 16, 0, 0, 96, 96, (u, v) => 0.25 + 0.5 * u * v);
  const ctx = C.makeCtx({ g1: asset });
  const gl = { layerId: 'CG', ops: [{ op: { kind: 'covgrid', payload: { srcId: 'g1' } } }] };
  const w2 = C.makeWorld(ALand); C.addAll(w2, ALL);
  const gtiles = TC._test.replayCoverage(w2.director, gl, ctx, { tiles: {} }, 0, allow);
  const gIn = S2.some(t => !!gtiles[key(t)]);
  const gOut = S1.some(t => !!gtiles[key(t)]);
  C.ok(gIn && !gOut, 'covgrid walk honours the allow-set', `in=${gIn} leaked=${gOut}`);

  //and the allowed covgrid tiles still match a cold replay
  const gref = C.coldReference(ALand, gl, ctx, ALL);
  let gbad = null;
  for(const t of S2){
    const id = key(t);
    const a = gtiles[id] ? gtiles[id].data : null, b = gref.tiles[id] ? gref.tiles[id].data : null;
    if(!a && !b) continue;
    if(!a || !b){ gbad = `tile ${id} buffer mismatch`; break; }
    for(let i = 0; i < a.length; i++) if(a[i] !== b[i]){ gbad = `tile ${id} texel ${i}`; break; }
    if(gbad) break;
  }
  C.ok(gbad === null, 'covgrid allow-restricted replay matches cold reference', gbad);
}

//--- 4. merging per-tile repairs reconstructs the whole world ------------------
//Repair each tile INDIVIDUALLY (the pathological stream-in: one tile per frame), merge the
//results, and compare the merge against a single cold replay. This is the strongest form of
//the tile-locality claim: if any op leaked state across a tile boundary, the merge diverges.
for(const name in LOCAL){
  const layer = { layerId: 'M_' + name, ops: LOCAL[name] };
  const w = C.makeWorld(ALand);
  C.addAll(w, ALL);

  const merged = {};
  for(const t of ALL){
    const allow = {}; allow[key(t)] = true;
    const one = TC._test.replayCoverage(w.director, layer, CTX, { tiles: {} }, 0, allow);
    for(const id in one) if(one.hasOwnProperty(id)) merged[id] = one[id];
  }
  const ref = C.coldReference(ALand, layer, CTX, ALL);
  C.ok(C.totalMass(ref.tiles) > 0, `one-tile-at-a-time reference is non-empty: ${name}`);
  C.identical(merged, ref.tiles, w, `one-tile-at-a-time repair reconstructs the world: ${name}`);
}

//--- 5. repair order does not matter -------------------------------------------
//Same per-tile repairs, reverse order → same merge. Coverage is written from world-space
//brush math per tile, so ordering must be irrelevant.
{
  const layer = { layerId: 'ORD2', ops: LOCAL['bucket, eraser, bucket'] };
  const w = C.makeWorld(ALand); C.addAll(w, ALL);
  function mergeOver(order){
    const merged = {};
    for(const t of order){
      const allow = {}; allow[key(t)] = true;
      const one = TC._test.replayCoverage(w.director, layer, CTX, { tiles: {} }, 0, allow);
      for(const id in one) if(one.hasOwnProperty(id)) merged[id] = one[id];
    }
    return merged;
  }
  C.identical(mergeOver(ALL), mergeOver(ALL.slice().reverse()), w,
    'per-tile repair is order independent');
}

//--- 6. allow = null is exactly the old behaviour ------------------------------
//Phase 2 must be a pure plumbing change. Every path with no allow-set must be byte-identical
//to a replay that never heard of one.
for(const name in LOCAL){
  const layer = { layerId: 'N_' + name, ops: LOCAL[name] };
  const w = C.makeWorld(ALand); C.addAll(w, ALL);
  const withNull = TC._test.replayCoverage(w.director, layer, CTX, { tiles: {} }, 0, null);
  const withUndef = TC._test.replayCoverage(w.director, layer, CTX, { tiles: {} }, 0);
  C.identical(withNull, withUndef, w, `allow=null equals allow=undefined: ${name}`);
  const ref = C.coldReference(ALand, layer, CTX, ALL);
  C.identical(withNull, ref.tiles, w, `allow=null equals the cold reference: ${name}`);
}

//--- 7. an empty allow-set does nothing ----------------------------------------
//Degenerate case worth pinning: "no new tiles" must not be confused with "no restriction".
{
  const layer = { layerId: 'EMPTY', ops: LOCAL['bucket + eraser'] };
  const w = C.makeWorld(ALand); C.addAll(w, ALL);
  const none = TC._test.replayCoverage(w.director, layer, CTX, { tiles: {} }, 0, {});
  C.ok(Object.keys(none).length === 0, 'empty allow-set writes no tiles',
       `${Object.keys(none).length} tiles`);
}

//=== the repair path proper (Phase 4) ==========================================
//Everything above tests the allow-set in isolation. These drive _layerCoverage, which is
//what the editor actually calls.

//Resolve with S1 resident, stream S2, resolve again. Returns the entry plus what changed.
function streamIn(layer, ctx, opts){
  const w = C.makeWorld(ALand);
  C.addAll(w, S1);
  TC._test.layerCoverage(w.director, layer, ctx || CTX, w.tileSize);
  const e0 = TC._test.entryFor(w.director, layer.layerId);
  const before = Object.assign({}, e0.tiles);       //shallow: object IDENTITY per tile id
  const entryObj = e0;

  C.addAll(w, (opts && opts.set) || S2);
  const tiles = TC._test.layerCoverage(w.director, layer, ctx || CTX, w.tileSize);
  const e1 = TC._test.entryFor(w.director, layer.layerId);
  return { world: w, tiles, before, entryObj, entry: e1 };
}

//--- 8. THE PERF GUARD: repair writes only the new tiles -----------------------
//This is the regression that actually bit. A full replay rebuilds every resident tile's
//buffer, so every tile object is NEW. A repair must leave the already-resolved tiles as the
//SAME objects and create at most one buffer per newly streamed tile. Byte comparison can't
//see the difference — only object identity can.
for(const name in LOCAL){
  const layer = { layerId: 'R_' + name, ops: LOCAL[name] };
  const r = streamIn(layer, CTX);

  let rebuilt = 0;
  for(const id in r.before){
    if(r.entry.tiles[id] !== r.before[id]) rebuilt++;
  }
  C.ok(rebuilt === 0, `repair does not rebuild already-resolved tiles: ${name}`,
       `${rebuilt} of ${Object.keys(r.before).length} rebuilt`);

  //...and the result still matches a cold replay of everything.
  const ref = C.coldReference(ALand, layer, CTX, ALL);
  C.identical(r.tiles, ref.tiles, r.world, `repair matches cold reference: ${name}`);

  //...and the entry object itself was mutated in place, not replaced (the checkpoint ring
  //aliases it — rebinding would desynchronise undo).
  C.ok(r.entry === r.entryObj, `repair mutates the entry in place: ${name}`);
}

//--- 9. a layer whose footprint misses the new tiles replays NOTHING -----------
//The cheapest case, and the common one when flying over unpainted terrain: mark the new
//tiles resolved and return. Guarded by counting brush invocations.
{
  //Strokes confined to the S1 corner; S2 is far away.
  const layer = { layerId: 'FOOT', ops: [
    C.stroke('brush', [C.dab(10, 10)], { payload: { radius: 12, strength: 0.9 } })
  ] };
  const w = C.makeWorld(ALand);
  C.addAll(w, S1);
  TC._test.layerCoverage(w.director, layer, CTX, w.tileSize);

  const real = w.director.paintStroke;
  let strokes = 0;
  w.director.paintStroke = function(o){ strokes++; return real.call(w.director, o); };

  C.addAll(w, S2);
  TC._test.layerCoverage(w.director, layer, CTX, w.tileSize);
  w.director.paintStroke = real;

  C.ok(strokes === 0, 'a stream-in outside the layer footprint replays no dabs', `${strokes} dabs`);
  const e = TC._test.entryFor(w.director, layer.layerId);
  const unresolved = TC._test.missing(w.director, e);
  C.ok(unresolved.length === 0, 'the skipped tiles are still marked resolved',
       `${unresolved.length} unresolved`);
}

//--- 10. memory bound: coverage never outlives residency ----------------------
//Incremental growth removed the full replay's implicit reset, so pruning is now the only
//thing keeping the cache bounded. Evict half the world and re-resolve.
{
  const layer = { layerId: 'MEM', ops: LOCAL['bucket + eraser'] };
  const w = C.makeWorld(ALand);
  C.addAll(w, ALL);
  TC._test.layerCoverage(w.director, layer, CTX, w.tileSize);
  const grown = Object.keys(TC._test.entryFor(w.director, layer.layerId).tiles).length;
  C.ok(grown > 0, 'bucket layer holds coverage for the resident set', `${grown} tiles`);

  for(const t of S2) w.removeTile(t[0], t[1], t[2]);          //eviction
  TC._test.layerCoverage(w.director, layer, CTX, w.tileSize);

  const e = TC._test.entryFor(w.director, layer.layerId);
  let stray = null;
  for(const id in e.tiles){ if(!w.map.has(Number(id))){ stray = id; break; } }
  C.ok(stray === null, 'evicted tiles are pruned from entry.tiles', stray);
  for(const id in e.covTiles){ if(!w.map.has(Number(id))){ stray = id; break; } }
  C.ok(stray === null, 'evicted tiles are pruned from covTiles', stray);
  C.ok(Object.keys(e.tiles).length <= w.map.size, 'coverage stays bounded by residency',
       `${Object.keys(e.tiles).length} vs ${w.map.size}`);
}

//--- 11. eviction round-trip is still correct ---------------------------------
//Evict, resolve (prunes), re-stream, resolve (repairs) → cold reference.
for(const name in LOCAL){
  const layer = { layerId: 'EV_' + name, ops: LOCAL[name] };
  const w = C.makeWorld(ALand);
  C.addAll(w, ALL);
  TC._test.layerCoverage(w.director, layer, CTX, w.tileSize);

  for(const t of S2) w.removeTile(t[0], t[1], t[2]);
  TC._test.layerCoverage(w.director, layer, CTX, w.tileSize);
  C.addAll(w, S2);
  const back = TC._test.layerCoverage(w.director, layer, CTX, w.tileSize);

  const ref = C.coldReference(ALand, layer, CTX, ALL);
  C.identical(back, ref.tiles, w, `eviction round-trip matches cold reference: ${name}`);
}

//--- 12. one tile at a time (the real camera jump) -----------------------------
//Tiles arrive a few per frame, each triggering a resolve. Every intermediate state must be
//correct, and the end state must equal the cold reference.
for(const name in LOCAL){
  const layer = { layerId: 'DRIP_' + name, ops: LOCAL[name] };
  const w = C.makeWorld(ALand);
  C.addAll(w, S1);
  TC._test.layerCoverage(w.director, layer, CTX, w.tileSize);
  for(const t of S2){
    w.addTile(t[0], t[1], t[2]);
    TC._test.layerCoverage(w.director, layer, CTX, w.tileSize);
  }
  const final = TC._test.layerCoverage(w.director, layer, CTX, w.tileSize);
  const ref = C.coldReference(ALand, layer, CTX, ALL);
  C.identical(final, ref.tiles, w, `drip-fed stream-in matches cold reference: ${name}`);
}

//--- 13. undo across a stream-in ------------------------------------------------
//Checkpoints now match on signature alone and get repaired, so undoing right after a jump
//must still land on the cold reference (it used to fall back to a full replay).
{
  const base = LOCAL['strokes only'];
  const extra = C.stroke('brush', [C.dab(15, 60)], { payload: { radius: 22, strength: 0.9 } });
  const short = { layerId: 'UNDO', ops: base };
  const long = { layerId: 'UNDO', ops: base.concat([extra]) };

  const w = C.makeWorld(ALand);
  C.addAll(w, S1);
  TC._test.layerCoverage(w.director, short, CTX, w.tileSize);
  TC._test.layerCoverage(w.director, long, CTX, w.tileSize);
  C.addAll(w, S2);                                        //jump mid-history
  const undone = TC._test.layerCoverage(w.director, short, CTX, w.tileSize);

  const ref = C.coldReference(ALand, short, CTX, ALL);
  C.identical(undone, ref.tiles, w, 'undo after a stream-in matches cold reference');
}

//--- 14. tail-append composes with incremental growth --------------------------
{
  const base = LOCAL['bucket + eraser'];
  const extra = C.stroke('brush', [C.dab(55, 20)], { payload: { radius: 20, strength: 0.6 } });
  const w = C.makeWorld(ALand);
  C.addAll(w, S1);
  TC._test.layerCoverage(w.director, { layerId: 'TA', ops: base }, CTX, w.tileSize);
  C.addAll(w, S2);                                        //grow, then paint
  const long = { layerId: 'TA', ops: base.concat([extra]) };
  const out = TC._test.layerCoverage(w.director, long, CTX, w.tileSize);

  const ref = C.coldReference(ALand, long, CTX, ALL);
  C.identical(out, ref.tiles, w, 'tail-append after a stream-in matches cold reference');
}

//--- 15. the escape hatches ----------------------------------------------------
//blur/smudge and in-place transforms are NOT tile-local; they must be classified as such and
//must still produce the cold-reference result after a stream-in (via full replay).
{
  const blur = { layerId: 'BL', ops: [
    C.bucket(),
    C.stroke('blur', [C.dab(48, 48)], { payload: { radius: 40, strength: 1 } })
  ] };
  C.ok(!TC._test.tileLocal(blur), 'a blur layer is not tile-local');
  C.ok(!TC._test.tileLocal({ ops: [C.stroke('smudge', [C.dab(1, 1)])] }), 'a smudge layer is not tile-local');
  C.ok(!TC._test.tileLocal({ ops: [{ op: { kind: 'transform', payload: {} } }] }),
    'an in-place transform layer is not tile-local');
  C.ok(TC._test.tileLocal({ ops: [{ op: { kind: 'transform', payload: { srcId: 'g' } } }] }),
    'a clipboard-paste transform (frozen srcId) IS tile-local');
  C.ok(TC._test.tileLocal(blur.ops ? { ops: LOCAL['bucket + eraser'] } : null),
    'a bucket+eraser layer is tile-local');
  C.ok(TC._test.wholeWorld({ ops: LOCAL['bucket + eraser'] }), 'a bucket layer is whole-world');
  C.ok(!TC._test.wholeWorld({ ops: LOCAL['strokes only'] }), 'a dabs-only layer is not whole-world');

  const r = streamIn(blur, CTX);
  const ref = C.coldReference(ALand, blur, CTX, ALL);
  C.identical(r.tiles, ref.tiles, r.world, 'blur layer still matches cold reference after a stream-in');
}

//--- 16. promoteLayerCoverage carries the CLONE-time covered set ---------------
//The bug: covTiles was stamped at COMMIT time, so a tile that streamed in mid-stroke was
//claimed as covered although the pre-stroke ops never ran on it — the layer then silently
//vanished from that tile. The clone-time set leaves it unresolved, and the repair fixes it.
{
  const base = LOCAL['bucket + eraser'];
  const layer = { layerId: 'PROMO', ops: base };
  const w = C.makeWorld(ALand);
  C.addAll(w, S1);

  //Stroke starts: seed the preview store from the current coverage.
  const seed = TC.cloneLayerCoverage(w.director, layer, CTX);
  C.ok(!!seed.covTiles, 'cloneLayerCoverage returns the covered set');

  //The drag paints live into the preview store — that is what makes the store equal to a
  //replay of the committed op, and hence promotable.
  const DAB = { worldX: 20, worldZ: 20, radius: 18, strength: 0.8 };
  TC.paintPreviewDab(w.director, seed, { toolId: 'brush', ...DAB });

  //A tile streams in DURING the drag.
  C.addAll(w, S2);

  //Stroke commits: the op is appended and the preview store is promoted.
  const extra = C.stroke('brush', [C.dab(DAB.worldX, DAB.worldZ)],
    { payload: { radius: DAB.radius, strength: DAB.strength } });
  const committed = { layerId: 'PROMO', ops: base.concat([extra]) };
  TC.promoteLayerCoverage(w.director, committed, CTX, seed.tiles, seed.covTiles);

  //The mid-drag tiles must NOT be claimed as covered...
  const e = TC._test.entryFor(w.director, 'PROMO');
  const stillMissing = TC._test.missing(w.director, e);
  C.ok(stillMissing.length === S2.length,
    'tiles that streamed in mid-stroke are left unresolved after promote',
    `${stillMissing.length} vs ${S2.length}`);

  //...and the next resolve repairs them to the cold reference.
  const out = TC._test.layerCoverage(w.director, committed, CTX, w.tileSize);
  const ref = C.coldReference(ALand, committed, CTX, ALL);
  C.identical(out, ref.tiles, w, 'promote + repair matches cold reference');
}

//--- 17. routes coverage repairs incrementally too -----------------------------
//Same shape, simpler: ribbon coverage is a pure world-space function per tile.
{
  //A ribbon sampler with an AABB spanning the world, as PathSolve.ribbonSampler returns.
  function ribbon(cx, cz, r){
    const f = (wx, wz) => {
      const d = Math.hypot(wx - cx, wz - cz);
      return d >= r ? 0 : 1 - d / r;
    };
    f.aabb = { minX: cx - r, maxX: cx + r, minZ: cz - r, maxZ: cz + r };
    return f;
  }
  const layer = { layerId: 'RT', routes: [ribbon(48, 48, 60)], routesSig: 'v1' };

  const w = C.makeWorld(ALand);
  C.addAll(w, S1);
  TC._test.routesCoverage(w.director, layer, w.tileSize);
  const e0 = TC._test.routesEntryFor(w.director, 'RT');
  const before = Object.assign({}, e0.tiles);

  C.addAll(w, S2);
  const grown = TC._test.routesCoverage(w.director, layer, w.tileSize);

  let rebuilt = 0;
  for(const id in before) if(grown[id] !== before[id]) rebuilt++;
  C.ok(rebuilt === 0, 'routes repair does not rebuild resolved tiles', `${rebuilt} rebuilt`);

  //Compare against a cold build in a fresh world.
  const w2 = C.makeWorld(ALand); C.addAll(w2, ALL);
  const ref = TC._test.routesCoverage(w2.director, { layerId: 'RT', routes: layer.routes, routesSig: 'v1' }, w2.tileSize);
  C.ok(C.totalMass(ref) > 0, 'routes reference is non-empty');
  C.identical(grown, ref, w, 'routes repair matches a cold build');

  //Changing the signature (editing the route) must rebuild cleanly.
  const edited = { layerId: 'RT', routes: [ribbon(20, 20, 40)], routesSig: 'v2' };
  const rebuiltTiles = TC._test.routesCoverage(w.director, edited, w.tileSize);
  const w3 = C.makeWorld(ALand); C.addAll(w3, ALL);
  const ref2 = TC._test.routesCoverage(w3.director, { layerId: 'RT', routes: edited.routes, routesSig: 'v2' }, w3.tileSize);
  C.identical(rebuiltTiles, ref2, w, 'a routes signature change rebuilds cleanly');

  //And eviction prunes.
  for(const t of S2) w.removeTile(t[0], t[1], t[2]);
  TC._test.routesCoverage(w.director, edited, w.tileSize);
  const e = TC._test.routesEntryFor(w.director, 'RT');
  let stray = null;
  for(const id in e.tiles){ if(!w.map.has(Number(id))){ stray = id; break; } }
  C.ok(stray === null, 'routes cache prunes evicted tiles', stray);
}

//--- 18. dropCoverageCaches clears everything ---------------------------------
{
  const layer = { layerId: 'DROP', ops: LOCAL['strokes only'] };
  const w = C.makeWorld(ALand); C.addAll(w, ALL);
  TC._test.layerCoverage(w.director, layer, CTX, w.tileSize);
  C.ok(!!TC._test.entryFor(w.director, 'DROP'), 'entry exists before the drop');
  TC.dropCoverageCaches(w.director);
  C.ok(!TC._test.entryFor(w.director, 'DROP'), 'dropCoverageCaches clears the layer cache');
  C.ok(!w.director._texLayerCkpt, 'dropCoverageCaches clears the checkpoint ring');
  C.ok(!w.director._texRoutesCache, 'dropCoverageCaches clears the routes cache');
  //and a resolve after the drop still lands on the cold reference
  const out = TC._test.layerCoverage(w.director, layer, CTX, w.tileSize);
  const ref = C.coldReference(ALand, layer, CTX, ALL);
  C.identical(out, ref.tiles, w, 'resolve after dropCoverageCaches matches cold reference');
}

C.done('texture-coverage incremental');
