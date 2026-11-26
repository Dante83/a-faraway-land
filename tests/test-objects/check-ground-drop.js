//check-ground-drop — an instance whose terrain has not streamed in yet.
//
//THE BUG THIS PINS. getHeightAt answers a point with no resident tile by returning its `miss`
//argument, and the default is 0 — "a FINITE, PLAUSIBLE height" in its own header. Every object
//drop took that default, so a tree over an unloaded tile was placed at sea level. On greenfield
//the road is at −27 m, so the tree hung twenty-seven metres in the air.
//
//And it STAYED there. _refreshTransforms skips an instance whose record is unchanged, and the
//record never changes — what changed is the ground. So the tile arriving a second later moved
//nothing. Walking into an area placed its objects wrong; spawning in it placed them right,
//because the terrain was already resident. That is exactly the shape of the report.
//
//The fix is two halves and both are checked here: ask for NaN so a miss is TELLABLE from a
//height, and retry the instances it marked when residency changes. Neither half works alone —
//without the retry the tree is merely invisible for ever instead of floating for ever.
//
//This drives the REAL _refreshTransforms and _rebin over a director whose resident window grows.
const C = require('./common.js');
const ALand = C.loadRuntime();
const OI = ALand.runtime.ObjectInstancer;

const GROUND = -27;      //greenfield's road, and the whole point: it is nowhere near zero

//A director whose terrain is resident only inside [minX, maxX]. `version` is what the instancer
//watches to know a retry could produce a different answer — the same signal the real
//HeightCache bumps when a tile lands or is evicted.
function director(minX, maxX){
  return {
    _ready: true,
    heightCache: { version: 1 },
    calls: 0,
    stream: function(minX2, maxX2){ this.minX = minX2; this.maxX = maxX2; this.heightCache.version++; },
    minX: minX, maxX: maxX,
    getHeightAt: function(x, z, miss){
      this.calls++;
      if(miss === undefined) miss = 0;
      if(x < this.minX || x > this.maxX) return miss;
      return GROUND;
    }
  };
}

function fakeMesh(cap){
  return {
    count: 0, visible: true,
    instanceMatrix: { array: new Float32Array(cap * 16), needsUpdate: false,
                      updateRange: { offset: 0, count: 0 } },
    setMatrixAt: function(){}
  };
}

function makeEntry(instances, cap, conformOn){
  const lv = { protos: [{ cl: {} }], screen: 0, meshes: [fakeMesh(cap)], attrH: null, attrP: null,
               count: 0, slotInst: [],
               attrF: { array: new Float32Array(cap), count: cap, needsUpdate: false,
                        updateRange: { offset: 0, count: 0 } } };
  return {
    assetId: 'tree', levels: [lv], insts: instances, minY: 0, spanXZ: 2, spanY: 8,
    baseScale: 1, conform: { on: !!conformOn, blendM: 0.3, sinkM: 0 },
    xfCap: 0, _xfSrc: []
  };
}

function binner(d){
  const b = Object.create(OI.prototype);
  b._hidden = null;
  b._planes = null;        //no frustum → nothing is culled, so this isolates the DROP
  b._maxDrawM = 0;
  b.director = d;
  return b;
}

//Read back the ground height the matrix was composed against (minY and sink are zero here).
function placedY(entry, i){ return entry.xf[i * 16 + 13]; }

//--- 1. an instance over unloaded terrain is not placed at sea level ---------------------------
{
  const list = [{ id: 'near', x: 0, z: 0, scale: 1 }, { id: 'far', x: 500, z: 0, scale: 1 }];
  const d = director(-100, 100);
  const entry = makeEntry(list, 8);
  const b = binner(d);
  b._refreshTransforms(entry, false);

  C.check(entry._ungroundedN === 1, 'exactly one instance is marked ungrounded (got ' +
    entry._ungroundedN + ')');
  C.check(!entry._ungrounded[0] && entry._ungrounded[1] === 1,
    'it is the one outside the resident window');
  C.check(C.near(placedY(entry, 0), GROUND, 1e-6),
    'the resident instance drops onto the real ground');

  b._rebin(entry, { x: 0, y: 0, z: 0 }, 1);
  C.check(entry.levels[0].count === 1,
    'THE FIX: the ungrounded instance takes no slot rather than one at sea level (count ' +
    entry.levels[0].count + ')');
  C.check(entry.levels[0].slotInst[0] === list[0],
    'the slot that was filled belongs to the grounded instance');
}

//--- 2. the retry: its tile arrives, and it drops onto the real ground -------------------------
//THE HALF THAT ACTUALLY FIXES THE SCREENSHOT. The record is byte-identical across the two passes,
//so the per-record comparison alone would skip it for ever — this is the case that was broken.
{
  const list = [{ id: 'far', x: 500, z: 0, scale: 1 }];
  const d = director(-100, 100);
  const entry = makeEntry(list, 8);
  const b = binner(d);

  b._rebin(entry, { x: 0, y: 0, z: 0 }, 1);
  C.check(entry.levels[0].count === 0, 'nothing drawn while its terrain is missing');

  //Standing still, no records touched: only the ground changed.
  d.stream(-100, 1000);
  C.check(b._groundChanged(entry) === true,
    'a residency change is visible to the instancer (this is what beats the rebin throttle)');
  b._rebin(entry, { x: 0, y: 0, z: 0 }, 1);

  C.check(entry._ungroundedN === 0, 'the instance is no longer ungrounded');
  C.check(C.near(placedY(entry, 0), GROUND, 1e-6),
    'it re-dropped onto the REAL ground — not left at the sea level a stale cache would hold');
  C.check(entry.levels[0].count === 1, 'and it is drawn now');
}

//--- 3. resolved instances are not rescanned every frame --------------------------------------
//The retry has to be gated on residency, not on time: an instance that falls outside the map is
//ungrounded for ever, and re-sampling the whole world every frame to be told so again is the kind
//of per-frame terrain scan the transform cache was split out to abolish.
{
  const list = [{ id: 'a', x: 0, z: 0, scale: 1 }, { id: 'b', x: 10, z: 0, scale: 1 }];
  const d = director(-100, 100);
  const entry = makeEntry(list, 8);
  const b = binner(d);
  b._refreshTransforms(entry, false);
  C.check(entry._ungroundedN === 0, 'control: everything is grounded');
  C.check(b._groundChanged(entry) === false,
    'nothing ungrounded → no retry, even though the whole world could have streamed');

  //With something ungrounded but residency UNCHANGED, the answer would be identical, so still no.
  const entry2 = makeEntry([{ id: 'far', x: 500, z: 0, scale: 1 }], 8);
  b._refreshTransforms(entry2, false);
  C.check(entry2._ungroundedN === 1, 'control: one ungrounded');
  C.check(b._groundChanged(entry2) === false,
    'ungrounded but the SAME resident set → no retry (it would return the same miss)');
  d.stream(-100, 100);   //version bumps even though the window did not
  C.check(b._groundChanged(entry2) === true, 'a version bump alone is enough to retry');
}

//--- 4. an absolute-Y instance never waits for ground it does not use --------------------------
{
  const list = [{ id: 'sky', x: 500, z: 0, scale: 1, yMode: 'absolute', yAbs: 40 }];
  const d = director(-100, 100);
  const entry = makeEntry(list, 8);
  const b = binner(d);
  b._rebin(entry, { x: 0, y: 0, z: 0 }, 1);
  C.check(!entry._ungroundedN,
    'a parked-mid-air instance is grounded by definition — it asked the terrain nothing');
  C.check(C.near(placedY(entry, 0), 40, 1e-6),
    'and it holds its authored height');
  C.check(entry.levels[0].count === 1, 'so it draws immediately');
}

//--- 5. the conform quad falls back to the CENTRE, never to sea level --------------------------
//The four corners are stored as DIFFERENCES from the centre height. A corner that lands on an
//unloaded tile reading 0 would encode `0 − (−27)` = +27 m of phantom slope and the conform shader
//would tear that corner of the object off toward it.
{
  //Resident window ends mid-footprint: the instance is at the edge, its +x corners are outside.
  const list = [{ id: 'edge', x: 100, z: 0, scale: 1 }];
  const d = director(-100, 100.5);
  const entry = makeEntry(list, 8, true);
  const b = binner(d);
  b._refreshTransforms(entry, false);

  let worst = 0;
  for(let c = 0; c < 4; c++) worst = Math.max(worst, Math.abs(entry.cq[c]));
  C.check(worst < 1e-6,
    'every corner of a half-resident footprint reads flat, not a 27 m cliff (worst ' +
    worst.toFixed(3) + ' m)');
}

//--- 6. THE ACTUAL SCREENSHOT: a coarse drop is re-taken when the ground under it sharpens -----
//No tile ever MISSED on greenfield — the top of the height pyramid covers the whole world and is
//resident from the first frame — so §1-§5 above, correct as they are, do not explain the floating
//trees. What answered was a COARSE tile, tens of metres per texel, and the drop was cached against
//it for ever. Measured: 5345 instances more than half a metre out, worst 3.41 m, and only after
//WALKING IN; spawning in the same place placed them perfectly. This is that case.
{
  //A director whose ground SHARPENS: the coarse answer is 6 m below the fine one, and only points
  //within `fine` of the origin have refined yet.
  const d = {
    _ready: true, heightCache: { version: 1 }, fine: 0,
    getHeightAt: function(x, z, miss){
      void miss;
      return (Math.abs(x) <= this.fine) ? GROUND : GROUND - 6;
    },
    camera: null
  };
  const list = [{ id: 'here', x: 10, z: 0, scale: 1 },      //will refine, and is near the camera
                { id: 'yonder', x: 4000, z: 0, scale: 1 }]; //refines too, but is far away
  const entry = makeEntry(list, 8);
  const b = binner(d);
  const cam = { x: 0, y: 0, z: 0 };

  b._rebin(entry, cam, 1);
  C.check(C.near(placedY(entry, 0), GROUND - 6, 1e-6),
    'control: it is first dropped on the COARSE ground, 6 m low');

  //The world refines everywhere. Nothing about either record changed.
  d.fine = 1e9; d.heightCache.version++;
  b._rebin(entry, cam, 1);

  C.check(C.near(placedY(entry, 0), GROUND, 1e-6),
    'THE FIX: a nearby instance is re-dropped onto the sharpened ground (was ' +
    placedY(entry, 0).toFixed(2) + ', want ' + GROUND + ')');
  //Reversed from the original rule ("leave far instances on the coarse drop"): distant rings are
  //drawn from mid-lod tiles that stream in long before the camera is within the near radius, so
  //a far instance left on its lod 4/5 drop floated over the drawn ground until you walked up to
  //it — then snapped. A residency change now re-drops everything onto the finest resident tile.
  C.check(C.near(placedY(entry, 1), GROUND, 1e-6),
    'a FAR instance follows the ground too when residency changes (was ' +
    placedY(entry, 1).toFixed(2) + ', want ' + GROUND + ') — no float-then-snap on approach');
}

//--- 6b. an IN-PLACE rewrite of resident ground re-drops too ---------------------------------
//The editor's fold composes sculpt layers into tiles that are ALREADY resident, so the residency
//version never moves. Objects dropped on the pristine base before the fold hung 8-20 m off the
//sculpted ground (Dante's objectDrop, 2026-11-26) until the camera came near. TileCache bumps
//contentVersion on every tileTouched; the ground key carries it.
{
  const d = {
    _ready: true, heightCache: { version: 3, contentVersion: 0 }, lift: 0,
    getHeightAt: function(x, z, miss){ void miss; return GROUND + this.lift; },
    camera: null
  };
  const entry = makeEntry([{ id: 'barrel', x: 4000, z: 0, scale: 1 }], 8);   //far from the camera
  const b = binner(d);
  const cam = { x: 0, y: 0, z: 0 };
  b._rebin(entry, cam, 1);
  b._rebin(entry, cam, 1);
  C.check(C.near(placedY(entry, 0), GROUND, 1e-6), 'control: dropped on the pre-fold ground');
  d.lift = -12; d.heightCache.contentVersion++;          //the fold digs 12 m; residency unchanged
  b._rebin(entry, cam, 1);
  C.check(C.near(placedY(entry, 0), GROUND - 12, 1e-6),
    'a far instance follows an in-place ground rewrite (was ' + placedY(entry, 0).toFixed(2) +
    ', want ' + (GROUND - 12) + ')');
}

//--- 7. the sweep is not a per-frame terrain scan ----------------------------------------------
//It has to be gated, or it undoes the whole reason the transform cache was split out of the bin:
//re-sampling the ground for every instance every time the camera nudges is the cost that made the
//old code slow. Standing still on settled terrain must cost nothing.
{
  const d = {
    _ready: true, heightCache: { version: 1 }, calls: 0,
    getHeightAt: function(x, z, miss){ this.calls++; void miss; return GROUND; }
  };
  const entry = makeEntry([{ id: 'a', x: 0, z: 0, scale: 1 }], 8);
  const b = binner(d);
  const cam = { x: 0, y: 0, z: 0 };
  b._rebin(entry, cam, 1);
  //Twice: the first bin has no transform cache yet, so the sweep declines and the bin that
  //follows it is the one that takes the first baseline probe.
  b._rebin(entry, cam, 1);

  d.calls = 0;
  for(let f = 0; f < 20; f++) b._rebin(entry, cam, 1);
  C.check(d.calls === 0,
    'twenty bins standing still on settled ground sample the terrain ZERO times (got ' +
    d.calls + ')');

  //A residency change is a real reason to look again — one sample per near instance, and no
  //re-drop, because the answer came back the same.
  d.calls = 0;
  d.heightCache.version++;
  b._rebin(entry, cam, 1);
  C.check(d.calls === 1,
    'a residency bump costs exactly one probe per near instance, not a full re-drop (got ' +
    d.calls + ')');

  //Walking far enough is the other trigger: instances that were outside the radius are now inside.
  d.calls = 0;
  b._rebin(entry, { x: 5, y: 0, z: 0 }, 1);
  C.check(d.calls === 0, 'a 5 m step is below the sweep step — still nothing');
  b._rebin(entry, { x: 100, y: 0, z: 0 }, 1);
  C.check(d.calls > 0, 'a 100 m step earns a sweep');
}

//--- 8. the sweep is capped per frame, and resumes ---------------------------------------------
//Arriving somewhere put 29 026 instances inside the radius in one go, and residency changes on
//nearly every frame while walking — so an uncapped sweep is a 29 000-sample terrain scan per
//frame, which is precisely the cost the transform cache exists to avoid. It must chunk, and it
//must not lose the tail when it does.
//
//The cursor is what is asserted, not the total sample count: the RE-DROP those probes trigger is
//budgeted separately in milliseconds, so a frame can legitimately sample more than the cap while
//still only having SWEPT `cap` instances.
{
  const N = 10000;
  const d = {
    _ready: true, heightCache: { version: 1 }, calls: 0, fine: false,
    getHeightAt: function(x, z, miss){ this.calls++; void miss; return this.fine ? GROUND : GROUND - 6; }
  };
  const list = [];
  for(let i = 0; i < N; i++) list.push({ id: 'g' + i, x: (i % 100) - 50, z: (i / 100 | 0) - 50, scale: 1 });
  const entry = makeEntry(list, N + 8);
  const b = binner(d);
  const cam = { x: 0, y: 0, z: 0 };
  //Let the initial time-sliced fill finish, so what follows measures the sweep and not the fill.
  for(let f = 0; f < 40 && entry._xfSrc.length < N; f++) b._rebin(entry, cam, 1);
  C.check(entry._xfSrc.length === N, 'control: the fill completed (' + entry._xfSrc.length + ')');

  d.fine = true; d.heightCache.version++;
  let biggestChunk = 0, sweeps = 0;
  for(let f = 0; f < 40; f++){
    const was = entry._sweepAt || 0;
    b._rebin(entry, cam, 1);
    const now = entry._sweepAt || 0;
    if(now > was){ biggestChunk = Math.max(biggestChunk, now - was); sweeps++; }
  }
  C.check(biggestChunk <= OI.REDROP_SWEEP_CAP,
    'no frame swept more than the cap (' + biggestChunk + ' vs ' + OI.REDROP_SWEEP_CAP + ')');
  C.check(sweeps > 1, 'and it really did take several frames — a one-frame pass is a wrong control');

  let unfixed = 0;
  for(let i = 0; i < N; i++) if(!C.near(placedY(entry, i), GROUND, 1e-6)) unfixed++;
  C.check(unfixed === 0,
    'the scan still reached every one of them across frames (' + unfixed + ' left behind)');

  //Standing still mid-sweep must still finish it. tickLod's throttle skips _rebin when the camera
  //has neither moved nor turned, and _rebin is the only thing that advances the cursor — so
  //without this the tail of a scan sits unswept until you happen to walk again. Not hypothetical:
  //the browser audit measured 0.71 m still floating for exactly this reason.
  entry._sweepAt = 10;
  C.check(b._sweepPending(entry) === true, 'a half-finished sweep asks the throttle to keep going');
  entry._sweepAt = N;
  C.check(b._sweepPending(entry) === false, 'a finished one does not');
}

C.finish();
