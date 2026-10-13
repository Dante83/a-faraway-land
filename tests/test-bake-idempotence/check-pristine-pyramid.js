//check-pristine-pyramid.js — the coarse PRISTINE height pyramid a bake derives (2026-10-13).
//
//save.js _derivePristineHeightPyramid rebuilds each coarse tiles/height-src tile from the four
//pristine children beneath it. A lod-0 child that no bake has ever touched has NO sidecar — its
//pristine bytes are still in tiles/height. The derive used to read only tiles/height-src, so
//that child's read failed, its quarter of the parent stayed zero-filled (= the bottom of the
//height encoding: −200 m on a [−200, 4000] world), and the parent was saved as pristine and
//marked present. Every coarse tile straddling edited and untouched ground became a pit, the
//sea filled it, and the editor showed cliffs around every edit after the first Bake/Compile —
//including after a reload (Dante's my-brush-test: four Raise strokes on a flat −10 m world).
//
//This runs the REAL function (extracted from save.js) against a fake disk shaped like that
//world, and also runs the old read rule as a control so the check has teeth. A third case
//covers the one-time repair of projects whose bad coarse copies are already on disk.
//
//Run: node tests/test-bake-idempotence/check-pristine-pyramid.js   (exit 0 = all pass)
const fs = require('fs');
const path = require('path');
const ROOT = path.resolve(__dirname, '../..');

let failures = 0;
function check(ok, label, detail){
  console.log(`[${ok ? ' ok ' : 'FAIL'}] ${label}${detail != null ? ' — ' + detail : ''}`);
  if(!ok) failures++;
}

//--- pull the real code out of save.js ---------------------------------------------------
const SAVE = fs.readFileSync(path.join(ROOT, 'editor/src/save.js'), 'utf8');
function extractFunction(src, name){
  const m = new RegExp('\\n\\s*function\\s+' + name + '\\s*\\(').exec(src);
  if(!m) throw new Error('function ' + name + ' not found in save.js');
  const start = m.index + m[0].indexOf('function');
  let i = src.indexOf('{', m.index + m[0].length), depth = 0, j = i, inS = null, line = false, block = false;
  for(; j < src.length; j++){
    const c = src[j], n = src[j + 1];
    if(line){ if(c === '\n') line = false; continue; }
    if(block){ if(c === '*' && n === '/'){ block = false; j++; } continue; }
    if(inS){ if(c === '\\'){ j++; continue; } if(c === inS) inS = null; continue; }
    if(c === '/' && n === '/'){ line = true; j++; continue; }
    if(c === '/' && n === '*'){ block = true; j++; continue; }
    if(c === '"' || c === "'"){ inS = c; continue; }
    if(c === '{') depth++;
    else if(c === '}'){ depth--; if(depth === 0){ j++; break; } }
  }
  return src.slice(start, j);
}
function extractVar(src, name){
  const m = new RegExp('\\n\\s*var\\s+' + name + '\\s*=[^\\n]*\\n').exec(src);
  if(!m) throw new Error('var ' + name + ' not found in save.js');
  return m[0].trim();
}
const CODE = [extractVar(SAVE, 'HEIGHT_SRC_DERIVE_VERSION'),
              extractFunction(SAVE, '_densePyramidCoords'),
              extractFunction(SAVE, '_derivePristineHeightPyramid')].join('\n\n');

//The real edge-aligned quadrant downsample.
const AL = { core: {} };
new Function('ALand', fs.readFileSync(path.join(ROOT, 'src/js/core/mip-generator.js'), 'utf8'))(AL);

//--- a world like my-brush-test: 4 × 4 lod-0 tiles, flat −10 m on a [−200, 4000] encoding ----
const TS = 16, N = 4, MAXLOD = 2, LO = -200, HI = 4000;
const norm = (m) => (m - LO) / (HI - LO), metres = (v) => LO + v * (HI - LO);
const mapJson = { bounds: { size: [TS * N, TS * N] }, sources: { height: { tileSize: TS, maxLod: MAXLOD } } };
function flat(m){ return new Float32Array(TS * TS).fill(norm(m)); }

//Fresh scaffold on disk: every level of tiles/height, flat −10 m. Then a bake edited three
//lod-0 tiles: their pristine copy went to height-src (index 1) and tiles/height took the edit.
function makeWorld(){
  const disk = new Map();
  for(let lod = 0; lod <= MAXLOD; lod++){
    const c = N >> lod;
    for(let y = 0; y < c; y++) for(let x = 0; x < c; x++) disk.set(`tiles/height/${lod}/${x}_${y}.png`, flat(-10));
  }
  const index = {};
  for(const [x, y] of [[1, 1], [2, 1], [1, 2]]){
    disk.set(`tiles/height-src/0/${x}_${y}.png`, flat(-10));
    disk.set(`tiles/height/0/${x}_${y}.png`, flat(120));          //the bake's composited output
    index[`0/${x}_${y}`] = 1;
  }
  return { disk, index };
}

function runDerive(world, manifest, oldRule){
  const B = {
    hasPristineHeight(lod, x, y){
      const v = world.index[`${lod}/${x}_${y}`];
      if(oldRule) return v === undefined ? (lod === 0 ? false : null) : !!v;   //old code: lod 0 always read from height-src
      return v === undefined ? null : !!v;
    },
    _setPristineHeight(lod, x, y, present){ world.index[`${lod}/${x}_${y}`] = present ? 1 : 0; },
    manifest(){ return manifest; }
  };
  const director = { mapJson, encodeHeightTilePng: (t) => Promise.resolve(t) };
  const env = {
    window: { ALandEditor: B },
    ALand: { core: AL.core, runtime: { streaming: {
      decodeHeightmapPng(url){
        const key = url.replace(/\?.*$/, '');
        const d = world.disk.get(key);
        return d ? Promise.resolve({ data: d, width: TS, height: TS }) : Promise.reject(new Error('404 ' + key));
      }
    } } },
    U: (rel) => rel, _cacheBust: (u) => u + '?n=1', blobToBase64: (t) => Promise.resolve(t),
    HEIGHTSRC_PATH: 'tiles/height-src',
    postTile(p, tile){ world.disk.set(p, tile.data); return Promise.resolve(); }
  };
  const fn = new Function(...Object.keys(env), CODE + '\nreturn _derivePristineHeightPyramid;')(...Object.values(env));
  return fn(director);
}

function coarseRange(world){
  let lo = Infinity, hi = -Infinity, worst = null;
  for(const [k, d] of world.disk){
    if(!/^tiles\/height-src\/[1-9]/.test(k)) continue;
    for(const v of d){ const m = metres(v); if(m < lo){ lo = m; worst = k; } if(m > hi) hi = m; }
  }
  return { lo, hi, worst };
}

(async () => {
  //--- 1. the fix: every coarse pristine tile is the flat −10 m it should be -----------------
  {
    const w = makeWorld(), manifest = { baked: { heightSrc: w.index } };
    const n = await runDerive(w, manifest, false);
    const r = coarseRange(w);
    check(n === 5, 'derives all 5 coarse pristine tiles (4 at lod 1, 1 at lod 2)', n);
    check(Math.abs(r.lo + 10) < 0.01 && Math.abs(r.hi + 10) < 0.01, 'coarse pristine tiles are flat −10 m — untouched children read from tiles/height', `${r.lo.toFixed(2)}..${r.hi.toFixed(2)} m`);
    check(manifest.baked.heightSrcDerive === 2, 'stamps baked.heightSrcDerive = 2', manifest.baked.heightSrcDerive);
    const again = await runDerive(w, manifest, false);
    check(again === 0, 'a second bake derives nothing new (only gaps, once stamped)', again);
  }
  //--- 2. teeth: the old read rule produces the pits ----------------------------------------
  {
    const w = makeWorld();
    await runDerive(w, { baked: { heightSrc: w.index } }, true);
    const r = coarseRange(w);
    check(r.lo < -199, 'control: reading only tiles/height-src zero-fills untouched ground to −200 m', `${r.lo.toFixed(2)} m at ${r.worst}`);
  }
  //--- 3. repair: a project baked by the old code is re-derived once ------------------------
  {
    const w = makeWorld();
    await runDerive(w, { baked: { heightSrc: w.index } }, true);          //the broken first bake
    const manifest = { baked: { heightSrc: w.index } };                     //unstamped: pre-fix project
    const before = coarseRange(w).lo;
    const n = await runDerive(w, manifest, false);
    const r = coarseRange(w);
    check(before < -199 && n === 5 && Math.abs(r.lo + 10) < 0.01, 'repair: an unstamped project re-derives its marked coarse copies', `before ${before.toFixed(1)} m → ${r.lo.toFixed(2)}..${r.hi.toFixed(2)} m, ${n} tiles`);
    check(manifest.baked.heightSrcDerive === 2, '…and is stamped so it never repeats');
  }
  console.log(failures ? `\n${failures} FAILED` : '\nall checks passed');
  process.exit(failures ? 1 : 0);
})();
