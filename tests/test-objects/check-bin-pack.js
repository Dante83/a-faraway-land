//check-bin-pack — packing placed instances into their LOD levels' instance buffers.
//
//THE INVARIANT PICKING DEPENDS ON: for a given input the bin is a DETERMINISTIC linear pass, and
//`lv.slotInst[slot]` always names the instance whose matrix was written at that slot, densely
//from 0.
//
//That is not an aesthetic preference. ObjectInstancer.pickInstance takes the `instanceId` three
//hands back from a raycast and looks it up in `lv.slotInst` — so if the packing ever reordered
//slots non-deterministically, or double-booked one WITHIN A LEVEL, clicking a tree would select a
//different tree, intermittently, in a way nobody could reproduce. The bin was rewritten to be a
//pure repack (the terrain sampling moved out to a cache) precisely so it could run on every
//camera rotation, which makes "it still packs the same way twice" worth pinning.
//
//⚠ THIS FILE USED TO SAY "exactly one slot of exactly one LEVEL", and that clause is now wrong —
//it was a description of the old design, not of what picking needs. The LOD crossfade places a
//mid-swap instance in BOTH levels either side of the threshold, on complementary halves of a
//dither, because a single slot cannot express two meshes dissolving into each other. Picking is
//untouched by that: both slots resolve to the SAME instance, so a raycast that hits either one
//answers correctly. What still must never happen is the same instance twice in ONE level — that
//would double-draw it and break the density the count depends on — and that is checked below.
//
//This drives the REAL _rebin — not a model of it — over a hand-built entry.
const C = require('./common.js');
const ALand = C.loadRuntime();
const OI = ALand.runtime.ObjectInstancer;

//A stand-in for one InstancedMesh: records what was written where.
function fakeMesh(cap){
  return {
    count: 0, visible: true,
    writes: [],
    instanceMatrix: { array: new Float32Array(cap * 16), needsUpdate: false,
                      updateRange: { offset: 0, count: 0 } },
    setMatrixAt: function(slot, m){ this.writes.push({ slot: slot, id: m.elements[0] }); }
  };
}

//`screens` are the LOD thresholds, most-detailed-first. One prototype per level keeps the
//slot arithmetic readable; the prototype's `cl` is only ever multiplied through.
function makeEntry(instances, screens, cap){
  const levels = screens.map(function(screen){
    return { protos: [{ cl: {} }], screen: screen, meshes: [fakeMesh(cap)],
             attrH: null, attrP: null, count: 0, slotInst: [],
             //The real InstancedBufferAttribute is a THREE object; the bin only ever touches
             //`.array`, so this is the whole of what it needs.
             attrF: { array: new Float32Array(cap), count: cap, needsUpdate: false,
                      updateRange: { offset: 0, count: 0 } } };
  });
  const n = instances.length;
  const entry = {
    levels: levels, insts: instances, minY: 0, spanXZ: 1, spanY: 2,
    baseScale: 1, conform: { on: false, blendM: 0.3, sinkM: 0 },
    xf: new Float32Array(cap * 16), sph: new Float32Array(cap * 4),
    hgt: new Float32Array(cap), cq: new Float32Array(cap * 8),
    _xfSrc: instances.slice(), xfCap: cap, _maxScale: 1
  };
  for(let i = 0; i < n; i++){
    //elements[0] carries the instance's ordinal, so a write can be traced back to who made it.
    entry.xf[i * 16] = i;
    entry.sph[i * 4] = instances[i].x;
    entry.sph[i * 4 + 1] = 0;
    entry.sph[i * 4 + 2] = instances[i].z;
    entry.sph[i * 4 + 3] = 1;
    entry.hgt[i] = 2;
  }
  return entry;
}

//A bare `this` for the prototype methods under test — no GL, no director.
function binner(){
  const b = Object.create(OI.prototype);
  b._hidden = null;
  b._planes = null;       //no frustum → nothing is culled, so these tests isolate the PACKING
  b._maxDrawM = 0;
  b.director = null;
  return b;
}

function insts(n){
  const out = [];
  for(let i = 0; i < n; i++) out.push({ id: 'i' + i, x: i * 4, z: 0, scale: 1 });
  return out;
}

//--- 1. every instance lands, and a crossfading one lands as a well-formed pair ----------------
{
  const list = insts(40);
  const entry = makeEntry(list, [100, 45, 18], 64);
  const b = binner();
  b._rebin(entry, { x: 0, y: 0, z: 0 }, 1);

  //Where each instance ended up: id -> [{level, slot, cut}, …]
  const placed = {};
  let twiceInOneLevel = false;
  for(let L = 0; L < entry.levels.length; L++){
    const lv = entry.levels[L];
    const here = {};
    for(let s = 0; s < lv.count; s++){
      const inst = lv.slotInst[s];
      if(here[inst.id]) twiceInOneLevel = true;
      here[inst.id] = true;
      (placed[inst.id] = placed[inst.id] || []).push({ level: L, slot: s, cut: lv.attrF.array[s] });
    }
  }
  C.check(Object.keys(placed).length === list.length,
    'every instance is packed somewhere (' + Object.keys(placed).length + ' of ' + list.length + ')');
  C.check(!twiceInOneLevel,
    'THE INVARIANT: no instance occupies two slots of the SAME level');

  //Anything placed twice is mid-crossfade, and the pair has to be well formed or the dissolve
  //holes. A fixture where NOTHING crossfades would pass this vacuously, so assert it happened.
  let crossfading = 0, pairsOk = true;
  for(const id in placed){
    const at = placed[id];
    if(at.length === 1){
      if(at[0].cut !== 0) pairsOk = false;         //a lone placement is never dithered
      continue;
    }
    crossfading++;
    if(at.length !== 2) { pairsOk = false; continue; }
    if(Math.abs(at[0].level - at[1].level) !== 1) pairsOk = false;   //adjacent levels only
    if(!(at[0].cut > 0 && at[1].cut < 0)) pairsOk = false;           //one of each sign
    if(Math.abs(at[0].cut + at[1].cut) > 1e-6) pairsOk = false;      //equal and opposite
  }
  C.check(crossfading > 0,
    'the fixture actually spans a LOD threshold (' + crossfading + ' crossfading) — ' +
    'a vacuous pass would be a wrong control');
  C.check(pairsOk,
    'a doubled instance is in two ADJACENT levels with equal-and-opposite cuts, and a single ' +
    'placement is never dithered');

  //slotInst must line up with the slots actually written, or pickInstance resolves to the wrong
  //record — the failure this whole file exists to prevent.
  let mapOk = true;
  for(const lv of entry.levels){
    for(const w of lv.meshes[0].writes){
      if(w.slot >= lv.count) mapOk = false;
      if(lv.slotInst[w.slot] !== list[w.id]) mapOk = false;
    }
  }
  C.check(mapOk, 'slotInst[slot] resolves to the instance whose matrix was written at that slot');

  //Slots are handed out densely from 0 — three draws [0, count), so a hole is a stale matrix.
  let dense = true;
  for(const lv of entry.levels){
    const got = lv.meshes[0].writes.map(w => w.slot).sort((a, b2) => a - b2);
    for(let s = 0; s < lv.count; s++) if(got[s] !== s) dense = false;
  }
  C.check(dense, 'slots are dense from 0, so InstancedMesh.count draws exactly the written range');
}

//--- 2. determinism ------------------------------------------------------------------------------
//The bin runs on camera motion now, so the same camera must give the same answer every time.
{
  const list = insts(40);
  const cam = { x: 12, y: 3, z: -5 };
  const runA = makeEntry(list, [100, 45, 18], 64);
  const runB = makeEntry(list, [100, 45, 18], 64);
  binner()._rebin(runA, cam, 1);
  binner()._rebin(runB, cam, 1);
  let identical = true;
  for(let L = 0; L < runA.levels.length; L++){
    if(runA.levels[L].count !== runB.levels[L].count) identical = false;
    for(let s = 0; s < runA.levels[L].count; s++){
      if(runA.levels[L].slotInst[s] !== runB.levels[L].slotInst[s]) identical = false;
    }
  }
  C.check(identical, 'the same input packs to byte-identical slots twice — picking cannot drift');
}

//--- 3. hidden instances take no slot -------------------------------------------------------------
//The erase brush hides ids live. A hidden instance must vanish from the buffers entirely rather
//than be parked at zero scale, or it stays clickable while invisible.
{
  const list = insts(20);
  const entry = makeEntry(list, [100], 32);
  const b = binner();
  b._hidden = { i3: 1, i7: 1, i11: 1 };
  b._rebin(entry, { x: 0, y: 0, z: 0 }, 1);
  C.check(entry.levels[0].count === 17, 'three hidden instances take three fewer slots');
  let anyHidden = false;
  for(const inst of entry.levels[0].slotInst) if(b._hidden[inst.id]) anyHidden = true;
  C.check(!anyHidden, 'and none of them appears in the slot map');
}

//--- 4. an empty level is switched off, not left drawing nothing -------------------------------------
//three still binds the program and uploads uniforms for a zero-instance draw, and with several
//levels per asset most are empty most of the time.
//A threshold of 1% of viewport height is reached at ~200 m for these 2 m objects, and the fixture
//spans 24 m — so every instance is comfortably in the near field and level 1 gets nobody.
{
  const list = insts(6);
  const entry = makeEntry(list, [100, 1], 16);
  binner()._rebin(entry, { x: 0, y: 0, z: 0 }, 1);
  C.check(entry.levels[0].count === 6 && entry.levels[1].count === 0,
    'with everything in the near field, the reduced level draws nothing');
  C.check(entry.levels[1].meshes[0].visible === false,
    '…and is made invisible rather than left as a zero-instance draw call');
  C.check(entry.levels[0].meshes[0].visible === true, 'the level that IS drawing stays visible');
}

//--- 5. a level with no meshes falls back to level 0 --------------------------------------------------
//A LOD file that failed to reload leaves a level with thresholds but no geometry. Instances
//binned to it must draw at full detail, not disappear.
{
  const list = insts(10);
  const entry = makeEntry(list, [100, 90], 16);
  entry.levels[1].meshes = [];          //the file never arrived
  binner()._rebin(entry, { x: 1000, y: 0, z: 0 }, 1);   //far away: everything wants level 1
  C.check(entry.levels[0].count === 10,
    'instances binned to a level with no geometry fall back to level 0 instead of vanishing');
}

//--- 6. a fill still in progress packs only what has landed ---------------------------------------
//Dropping 20 000 instances onto the terrain is six to ten getHeightAt each, so it is time-sliced
//across frames — `_xfSrc` is short until it finishes. An instance the fill has not reached has an
//all-zero matrix and a zero-radius sphere, so packing it would draw a degenerate mesh at the world
//origin AND hand it a slot pickInstance can return. It must simply not be there yet.
{
  const list = insts(20);
  const entry = makeEntry(list, [100], 32);
  entry._xfSrc.length = 12;                    //the budget stopped here
  const b = binner();
  //Stub the refresh: this is a test of the PACKING clamp, and the real refresh would sample a
  //terrain there is no director for. Leaving the cache short is exactly the state under test.
  b._refreshTransforms = function(){};
  b._rebin(entry, { x: 0, y: 0, z: 0 }, 1);
  C.check(entry.levels[0].count === 12, 'only the instances already dropped onto the ground pack');
  C.check(entry.levels[0].slotInst.length === 12, '…and the slot map is exactly as long');
  let onlyReady = true;
  for(const inst of entry.levels[0].slotInst) if(list.indexOf(inst) >= 12) onlyReady = false;
  C.check(onlyReady, 'and none of them is an instance from beyond the fill');
}

//--- 7. the draw-distance band dithers instances out before culling them --------------------------
//THE REGRESSION THIS EXISTS FOR: the fade span was once computed one line ABOVE the `planes`
//it reads. `var` hoists, so it read undefined, took the else branch, and set the span to zero —
//the whole distance fade was dead and every other test still passed, because nothing here had
//ever looked at a cut value that came from a DISTANCE rather than a LOD swap.
{
  const list = insts(40);                       //x = 0, 4, 8 … 156
  const entry = makeEntry(list, [100], 64);     //one level: isolates the distance fade
  const b = binner();
  b._byAsset = {};
  //Six planes that accept everything, so this is purely about the band and not about culling.
  b._planes = new Float32Array(24);
  for(let i = 0; i < 6; i++) b._planes[i * 4 + 3] = 1e9;
  b.setDrawDistance(80, 100);
  b._rebin(entry, { x: 0, y: 0, z: 0 }, 1);

  const lv = entry.levels[0];
  const cutAt = {};
  for(let s = 0; s < lv.count; s++) cutAt[lv.slotInst[s].x] = lv.attrF.array[s];

  C.check(cutAt[0] === 0 && cutAt[40] === 0 && cutAt[80] === 0,
          'inside the fade start, nothing is cut — objects draw whole');
  C.check(cutAt[84] > 0 && cutAt[96] > 0, 'inside the band, instances are dithered');
  C.check(cutAt[84] < cutAt[96], '…and further away means MORE of them thrown away');
  //Exactly AT the distance the cull keeps it (its test is `>`), and the ramp has reached 1 — a
  //cut of 1 discards every fragment, since the dither is in [0,1). So the boundary instance
  //costs a slot and paints nothing, and the first one PAST it is gone entirely. Both are right;
  //the thing that would be wrong is a visible instance on either side.
  C.check(cutAt[100] === 1, 'at exactly the draw distance the ramp has cut everything away');
  C.check(cutAt[104] === undefined && cutAt[120] === undefined,
          'past it they are culled outright rather than drawn as fully-cut slots');
  C.check(C.near(cutAt[96], 0.8, 1e-6),
          'the ramp is linear across the band (96 m of an 80→100 band is 80% gone)');

  //And with no band set — the default — the same scene draws every instance whole. A fade that
  //cannot be turned off is a fade nobody can ship a world without.
  const plainEntry = makeEntry(list, [100], 64);
  const b2 = binner();
  b2._byAsset = {};
  b2._planes = b._planes;
  b2.setDrawDistance(null, null);
  b2._rebin(plainEntry, { x: 0, y: 0, z: 0 }, 1);
  let anyCut = false;
  for(let s = 0; s < plainEntry.levels[0].count; s++) if(plainEntry.levels[0].attrF.array[s] !== 0) anyCut = true;
  C.check(!anyCut, 'with no draw distance set, nothing is dithered at all');
  C.check(plainEntry.levels[0].count === list.length,
          '…and nothing is culled either — the derived default is the far cascade, well past this fixture');
}

//--- 8. no instances ----------------------------------------------------------------------------------
{
  const entry = makeEntry([], [100], 16);
  binner()._rebin(entry, { x: 0, y: 0, z: 0 }, 1);
  C.check(entry.levels[0].count === 0, 'an empty layer packs to nothing without throwing');
}

C.finish();
