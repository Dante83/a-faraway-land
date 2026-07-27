//check-idempotence.js — Bake & Export must be idempotent (2026-07-27).
//
//⌘B composites the live terrain INTO tiles/height (save.js _bakeHeightPyramid), tile by
//tile, via B.composeCoherentHeightTile. For a tile that is not resident that compose is
//"fetch the disk tile, apply the height journal, apply every visible grid delta" — which
//silently assumes the disk tile is PRISTINE. After one bake it is not: it holds the first
//bake's output. The op logs are never pruned, so the next bake re-applies every delta on
//top, and since which tiles are resident differs from bake to bake, the pyramid ends up
//carrying a different vintage per tile — with the boundaries on quadrant-aligned ancestor
//re-exports, i.e. right down the middle of the world.
//
//The fix is a write-once pristine sidecar: before the bake overwrites tiles/height/L/X_Y.png
//it copies the current bytes to tiles/height-src/L/X_Y.png (recorded in the .aland manifest),
//and the compose sources from there ever after. This models both algorithms against a fake
//disk and asserts the fixed one is stable while the old one drifts — so the check cannot
//pass for the wrong reason.
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '../..');
const FILES = [
  'src/js/core/schema.js',
  'src/js/core/tile-math.js',
  'src/js/runtime/layers/LayerReplay.js'
];
const AL = {};
for(const f of FILES) new Function('ALand', fs.readFileSync(path.resolve(ROOT, f), 'utf8'))(AL);
const tm = AL.core.tileMath;
const LR = AL.runtime.layers.LayerReplay;

const tileSize = 64, TILES = 4, maxLod = 2, VS = 500;
const stub = { heightSource: { tileSize, maxLod } };

let failures = 0;
function check(ok, label, detail){
  console.log(`[${ok ? ' ok ' : 'FAIL'}] ${label}${detail != null ? ' — ' + detail : ''}`);
  if(!ok) failures++;
}

//--- the world's pristine bytes, as they sit on a freshly-saved project -----------------
const PRISTINE = new Map();
for(let lod = 0; lod <= maxLod; lod++){
  const c = TILES >> lod, lws = tileSize * Math.pow(2, lod), wpp = lws / (tileSize - 1);
  for(let ty = 0; ty < c; ty++) for(let tx = 0; tx < c; tx++){
    const d = new Float32Array(tileSize * tileSize);
    for(let py = 0; py < tileSize; py++) for(let px = 0; px < tileSize; px++){
      d[py * tileSize + px] = 0.35 + 0.15 * Math.sin((ty * lws + py * wpp) * 0.02)
                                          * Math.cos((tx * lws + px * wpp) * 0.015);
    }
    PRISTINE.set(`${lod}/${tx}_${ty}`, d);
  }
}

//--- the authored edits: a stroke journal plus one whole-world grid bake ----------------
const journal = new Map();     //LOD-0 tileId -> {x, y, w, h, vals}
function journalDelta(tx, ty, texel, delta){
  const id = tm.tileId(0, tx, ty);
  let e = journal.get(id);
  if(!e){ e = { x: tx, y: ty, w: tileSize, h: tileSize, vals: new Map() }; journal.set(id, e); }
  e.vals.set(texel, (e.vals.get(texel) || 0) + delta);
}
for(const [tx, ty] of [[1, 1], [1, 2], [2, 1]]){
  for(let py = 10; py < 50; py++) for(let px = 10; px < 50; px++){
    journalDelta(tx, ty, py * tileSize + px, 0.03 * Math.sin(px * 0.3) * Math.cos(py * 0.25));
  }
}
const gn = 129, world = TILES * tileSize;
const gdelta = new Float32Array(gn * gn);
for(let y = 0; y < gn; y++) for(let x = 0; x < gn; x++){
  gdelta[y * gn + x] = 0.05 * Math.sin(x * 0.11) * Math.cos(y * 0.09);
}
const BAKE = { delta: gdelta, w: gn, h: gn, worldX: world, worldZ: world };

//The compose every path shares: PRISTINE bytes -> journal -> visible grid deltas.
function compose(src, lod, tx, ty){
  const id = tm.tileId(lod, tx, ty);
  const tile = { data: src.slice(), width: tileSize, height: tileSize, x: tx, y: ty, lod };
  const gmap = new Map();
  journal.forEach((e) => e.vals.forEach((d, texel) => tm.deltaMapSet(gmap, e.x, e.y, texel, e.w, d)));
  tm.boxFilterDeltasToTile(gmap, lod, tx, ty, tileSize).forEach((d, i) => {
    const nv = tile.data[i] + d;
    tile.data[i] = nv < 0 ? 0 : (nv > 1 ? 1 : nv);
  });
  LR.applyBakeAssetToTile(stub, tile, id, BAKE, 1);
  return tile.data;
}

//--- one Bake & Export over a fake disk -------------------------------------------------
//`resident` = the tiles the render cache happens to hold this time; the compose returns
//those from memory and never reads disk, which is why the bug's footprint moves around
//between bakes. Everything else goes through the pristine-source rules.
function bake(disk, sidecar, index, resident, fixed){
  const jobs = [];
  for(let lod = 0; lod <= maxLod; lod++){
    const c = TILES >> lod;
    for(let ty = 0; ty < c; ty++) for(let tx = 0; tx < c; tx++) jobs.push([lod, tx, ty]);
  }
  for(const [lod, tx, ty] of jobs){
    const key = `${lod}/${tx}_${ty}`;
    //Preserve BEFORE anything overwrites the tile, and for EVERY job tile — including the
    //resident ones. A tile resident at this bake needs no sidecar to be baked correctly
    //now, but skipping it means the NEXT bake, when it has been evicted, finds only this
    //bake's composited output and treats that as pristine. (save.js runs
    //_preservePristineHeight ahead of the compose unconditionally for exactly this reason.)
    if(fixed && index[key] === undefined){
      if(disk.has(key)){ sidecar.set(key, disk.get(key).slice()); index[key] = 1; }
      else index[key] = 0;
    }
    if(resident.has(key)){
      //Resident: the live composite is already correct, written out as-is.
      disk.set(key, compose(PRISTINE.get(key), lod, tx, ty));
      continue;
    }
    //Non-resident: rebuild from the most trustworthy pristine source available.
    const src = (fixed && index[key] === 1) ? sidecar.get(key) : disk.get(key);
    disk.set(key, compose(src, lod, tx, ty));
  }
}

function worstDiff(a, b){
  let worst = 0, at = null;
  for(const [k, va] of a){
    const vb = b.get(k);
    if(!vb){ return { m: Infinity, at: k + ' (missing)' }; }
    for(let i = 0; i < va.length; i++){
      const d = Math.abs(va[i] - vb[i]);
      if(d > worst){ worst = d; at = k; }
    }
  }
  return { m: worst * VS, at };
}

function run(fixed){
  const disk = new Map();
  for(const [k, v] of PRISTINE) disk.set(k, v.slice());
  const sidecar = new Map(), index = {};
  //Two bakes with DIFFERENT resident sets, the way two real sessions would differ.
  bake(disk, sidecar, index, new Set(['0/1_1', '0/2_2', '1/0_0']), fixed);
  const afterFirst = new Map();
  for(const [k, v] of disk) afterFirst.set(k, v.slice());
  bake(disk, sidecar, index, new Set(['0/2_1', '1/1_1']), fixed);
  return { afterFirst, afterSecond: disk, sidecar, index };
}

//--- 1. the fix: a second bake changes nothing -------------------------------------------
const good = run(true);
const gd = worstDiff(good.afterFirst, good.afterSecond);
check(gd.m === 0, 'a second Bake & Export leaves the height pyramid byte-identical',
      `worst ${gd.m.toFixed(6)} m${gd.at ? ' at ' + gd.at : ''}`);

//--- 2. and the bake output is what a compose from pristine says it should be -------------
let worstTruth = 0, truthAt = null;
for(const [k, v] of good.afterSecond){
  const [lod, xy] = k.split('/');
  const [tx, ty] = xy.split('_').map(Number);
  const want = compose(PRISTINE.get(k), Number(lod), tx, ty);
  for(let i = 0; i < v.length; i++){
    const d = Math.abs(v[i] - want[i]);
    if(d > worstTruth){ worstTruth = d; truthAt = k; }
  }
}
check(worstTruth === 0, 'every baked tile equals pristine + journal + grids',
      `worst ${(worstTruth * VS).toFixed(6)} m${truthAt ? ' at ' + truthAt : ''}`);

//--- 3. the sidecar really did capture PRISTINE bytes, not composited ones ---------------
let worstSide = 0, sideAt = null;
for(const [k, v] of good.sidecar){
  const p = PRISTINE.get(k);
  for(let i = 0; i < v.length; i++){
    const d = Math.abs(v[i] - p[i]);
    if(d > worstSide){ worstSide = d; sideAt = k; }
  }
}
check(good.sidecar.size > 0 && worstSide === 0,
      'tiles/height-src holds the pristine bytes',
      `${good.sidecar.size} sidecars, worst ${(worstSide * VS).toFixed(6)} m${sideAt ? ' at ' + sideAt : ''}`);

//--- 4. the check has teeth: the OLD algorithm must visibly drift ------------------------
const bad = run(false);
const bd = worstDiff(bad.afterFirst, bad.afterSecond);
check(bd.m > 1, 'the pre-fix algorithm drifts on a second bake (so this check has teeth)',
      `worst ${bd.m.toFixed(3)} m${bd.at ? ' at ' + bd.at : ''}`);

console.log('');
console.log(failures ? `${failures} check(s) FAILED` : 'all checks passed');
process.exit(failures ? 1 : 0);
