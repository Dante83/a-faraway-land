//check-morph-seams.js — the CDLOD two-stage morph must render WATERTIGHT
//interfaces. The quadtree splits all four children of a node together, so a
//far child can be over-refined for its own distance by up to two lods; morph
//stage 2 (terrain.vert) keeps collapsing it through the PARENT's band so it
//renders exactly what a true parent-lod patch renders at the same distance.
//This check mirrors the shader's vertex math in JS and asserts:
//  (a) the band geometry inequalities that make closure possible at all —
//      these are functions of lodBands/node sizes/the 0.92+0.2 morph-zone
//      constants, and retuning ANY of them can silently reopen the seams;
//  (b) an over-refined lod-L child and a true lod-(L+1) neighbour produce
//      IDENTICAL vertex positions + height-blend factors along their shared
//      edge at every camera distance (including partial stage-2 morphs);
//  (c) odd verts stay exactly glued to the even vert they collapsed onto
//      through stage 2 (stage-2 distance is evaluated at the parent-collapsed
//      position — evaluated at raw grid positions the pair tears apart);
//  (d) at any distance where a lod-(L+2) neighbour can exist, the child is
//      fully double-collapsed and the neighbour unmorphed — same lattice.
//Constants mirrored from TerrainDirector.tick + terrain.vert; keep in sync.
const C = require('./common');

const BANDS = [20, 40, 80, 160, 320, 640, 1280, 2560];
const MIN_LOD = -4, TILE = 256, RES = 128;
const MORPH_END_F = 0.92, MORPH_ZONE_F = 0.2;

function bandRange(bandIdx){
  const bMax = BANDS[bandIdx], bMin = bandIdx > 0 ? BANDS[bandIdx - 1] : 0;
  const end = bMax * MORPH_END_F;
  return { start: end - (bMax - bMin) * MORPH_ZONE_F, end };
}
const lerp = (a, b, t) => a + (b - a) * t;
const clamp01 = (x) => Math.max(0, Math.min(1, x));
const snap = (v, res) => Math.floor(v * res + 0.5) / res;

//--- (a) band geometry inequalities ---------------------------------------------------
//Over-refined reach: a lod-L child of a split parent can extend to
//splitDist + parentDiagonal; a true lod-(L+2) patch there must still be
//UNMORPHED (its morphStart lies beyond) or the seam reopens. Also stage 2
//must start only after stage 1 completes (the shader mixes sequentially).
for(let i = 0; i + 2 < BANDS.length; i++){
  const lod = MIN_LOD + i;
  const parentDiag = TILE * Math.pow(2, lod + 1) * Math.SQRT2;
  const reach = BANDS[i] + parentDiag;
  const mS2up = bandRange(i + 2).start;
  C.check(reach <= mS2up + 1e-9,
    `band closure: lod${lod} over-refined reach inside lod${lod + 2} morphStart`,
    `reach ${reach.toFixed(1)}m vs morphStart ${mS2up.toFixed(1)}m`);
}
for(let i = 0; i + 1 < BANDS.length; i++){
  C.check(bandRange(i + 1).start >= bandRange(i).end - 1e-9,
    `band ordering: stage 2 (band ${i + 1}) starts after stage 1 (band ${i}) completes`);
}

//--- shader vertex-math mirror ---------------------------------------------------------
//One patch = node origin/size + its two bands; returns the rendered world
//position and (t1, t2) height-blend factors of grid vertex k along a shared
//edge at world x = ex (camera at origin, dy = 0). Mirrors terrain.vert:
//stage-1 distance at the RAW grid position, stage-2 at the PARENT-collapSED
//position, grand snap derived from parentXZ.
function edgeVert(node, k, ex){
  const local = k / RES;
  const pre = node.origin + local * node.size;
  const d1 = Math.hypot(ex, pre);
  const b1 = bandRange(node.bandIdx);
  const t1 = clamp01((d1 - b1.start) / (b1.end - b1.start));
  const parentL = snap(local, RES / 2);
  const parentW = node.origin + parentL * node.size;
  const d2 = Math.hypot(ex, parentW);
  const b2 = node.bandIdx + 1 < BANDS.length ? bandRange(node.bandIdx + 1) : null;
  const t2 = b2 ? clamp01((d2 - b2.start) / (b2.end - b2.start)) : 0;
  const grandL = snap(parentL, RES / 4);
  const z = lerp(lerp(local, parentL, t1), grandL, t2) * node.size + node.origin;
  return { z, t1, t2 };
}

//--- (b) over-refined lod-0 child vs true lod-1 neighbour ------------------------------
//Camera at (0,0). Child A: the far lod-0 child [256..512]² of the split lod-1
//node [0..512]²; true neighbour B: lod-1 node [512..1024]×[0..512]. Shared
//edge x = 512, z in [256..512] — distances 572..724, inside B's morph zone
//(524.8..588.8), so B is PARTIALLY morphed there. Every B vertex must have an
//A vertex at the identical position with the identical effective blend
//(A: t1 = 1 toward parent + t2 toward grand == B: t1 toward ITS parent).
{
  const A = { origin: 256, size: 256, bandIdx: 4 };   //lod 0, stage2 = band 5
  const B = { origin: 0,   size: 512, bandIdx: 5 };   //lod 1
  let maxPos = 0, maxBlend = 0, minT1 = 1;
  for(let j = 64; j <= 128; j++){                     //B verts with z in [256..512]
    const vb = edgeVert(B, j, 512);
    const va = edgeVert(A, 2 * j - 128, 512);         //A vert at the same raw position
    maxPos = Math.max(maxPos, Math.abs(va.z - vb.z));
    minT1 = Math.min(minT1, va.t1);
    maxBlend = Math.max(maxBlend, Math.abs(va.t2 - vb.t1));
  }
  C.check(minT1 > 1 - 1e-9, 'over-refined child stage 1 complete along the whole shared edge', `min t1 ${minT1}`);
  C.check(maxPos < 1e-9, 'INTERFACE lod0(over-refined)|lod1: vertex positions identical', `maxDiff ${maxPos}m`);
  C.check(maxBlend < 1e-9, 'INTERFACE lod0(over-refined)|lod1: height-blend factors identical', `maxDiff ${maxBlend}`);
}

//--- (c) merged pairs stay glued through stage 2 ---------------------------------------
{
  const A = { origin: 256, size: 256, bandIdx: 4 };
  let maxTear = 0;
  for(let k = 1; k < 128; k += 2){
    const odd = edgeVert(A, k, 512);
    const cap = edgeVert(A, 2 * Math.floor(k / 2 + 0.5), 512); //the even vert it collapsed onto
    if(odd.t1 > 1 - 1e-9) maxTear = Math.max(maxTear, Math.abs(odd.z - cap.z));
  }
  C.check(maxTear < 1e-9, 'stage 2 keeps collapsed odd verts glued to their even capture', `maxTear ${maxTear}m`);
}

//--- (d) lod-(L+2) neighbours only ever meet a fully double-collapsed child ------------
//A lod-2 patch exists only at nearest-distance >= 640; the child reaches at
//most 320 + 724.1m. Over that whole overlap the child must be at t2 = 1 and
//the lod-2 patch at t1 = 0 — then both render the same 8m world lattice.
{
  const t2CompleteAt = bandRange(5).end;              //child stage 2 complete
  const lod2MorphAt = bandRange(6).start;             //lod-2 patch starts morphing
  C.check(t2CompleteAt <= 640, 'child double-collapse completes before any lod2 patch exists',
    `${t2CompleteAt}m <= 640m`);
  C.check(lod2MorphAt >= 320 + 512 * Math.SQRT2 - 1e-9, 'lod2 patch unmorphed across the child overlap',
    `morphStart ${lod2MorphAt.toFixed(1)}m vs reach ${(320 + 512 * Math.SQRT2).toFixed(1)}m`);
  //Lattice: the child's grand snap (RES/4 over 256m => 8m, offset 256 = 8*32)
  //lands on the same world-8m grid a lod-2 patch's raw verts use.
  const A = { origin: 256, size: 256, bandIdx: 4 };
  let offLattice = 0;
  for(let k = 0; k <= 128; k++){
    const v = edgeVert(A, k, 1024);                   //deep enough that t2 = 1
    offLattice = Math.max(offLattice, Math.abs(v.z / 8 - Math.round(v.z / 8)));
  }
  C.check(offLattice < 1e-9, 'double-collapsed child sits exactly on the lod2 world lattice', `off ${offLattice}`);
}

C.finish();
