//check-material-explode — turning array materials into single-material meshes at import.
//
//THE INVARIANT: exploding a multi-material mesh MOVES geometry, it never loses or duplicates it.
//The union of the exploded index slices must equal the source index exactly — same values, same
//multiplicity, no gaps. That one property is what makes this safe to run unconditionally on every
//import, and it is the reason the pass exists: four separate bugs (GLTFExporter dropping
//zero-group multi-material meshes, three drawing nothing for them, the two shadow paths reading
//material[0] or reading off the array) all disappear once no mesh in the pipeline carries an
//array material. If this pass silently dropped a group it would trade four visible bugs for one
//invisible one.
const C = require('./common.js');
const ALand = C.loadRuntime();
const OL = ALand.runtime.ObjectLibrary;
const THREE = C.THREE;

//A geometry with `nIdx` indices and the given material groups. Index values are distinct and
//ascending so a slice can be checked BY VALUE — the partition test below is the whole point,
//and it is meaningless if every index is zero.
function geo(nIdx, groups){
  const g = { attributes: { position: { count: nIdx, itemSize: 3 } },
              index: { array: new Uint16Array(nIdx), count: nIdx, itemSize: 1 },
              groups: groups || [],
              morphAttributes: null, morphTargetsRelative: false,
              boundingBox: null, boundingSphere: null };
  for(let i = 0; i < nIdx; i++) g.index.array[i] = i;
  return g;
}

//One mesh under a root, built with the same constructors the runtime was loaded against.
function sceneWith(geometry, material){
  const root = new THREE.Group();
  const m = new THREE.Mesh(geometry, material);
  m.name = 'part';
  root.add(m);
  return { root: root, mesh: m };
}

//--- 1. THE PARTITION INVARIANT -----------------------------------------------------------------
//Three groups over 36 indices. Every index must appear exactly once across the exploded meshes.
{
  const g = geo(36, [{ start: 0, count: 12, materialIndex: 0 },
                     { start: 12, count: 12, materialIndex: 1 },
                     { start: 24, count: 12, materialIndex: 2 }]);
  const mats = [{ name: 'a' }, { name: 'b' }, { name: 'c' }];
  const s = sceneWith(g, mats);
  const out = OL.explodeMultiMaterial(s.root);

  C.check(out.exploded === 3, 'three groups become three single-material draws');
  C.check(out.collapsed === 0 && out.dropped === 0, '…and nothing was collapsed or dropped');

  const seen = [];
  const mats2 = [];
  s.root.traverse(function(o){
    if(!o.isMesh) return;
    C.check(!Array.isArray(o.material), 'no mesh is left with an array material: ' + (o.name || '?'));
    mats2.push(o.material);
    const arr = o.geometry.index.array;
    for(let i = 0; i < arr.length; i++) seen.push(arr[i]);
  });
  seen.sort((a, b) => a - b);
  let partition = seen.length === 36;
  for(let i = 0; i < 36 && partition; i++) if(seen[i] !== i) partition = false;
  C.check(partition,
    'THE INVARIANT: the exploded slices partition the source index exactly — no duplicates, no gaps');
  C.check(mats2.length === 3 && mats2[0] === mats[0] && mats2.indexOf(mats[1]) >= 0 && mats2.indexOf(mats[2]) >= 0,
    'each slice keeps the material its group named');
}

//--- 2. groups with no index (a non-indexed source) ----------------------------------------------
//Groups then address VERTICES directly, so the pass has to synthesize the range they name rather
//than slice an index that isn't there. Getting this wrong draws the wrong triangles, not none.
{
  const g = geo(0, [{ start: 0, count: 6, materialIndex: 0 },
                    { start: 6, count: 6, materialIndex: 1 }]);
  g.index = null;
  g.attributes.position.count = 12;
  const s = sceneWith(g, [{ name: 'a' }, { name: 'b' }]);
  OL.explodeMultiMaterial(s.root);

  const seen = [];
  s.root.traverse(function(o){ if(o.isMesh) for(const v of o.geometry.index.array) seen.push(v); });
  seen.sort((a, b) => a - b);
  let ok = seen.length === 12;
  for(let i = 0; i < 12 && ok; i++) if(seen[i] !== i) ok = false;
  C.check(ok, 'a non-indexed source gets the vertex range each group names, generated in order');
}

//--- 3. the lossy case, stated honestly -----------------------------------------------------------
//An array material with NO groups renders nothing in three today, so nothing here is a regression
//— but with several materials there is genuinely no information saying which faces use which, and
//the pass must say so rather than pretend.
{
  const s = sceneWith(geo(12, []), [{ name: 'only' }]);
  const out = OL.explodeMultiMaterial(s.root);
  C.check(out.collapsed === 1 && out.dropped === 0,
    'an array of ONE material with no groups is just a scalar material wearing a hat');
  C.check(s.mesh.material.name === 'only', '…and collapses to it losslessly');
}
{
  const s = sceneWith(geo(12, []), [{ name: 'a' }, { name: 'b' }, { name: 'c' }]);
  const out = OL.explodeMultiMaterial(s.root);
  C.check(out.collapsed === 1 && out.dropped === 2,
    'several materials with no groups: the unreachable slots are counted, not silently discarded');
  C.check(s.mesh.material.name === 'a', '…and slot 0 is the only honest survivor');
}

//--- 4. materialIndex out of range ----------------------------------------------------------------
//Real files do this. Clamping keeps a face visible with the wrong shade; not clamping makes the
//material undefined and three throws mid-render.
{
  const g = geo(12, [{ start: 0, count: 6, materialIndex: 0 },
                     { start: 6, count: 6, materialIndex: 9 }]);
  const s = sceneWith(g, [{ name: 'a' }, { name: 'b' }]);
  OL.explodeMultiMaterial(s.root);
  let allHaveMaterial = true;
  s.root.traverse(function(o){ if(o.isMesh && !o.material) allHaveMaterial = false; });
  C.check(allHaveMaterial, 'an out-of-range materialIndex clamps into the array instead of drawing nothing');
}

//--- 5. identity and idempotence -------------------------------------------------------------------
{
  const single = { name: 'plain' };
  const g = geo(12, []);
  const s = sceneWith(g, single);
  const out = OL.explodeMultiMaterial(s.root);
  C.check(out.exploded === 0 && out.collapsed === 0 && out.dropped === 0,
    'a mesh that already has one material is untouched');
  C.check(s.mesh.material === single && s.mesh.geometry === g,
    '…bit for bit — same material object, same geometry object');
}
{
  const g = geo(24, [{ start: 0, count: 12, materialIndex: 0 },
                     { start: 12, count: 12, materialIndex: 1 }]);
  const s = sceneWith(g, [{ name: 'a' }, { name: 'b' }]);
  OL.explodeMultiMaterial(s.root);
  let n1 = 0; s.root.traverse(function(o){ if(o.isMesh) n1++; });
  const out2 = OL.explodeMultiMaterial(s.root);
  let n2 = 0; s.root.traverse(function(o){ if(o.isMesh) n2++; });
  C.check(out2.exploded === 0 && n1 === n2,
    'running twice changes nothing — the instancer re-derives protos and must not re-explode');
}

//--- 6. the tree shape the rest of the pipeline depends on -------------------------------------------
//_meshItems groups by TOP-LEVEL ANCESTOR and splitAsset clones member meshes with the recursive
//Object3D.clone(). Slices must therefore be SIBLINGS of the original, never its children: as
//children they would be cloned once with the parent's subtree and again on their own, duplicating
//geometry in every split. As siblings they still share the original's top-level ancestor, so
//node-split keeps the part together.
{
  const g = geo(24, [{ start: 0, count: 12, materialIndex: 0 },
                     { start: 12, count: 12, materialIndex: 1 }]);
  const s = sceneWith(g, [{ name: 'a' }, { name: 'b' }]);
  OL.explodeMultiMaterial(s.root);
  let meshChildrenOfMeshes = 0;
  s.root.traverse(function(o){
    if(!o.isMesh) return;
    for(const ch of o.children) if(ch.isMesh) meshChildrenOfMeshes++;
  });
  C.check(meshChildrenOfMeshes === 0,
    'slices are siblings, not children — nothing for splitAsset\'s recursive clone to duplicate');
  C.check(s.mesh.parent === s.root, 'the original node keeps its place in the tree');
  C.check(s.mesh.name === 'part', '…and its name, which materialSlots keys texture assignments by');
}

C.finish();
