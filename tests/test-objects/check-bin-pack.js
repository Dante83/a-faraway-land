//check-bin-pack — packing placed instances into their LOD levels' instance buffers.
//
//THE INVARIANT PICKING DEPENDS ON: for a given input the bin is a DETERMINISTIC linear pass, and
//every drawn instance occupies exactly one slot of exactly one level.
//
//That is not an aesthetic preference. ObjectInstancer.pickInstance takes the `instanceId` three
//hands back from a raycast and looks it up in `lv.slotInst` — so if the packing ever reordered
//slots non-deterministically, or double-booked one, clicking a tree would select a different
//tree, intermittently, in a way nobody could reproduce. The bin was rewritten to be a pure
//repack (the terrain sampling moved out to a cache) precisely so it could run on every camera
//rotation, which makes "it still packs the same way twice" worth pinning.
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
             attrH: null, attrP: null, count: 0, slotInst: [] };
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

//--- 1. every instance lands exactly once ------------------------------------------------------
{
  const list = insts(40);
  const entry = makeEntry(list, [100, 45, 18], 64);
  const b = binner();
  b._rebin(entry, { x: 0, y: 0, z: 0 }, 1);

  let total = 0;
  const seen = {};
  let doubleBooked = false;
  for(const lv of entry.levels){
    total += lv.count;
    const slots = {};
    for(let s = 0; s < lv.count; s++){
      const inst = lv.slotInst[s];
      if(seen[inst.id]) doubleBooked = true;
      seen[inst.id] = true;
      if(slots[s]) doubleBooked = true;
      slots[s] = true;
    }
  }
  C.check(total === list.length, 'every instance is packed somewhere (' + total + ' of ' + list.length + ')');
  C.check(Object.keys(seen).length === list.length && !doubleBooked,
    'THE INVARIANT: each instance occupies exactly one slot of exactly one level');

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

//--- 6. no instances ----------------------------------------------------------------------------------
{
  const entry = makeEntry([], [100], 16);
  binner()._rebin(entry, { x: 0, y: 0, z: 0 }, 1);
  C.check(entry.levels[0].count === 0, 'an empty layer packs to nothing without throwing');
}

C.finish();
