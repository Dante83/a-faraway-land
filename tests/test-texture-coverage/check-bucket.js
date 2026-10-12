//check-bucket.js — the Paint Bucket (Fill) replay, TextureCompositor._bucketFill.
//
//Two bugs fixed 2026-10-11, and the compatibility rule that came with them:
//  • the 3D replay IGNORED the marquee/lasso selection a bucket op was filed with and flooded
//    every tile (the World workspace's preview already clipped it, so the two disagreed);
//  • Shift-click could not empty a layer.
//Legacy bucket ops (no payload.fill) recorded a strength slider and a Shift state the replay
//never read — they must keep flooding to exactly 1. Only ops carrying `fill` read amount/erase.

const C = require('./common');
const ALand = C.loadALand();

function freshWorld(){
  const w = C.makeWorld(ALand);
  const { S1, S2 } = C.tileSets(w); C.addAll(w, S1); C.addAll(w, S2);
  return w;
}
function replay(w, ops){
  return w.TC._test.replayCoverage(w.director, { layerId: 'B', ops }, C.makeCtx(), null, 0, null);
}
function bk(payload){ return { op: { kind: 'stroke', toolId: 'bucket', payload: payload || {} } }; }
//Coverage at a world point on its LOD-0 tile.
function at(w, tiles, wx, wz){
  const ts = w.tileSize, tx = Math.floor(wx / ts), ty = Math.floor(wz / ts);
  const t = tiles[w.tm.tileId(0, tx, ty)]; if(!t) return null;
  const sp = ts / (t.width - 1);
  return t.data[Math.round((wz - ty * ts) / sp) * t.width + Math.round((wx - tx * ts) / sp)];
}
function allEqual(tiles, v){
  for(const id in tiles){ const d = tiles[id].data; for(let i = 0; i < d.length; i++) if(d[i] !== v) return false; }
  return true;
}
const rect = (minX, minZ, maxX, maxZ, feather) =>
  ({ shapes: [{ kind: 'rect', op: 'add', feather: feather || 0, minX, minZ, maxX, maxZ }] });

//--- legacy ops are untouched ---------------------------------------------------
{
  const w = freshWorld();
  const legacy = replay(w, [bk({ strength: 0.6, invert: true })]);
  C.ok(Object.keys(legacy).length === w.map.size, 'legacy bucket allocates every resident tile');
  C.ok(allEqual(legacy, 1), 'legacy bucket (strength 0.6, Shift held) still floods to exactly 1');
  const ref = replay(freshWorld(), [C.bucket()]);
  C.identical(legacy, ref, w, 'legacy bucket ≡ the bare bucket the other checks use');
}

//--- selection clips the fill (legacy AND new) ----------------------------------
{
  const w = freshWorld();
  const sel = rect(10, 10, 40, 40);
  const t = replay(w, [bk({ selection: sel })]);
  C.ok(at(w, t, 20, 20) === 1, 'inside the selection: filled');
  C.ok(at(w, t, 70, 70) === 0 || at(w, t, 70, 70) === null, 'outside the selection: untouched');
  C.ok(!t[w.tm.tileId(0, 2, 2)], 'a tile wholly outside the selection is not even allocated');
}

//--- amount + erase on fill ops --------------------------------------------------
{
  const w = freshWorld();
  const t = replay(w, [bk({ strength: 0.9, fill: { amount: 0.5 } })]);
  C.ok(allEqual(t, 0.5), 'fill amount 0.5 on empty coverage → 0.5 everywhere (not the stale strength)');
  const t2 = replay(freshWorld(), [bk({ fill: { amount: 0.5 } }), bk({ fill: { amount: 0.5 } })]);
  C.ok(allEqual(t2, 0.75), 'two half fills → 0.75 (each moves halfway toward full)');
  const t3 = replay(freshWorld(), [C.bucket(), bk({ fill: { amount: 1, erase: true } })]);
  C.ok(allEqual(t3, 0), 'Shift-click (erase) empties a filled layer');
  const t4 = replay(freshWorld(), [C.bucket(), bk({ selection: rect(10, 10, 40, 40), fill: { amount: 1, erase: true } })]);
  C.ok(at(w, t4, 20, 20) === 0 && at(w, t4, 70, 70) === 1, 'erase is clipped to the selection too');
  const t5 = replay(freshWorld(), [bk({ fill: { amount: 0 } })]);
  C.ok(Object.keys(t5).length === 0, 'amount 0 is a no-op (allocates nothing)');
}

//--- the live preview runs the same function -------------------------------------
{
  const w = freshWorld();
  const store = { tiles: {} };
  w.TC.paintPreviewDab(w.director, store, { toolId: 'bucket', worldX: 5, worldZ: 5,
    selection: rect(10, 10, 40, 40), fill: { amount: 0.5 } });
  const ref = replay(freshWorld(), [bk({ selection: rect(10, 10, 40, 40), fill: { amount: 0.5 } })]);
  C.identical(store.tiles, ref, w, 'preview fill ≡ committed replay (what lets _fileStroke promote it)');
}

//--- shapes: gradient / pattern / frozen mask ----------------------------------------
//The world is 3×3 LOD-0 tiles of 32 → 0..96 m. Coverage is read on LOD-0 texels.
{
  const w = freshWorld();
  const lin = replay(w, [bk({ fill: { amount: 1, type: 'gradient',
    gradient: { shape: 'linear', x0: 0, z0: 0, x1: 64, z1: 0, from: 1, to: 0 } } })]);
  const near = (a, b, e) => Math.abs(a - b) <= (e || 1e-4);
  C.ok(near(at(w, lin, 0, 10), 1), 'linear gradient: Start value at the start');
  C.ok(near(at(w, lin, 32, 10), 0.5, 0.02), 'linear gradient: halfway at the middle');
  C.ok(near(at(w, lin, 64, 10), 0) && near(at(w, lin, 90, 10), 0), 'linear gradient: End value at and past the end');
  C.ok(near(at(w, lin, 32, 80), at(w, lin, 32, 10)), 'linear gradient is constant across its direction');
  const rad = replay(freshWorld(), [bk({ fill: { amount: 1, type: 'gradient',
    gradient: { shape: 'radial', x0: 48, z0: 48, x1: 48 + 32, z1: 48, from: 1, to: 0 } } })]);
  C.ok(near(at(w, rad, 48, 48), 1, 0.03) && near(at(w, rad, 48, 16), 0, 0.03) && near(at(w, rad, 64, 48), at(w, rad, 48, 64)),
       'radial gradient: full at the centre, empty at the radius, round');
}
{
  const noise = (cover, soft) => ({ fill: { amount: 1, type: 'pattern', pattern: { kind: 'noise', scale: 10, seed: 7, cover, soft } } });
  C.ok(allEqual(replay(freshWorld(), [bk(noise(1, 0.2))]), 1), 'noise Cover 100% fills everything');
  C.ok(Object.values(replay(freshWorld(), [bk(noise(0, 0.2))])).every(t => t.data.every(v => v === 0)), 'noise Cover 0% fills nothing');
  const half = replay(freshWorld(), [bk(noise(0.5, 0.1))]);
  let m = 0, n = 0; for(const id in half){ for(const v of half[id].data){ m += v; n++; } }
  C.ok(m / n > 0.2 && m / n < 0.8, 'noise Cover 50% fills roughly half (' + (m / n).toFixed(2) + ')');
  //Tile-local: a tile streamed in later replays to the same bytes as with everything resident.
  const w1 = C.makeWorld(ALand); const sets = C.tileSets(w1); C.addAll(w1, sets.S1);
  const partial = replay(w1, [bk(noise(0.5, 0.1))]);
  const full = replay(freshWorld(), [bk(noise(0.5, 0.1))]);
  let same = true; for(const id in partial){ const a = partial[id].data, b = full[id].data; for(let i = 0; i < a.length; i++) if(a[i] !== b[i]) same = false; }
  C.ok(same, 'noise is a pure function of position (residency-independent)');
}
{
  const w = freshWorld();
  const tile = replay(w, [bk({ fill: { amount: 1, type: 'pattern', pattern: { kind: 'image', scale: 16, hardness: 0.5 } } })]);
  C.ok(at(w, tile, 8, 8) === 1 && at(w, tile, 24, 24) === 1, 'image pattern (Round): solid at each tile centre');
  C.ok(at(w, tile, 0, 0) === 0, '…and empty at the tile corners');
  C.ok(Math.abs(at(w, tile, 11, 8) - at(w, tile, 27, 8)) < 1e-6, '…repeating every Scale metres');
}
{
  const w = freshWorld();
  //A 2×2 mask over [36,60]² (inside the middle tile, clear of its shared border texels) —
  //left column 1, right column 0.
  const mask = { delta: new Float32Array([1, 0, 1, 0]), w: 2, h: 2, originX: 36, originZ: 36, spanX: 24, spanZ: 24 };
  const ctx = C.makeCtx({ m1: mask });
  const t = w.TC._test.replayCoverage(w.director, { layerId: 'B', ops: [bk({ fill: { amount: 1, maskId: 'm1' } })] }, ctx, null, 0, null);
  C.ok(at(w, t, 38, 40) === 1, 'mask: filled where the frozen grid says 1');
  C.ok(at(w, t, 58, 40) === 0 && at(w, t, 62, 40) === 0, 'mask: empty where it says 0, and past its edge');
  C.ok(!t[w.tm.tileId(0, 0, 0)] && !t[w.tm.tileId(0, 2, 2)], 'mask: tiles outside its extent are not touched');
  const gone = w.TC._test.replayCoverage(freshWorld().director, { layerId: 'B', ops: [bk({ fill: { amount: 1, maskId: 'missing' } })] }, C.makeCtx(), null, 0, null);
  C.ok(Object.keys(gone).length === 0, 'mask asset missing → the fill does nothing (never a flood)');
}

C.done('check-bucket');
