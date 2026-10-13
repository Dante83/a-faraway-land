//check-lake-preview — the Lake tool's flood-fill preview (editor-side, no engine).
//Extracts _lakePrevFlood + _lakeFillMesh from layer-bridge.js (they're pure given a
//getHeightAt) and drives them against synthetic terrain via a stubbed director/THREE.
//Verifies the pressure-lake preview (round 9): the surface STANDS at the slider even
//over the rim — contained by crest lines, never escaping downhill (round 3's
//basin-escape fix, upgraded) — and an over-ask marks the lowest pour lip with a cone;
//a basin bigger than the preview window falls back to fill-to-slider ("keeps going" —
//the solve is the authority). Extraction is by function name, so renaming those
//functions breaks this check loudly — that's intended.
const fs = require('fs');
const path = require('path');
const LB = path.resolve(__dirname, '../../editor/src/layer-bridge');   //every part, concatenated
const src = fs.readdirSync(LB).filter(f => f.endsWith('.js')).sort().map(f => fs.readFileSync(path.join(LB, f), 'utf8')).join('\n');

function extract(name){
  const i = src.indexOf(`function ${name}(`);
  if(i < 0) throw new Error(`${name} not found`);
  let depth = 0, j = src.indexOf('{', i);
  for(let k = j; k < src.length; k++){
    if(src[k] === '{') depth++;
    else if(src[k] === '}'){ depth--; if(!depth){ return src.slice(i, k + 1); } }
  }
}

let heightFn = null;
const B = { director: { getHeightAt: (x, z) => heightFn(x, z) },
            layers: { _stack: { layers: [] } } };   //no painted dry zones in these fixtures
function _ancestorsVisible(){ return true; }
class Mesh { constructor(geo, mat){ this.geo = geo; this.mat = mat; } }
const THREE = {
  BufferGeometry: class { setAttribute(n, a){ this[n] = a; } setIndex(ix){ this.index = ix; } },
  BufferAttribute: class { constructor(arr, sz){ this.array = arr; this.itemSize = sz; } },
  Mesh
};
const _LAKE_PREV_N = 96, _LAKE_PREV_W = 480;
const body = extract('_dryZoneOps') + '\n' + extract('_lakePaintOps') + '\n' +
             extract('_rasterPaintOps') + '\n' + extract('_rasterDryMask') + '\n' +
             extract('_rasterLakeRegion') + '\n' + extract('_lakePrevFlood') + '\n' +
             extract('_meshWetCells') + '\n' + extract('_lakeFillMesh') + '\nreturn _lakeFillMesh;';
//_rasterPaintOps delegates to the shared PaintRaster module (no brush fields here, so it
//never reaches BrushEngine).
const ALand = {};
new Function('ALand', fs.readFileSync(path.resolve(__dirname, '../../src/js/runtime/tools/PaintRaster.js'), 'utf8'))(ALand);
const lakeFillMesh = new Function('B', 'THREE', '_LAKE_PREV_N', '_LAKE_PREV_W', '_ancestorsVisible', 'ALand',
                                  body)(B, THREE, _LAKE_PREV_N, _LAKE_PREV_W, _ancestorsVisible, ALand);

let fails = 0;
const assert = (ok, msg) => { console.log((ok ? '  ok — ' : '  FAIL — ') + msg); if(!ok){ fails = 1; process.exitCode = 1; } };
const wetStats = (fill) => {
  if(!fill || !fill.mesh) return { count: 0, minX: 0, maxX: 0, minZ: 0, maxZ: 0 };
  const p = fill.mesh.geo.position.array;
  let minX = 1e9, maxX = -1e9, minZ = 1e9, maxZ = -1e9;
  for(let i = 0; i < p.length; i += 3){
    minX = Math.min(minX, p[i]); maxX = Math.max(maxX, p[i]);
    minZ = Math.min(minZ, p[i + 2]); maxZ = Math.max(maxZ, p[i + 2]);
  }
  return { count: p.length / 3, minX, maxX, minZ, maxZ };
};

//--- 1: open crater — sloped walls, crest 30 m at r=75 with a 20 m notch toward +X;
//floor 10 m; plains 8 m outside. Sloped (not stepped) so descend-to-pit has gradients,
//like real sculpted terrain. Request 35 m (over everything): the surface stands at 35
//inside the crest lines, pours at the notch (lowest lip), and never escapes downhill.
heightFn = (x, z) => {
  const r = Math.hypot(x, z);
  let hgt;
  if(r < 60) hgt = 10;                                     //floor
  else if(r < 75) hgt = 10 + (r - 60) / 15 * 20;           //inner wall 10 → 30
  else if(r < 90) hgt = 30 - (r - 75) / 15 * 22;           //outer wall 30 → 8
  else hgt = 8;                                            //outside plains (lower!)
  if(r >= 55 && r <= 95 && Math.abs(Math.atan2(z, x)) < 0.15) hgt = Math.min(hgt, 20);  //notch
  return hgt;
};
{
  const fill = lakeFillMesh(0, 0, 35, {});
  assert(!!fill, 'crater: preview exists');
  const st = wetStats(fill);
  assert(fill.clipped === true, `crater: over-ask marks pouring (level ${fill.level.toFixed(1)} m, asked 35)`);
  assert(Math.abs(fill.level - 35) < 1e-6, `crater: pressure surface STANDS at the slider (${fill.level.toFixed(1)} m)`);
  assert(st.maxX < 95 && st.minX > -95 && Math.abs(st.minZ) < 95, `crater: fill stays in the basin (x ${st.minX.toFixed(0)}..${st.maxX.toFixed(0)})`);
  assert(!!fill.spill, 'crater: pour point marked');
  if(fill.spill){
    const sr = Math.hypot(fill.spill.x, fill.spill.z);
    const onGap = sr > 55 && sr < 95 && Math.abs(Math.atan2(fill.spill.z, fill.spill.x)) < 0.3;
    assert(onGap, `crater: pour point sits in the notch (r=${sr.toFixed(0)}, ang=${Math.atan2(fill.spill.z, fill.spill.x).toFixed(2)})`);
  }
}

//--- 2: same crater, request 15 m (under the gap): contained fill at the slider, no marker.
{
  const fill = lakeFillMesh(0, 0, 15, {});
  assert(!!fill && !!fill.mesh, 'contained: preview exists');
  assert(fill.clipped === false && !fill.spill, 'contained: no clamp, no pour point');
  assert(Math.abs(fill.level - 15) < 1e-6, `contained: fills at the requested level (${fill.level})`);
  const st = wetStats(fill);
  assert(st.maxX < 72 && st.minX > -72, `contained: stays on the floor (x ${st.minX.toFixed(0)}..${st.maxX.toFixed(0)})`);
}

//--- 2b: click ON the crater wall (ground ~26 m, above the 15 m request): the seed
//slides downhill to the floor and the crater still fills — round 4's "lake not
//visible" rim-click. Pre-descent this returned null.
{
  const fill = lakeFillMesh(0, 72, 15, {});
  assert(!!fill && !!fill.mesh, 'wall click: preview exists (seed slid to the pit)');
  assert(fill.clipped === false && Math.abs(fill.level - 15) < 1e-6, `wall click: same contained fill (${fill ? fill.level : '—'} m)`);
  const st = wetStats(fill);
  assert(st.maxX < 72 && st.minX > -72 && st.minZ > -72, `wall click: fills the crater floor (x ${st.minX.toFixed(0)}..${st.maxX.toFixed(0)})`);
}

//--- 3: big lake — gentle basin far larger than the window: the window frame is the
//only "spill" the mini-flood can see → keeps-going fallback fills to the slider.
heightFn = (x, z) => 5 + 0.001 * Math.hypot(x, z);         //broad dish, rim way outside 480 m
{
  const fill = lakeFillMesh(0, 0, 15, {});
  assert(!!fill && !!fill.mesh, 'big lake: preview exists');
  assert(fill.clipped === false && !fill.spill, 'big lake: frame spill → keeps-going fallback (no clamp)');
  assert(Math.abs(fill.level - 15) < 1e-6, `big lake: fills at the slider (${fill.level})`);
  const st = wetStats(fill);
  assert(st.maxX > 200 && st.minX < -200, `big lake: sheet reaches the window edge (x ${st.minX.toFixed(0)}..${st.maxX.toFixed(0)})`);
}

//--- 4: level under the clicked ground → null (unchanged contract).
{
  heightFn = () => 50;
  assert(lakeFillMesh(0, 0, 15, {}) === null, 'underground level: returns null');
}

//--- 5: PAINTED lake preview — the paint is the authority (round 12) ----------------
//A hand-painted blob on a bare open slope (nothing natural contains water here):
//the fill stands at the slider strictly inside the paint, and the below-level paint
//edge marks a pour.
{
  heightFn = (x) => 5 + 0.02 * (x + 240);          //gentle slope, no basin at all
  const paintLayer = { kind: 'water', visible: true, opLog: { ops: [
    { kind: 'paint', toolId: 'lakePaint',
      payload: { radius: 60, dabs: [{ worldX: -40, worldZ: 0 }, { worldX: 40, worldZ: 0 }] } }
  ] } };
  const fill = lakeFillMesh(0, 0, 25, {}, paintLayer);
  assert(!!fill && !!fill.mesh, 'painted: preview exists on a bare slope');
  assert(Math.abs(fill.level - 25) < 1e-6, 'painted: stands at the slider');
  const st = wetStats(fill);
  assert(st.maxX < 110 && st.minX > -110 && Math.abs(st.minZ) < 110,
         `painted: never escapes the paint (x ${st.minX.toFixed(0)}..${st.maxX.toFixed(0)})`);
  assert(fill.clipped && !!fill.spill, 'painted: below-level paint edge marks a pour');
}

console.log(fails ? 'check-lake-preview: FAIL' : 'check-lake-preview: PASS');
