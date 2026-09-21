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
  'src/js/runtime/streaming/TileCache.js',   //owns streaming.tileTouched (every height write)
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

//--- 5. RELOADING AFTER A BAKE MUST NOT MOVE THE TERRAIN ---------------------------------
//The bake being idempotent (1-4) says nothing about what the EDITOR sees afterwards, and
//that is a second, independent way to double every edit.
//
//The editor is not the runtime. Every height tile that streams in gets the layer stack's
//stroke journal re-applied on top — the op log is the authoring truth, not the tile. So if
//the editor streams from tiles/height after a bake has composited into it, the live terrain
//is baked + journal: every edited region at DOUBLE its authored height, with hard seams
//against the untouched tiles next door. Reported from the browser as "terrain broken and
//exaggerated"; it had stayed invisible only because Bake & Export threw on its first tile
//(a missing `var B`) and so tiles/height never actually changed.
//
//The rule under test is the one layer-bridge installs on d._urlForTile:
//   index absent → tiles/height   (no bake has touched it; the disk tile IS pristine)
//   index === 1  → tiles/height-src
//   index === 0  → ABSENT, a 404 (there was nothing to preserve, so pristine is "no tile")
//⚠ that last line is the one worth protecting: falling back to tiles/height for a recorded
//`false` hands back the bake's own output and doubles it just as surely.
function streamPristine(key, index, disk, sidecar){
  if(index[key] === undefined) return disk.get(key);   //never baked → disk is still pristine
  if(index[key] === 1) return sidecar.get(key);
  return null;                                          //recorded absent → 404, as before
}

function reloadWorst(state, useSidecars){
  let worst = 0, at = null;
  for(const [key] of state.afterSecond){
    const [lod, xy] = key.split('/');
    const [tx, ty] = xy.split('_').map(Number);
    const src = useSidecars
      ? streamPristine(key, state.index, state.afterSecond, state.sidecar)
      : state.afterSecond.get(key);                     //the bug: stream the BAKED pyramid
    if(!src) continue;                                  //missing tile — nothing rendered
    //What the editor shows: the streamed tile with the journal + grids applied over it.
    const live = compose(src, Number(lod), tx, ty);
    const want = compose(PRISTINE.get(key), Number(lod), tx, ty);
    for(let i = 0; i < live.length; i++){
      const d = Math.abs(live[i] - want[i]);
      if(d > worst){ worst = d; at = key; }
    }
  }
  return { m: worst * VS, at };
}

const rl = reloadWorst(good, true);
check(rl.m === 0,
      'reopening the project after a bake shows the SAME terrain (stream from height-src)',
      `worst ${rl.m.toFixed(6)} m${rl.at ? ' at ' + rl.at : ''}`);

//...and the teeth: streaming the baked pyramid instead visibly doubles the edits.
const rlBad = reloadWorst(good, false);
check(rlBad.m > 1,
      'streaming tiles/height after a bake DOES double the edits (so check 5 has teeth)',
      `worst ${rlBad.m.toFixed(3)} m${rlBad.at ? ' at ' + rlBad.at : ''}`);

//--- 6. THE BOOT RACE: the index arrives AFTER tiles have started streaming ---------------
//Getting the URL rule right is not enough on its own, and this is where the first attempt
//still came up doubled in the browser. The index lives in the .aland manifest, which is a
//separate fetch in onDirectorReady's chain, while the director starts streaming the moment
//map.json parses. Every tile that lands in that window was fetched from tiles/height —
//and at boot the window catches the COARSE pyramid, i.e. exactly the tiles a bake rewrites.
//
//So the editor sweeps once when the manifest lands: any tile fetched while the index was
//unknown is re-sourced from tiles/height-src before grid assets and layers.json compose
//against it. Modelled here as "early tiles hold baked bytes; repair, then render".
{
  const state = good;
  //Half the pyramid streams before the manifest resolves; the rest after.
  const keys = [...state.afterSecond.keys()];
  const early = new Set(keys.filter((_, i) => i % 2 === 0));

  const render = (repair) => {
    let worst = 0, at = null;
    for(const key of keys){
      const [lod, xy] = key.split('/');
      const [tx, ty] = xy.split('_').map(Number);
      //What the tile physically holds when it lands.
      let held = early.has(key)
        ? state.afterSecond.get(key)                       //fetched pre-index → BAKED bytes
        : streamPristine(key, state.index, state.afterSecond, state.sidecar);
      //The sweep: a tile fetched before the index was known is re-sourced from the sidecar.
      if(repair && early.has(key)){
        held = streamPristine(key, state.index, state.afterSecond, state.sidecar);
      }
      if(!held) continue;
      const live = compose(held, Number(lod), tx, ty);
      const want = compose(PRISTINE.get(key), Number(lod), tx, ty);
      for(let i = 0; i < live.length; i++){
        const d = Math.abs(live[i] - want[i]);
        if(d > worst){ worst = d; at = key; }
      }
    }
    return { m: worst * VS, at };
  };

  const swept = render(true);
  check(swept.m === 0,
        'tiles that streamed before the .aland loaded are re-sourced, so load is correct',
        `worst ${swept.m.toFixed(6)} m${swept.at ? ' at ' + swept.at : ''}`);

  const unswept = render(false);
  check(unswept.m > 1,
        'without the sweep the boot race alone still doubles them (so check 6 has teeth)',
        `worst ${unswept.m.toFixed(3)} m${unswept.at ? ' at ' + unswept.at : ''}`);
}

console.log('');
console.log(failures ? `${failures} check(s) FAILED` : 'all checks passed');
process.exit(failures ? 1 : 0);
