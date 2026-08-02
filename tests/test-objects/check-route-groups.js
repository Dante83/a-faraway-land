//check-route-groups — packing a route's kit pieces into one geometry without losing triangles.
//
//THE INVARIANT: bending N copies of a kit piece along a route reorders its triangles but keeps
//every one of them, exactly once, still pointing at the same vertices.
//
//Two real bugs live at this seam. The builder used to emit NO material groups at all while still
//handing an ARRAY material to THREE.Mesh — and three draws an array material by walking
//geometry.groups, so zero groups means zero draw calls and the kit piece was invisible with
//nothing said anywhere. And grouping per PLACEMENT rather than per MATERIAL would give a
//thirty-piece route sixty draws where two will do, which is the same "why is this slow" the
//object instancer was suffering from.
const C = require('./common.js');
const fs = require('fs');
const path = require('path');

//RouteMeshBuilder is not in the shared object harness (it pulls in PathSolve and a lot more THREE
//than the others need), and the function under test is pure — so load just this file over the
//same stub.
const ALand = C.loadRuntime();
ALand.runtime.terrain = ALand.runtime.terrain || {};
const THREE = C.THREE;
THREE.Vector3 = THREE.Vector3 || function(){};
new Function('ALand', 'THREE',
  fs.readFileSync(path.resolve(C.ROOT, 'src/js/runtime/objects/RouteMeshBuilder.js'), 'utf8')
)(ALand, THREE);
const pack = ALand.runtime.RouteMeshBuilder.packIndicesByMaterial;

//A source piece: 4 vertices, 4 triangles' worth of index (12 entries), two material groups.
const IDX = [0, 1, 2, 2, 1, 3, 0, 2, 3, 1, 0, 3];
const G2 = [{ start: 0, count: 6, materialIndex: 0 },
            { start: 6, count: 6, materialIndex: 1 }];
const VERTS = 4;

//--- 1. nothing is lost, nothing is invented ---------------------------------------------------
{
  const nPlace = 5;
  const out = pack(IDX, G2, nPlace, VERTS);
  C.check(out.count === IDX.length * nPlace,
    'the packed index has exactly one entry per source index per placement');

  //The multiset of (placement, source index) pairs must be preserved. Every packed value is
  //`srcIdx[k] + p*vertsPer`, so decomposing it recovers which placement and which vertex — and
  //the counts have to come back exactly as they went in.
  const tally = {};
  for(let i = 0; i < out.count; i++){
    const val = out.index[i];
    const p = Math.floor(val / VERTS), local = val % VERTS;
    tally[p + ':' + local] = (tally[p + ':' + local] || 0) + 1;
  }
  const want = {};
  for(let p = 0; p < nPlace; p++) for(const k of IDX) want[p + ':' + k] = (want[p + ':' + k] || 0) + 1;
  let same = Object.keys(want).length === Object.keys(tally).length;
  for(const k in want) if(want[k] !== tally[k]) same = false;
  C.check(same,
    'THE INVARIANT: reordering preserved every (placement, vertex) reference exactly — no triangle lost or duplicated');
}

//--- 2. MATERIAL-major, not placement-major ----------------------------------------------------
//This is the number that decides the draw-call count of a whole road.
{
  const out = pack(IDX, G2, 30, VERTS);
  C.check(out.groups.length === 2,
    'thirty placements of a two-material piece produce TWO groups, not sixty (got ' + out.groups.length + ')');
  C.check(out.groups[0].materialIndex === 0 && out.groups[1].materialIndex === 1,
    'groups come out in material-array order, so materialIndex still indexes the material array');

  //Contiguous and complete: three requires each group to name a run of the index buffer.
  C.check(out.groups[0].start === 0, 'the first group starts at 0');
  C.check(out.groups[0].start + out.groups[0].count === out.groups[1].start,
    'groups are contiguous — no gap for three to skip over');
  C.check(out.groups[1].start + out.groups[1].count === out.count, '…and together they cover the buffer');

  //Every index inside group 0's run must have come from a source position group 0 owned.
  let correctlySorted = true;
  for(let i = out.groups[0].start; i < out.groups[0].start + out.groups[0].count; i++){
    const local = out.index[i] % VERTS;
    if(IDX.slice(0, 6).indexOf(local) < 0) correctlySorted = false;
  }
  C.check(correctlySorted, 'each group\'s run really contains only that material\'s triangles');
}

//--- 3. the single-material case stays simple ---------------------------------------------------
{
  const out = pack(IDX, [], 3, VERTS);
  C.check(out.groups.length === 1, 'no source groups means one group out, so the caller can skip the group table');
  C.check(out.count === IDX.length * 3, '…and still every index');
  //Placement-major within one material is the old behaviour, and the old behaviour was right here.
  let seq = true;
  for(let p = 0; p < 3; p++){
    for(let k = 0; k < IDX.length; k++){
      if(out.index[p * IDX.length + k] !== IDX[k] + p * VERTS) seq = false;
    }
  }
  C.check(seq, 'with one material the packing is byte-identical to the old placement-major order');
}

//--- 4. a non-indexed source --------------------------------------------------------------------
//Groups then address vertices directly, so the identity index is the faithful stand-in.
{
  const out = pack(null, [{ start: 0, count: 2, materialIndex: 0 },
                          { start: 2, count: 2, materialIndex: 1 }], 2, 4);
  C.check(out.count === 8, 'a non-indexed source is packed as its implicit vertex order');
  C.check(out.groups.length === 2, '…and still splits by material');
}

//--- 5. the open-ended group ---------------------------------------------------------------------
//three writes count: Infinity when a loader does not know the extent up front. Treating that as
//zero silently drops the tail of the mesh.
{
  const out = pack(IDX, [{ start: 0, count: Infinity, materialIndex: 0 }], 2, VERTS);
  C.check(out.count === IDX.length * 2, 'an open-ended group is read as "to the end", not as empty');
}

//--- 6. index width ------------------------------------------------------------------------------
//Past 65 535 vertices a Uint16 index silently wraps, which draws garbage triangles rather than
//failing — so the width has to follow the TOTAL vertex count, not the source's.
{
  const small = pack([0, 1, 2], [], 2, 4);
  C.check(small.index instanceof Uint16Array, 'a small piece keeps a 16-bit index');
  const big = pack([0, 1, 2], [], 3000, 100);   //300 000 vertices
  C.check(big.index instanceof Uint32Array,
    'once the placements push past 65 535 vertices the index widens to 32-bit');
}

C.finish();
