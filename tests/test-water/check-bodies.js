//check-bodies — ocean flood and lake claiming semantics.
//  1. Ocean floods border-connected terrain below sea level and nothing else.
//  2. A lake intent fills its basin to the REQUESTED level when that's under the spill.
//  3. A lake intent ABOVE the spill clamps to the spill and emits an outlet river.
//  4. An inland depression below sea level is NOT ocean (Death Valley stays dry).
const { loadEngine, bowl, coast, tiltedPlane, GEOM, assert } = require('./common');

const Solve = loadEngine();
const n = 128;

//--- 1+4: coastal shelf with an inland bowl also below sea level ---------------
{
  //Shelf runs 0.6 (row 0, inland) down to 0.1 (row n-1, off-shore). Sea at 0.3.
  const g = coast(n, 0.6, 0.1);
  //Inland bowl around (32, 20): floor 0.15, rim ~0.55 — below sea level but landlocked.
  for(let y = 8; y < 32; y++){
    for(let x = 20; x < 44; x++){
      const d2 = ((x - 32) ** 2 + (y - 20) ** 2) / 144;
      if(d2 < 1) g[y * n + x] = Math.min(g[y * n + x], 0.55 - 0.4 * (1 - d2));
    }
  }
  const res = Solve.run({ grid: g, w: n, h: n, geom: GEOM, intents: { seaLevel: 0.3 } });
  const ocean = res.bodies.find(b => b.kind === 'ocean');
  assert(!!ocean && ocean.cells > 0, 'sea level floods the coast (ocean body exists)');

  //Every wet cell below the shelf's 0.3 contour should be at exactly sea level…
  let seaCells = 0, badLevel = 0, bowlWet = 0;
  for(let y = 0; y < n; y++){
    for(let x = 0; x < n; x++){
      const i = y * n + x;
      if(res.depth[i] <= 0) continue;
      if(y >= 8 && y < 32 && x >= 20 && x < 44){ bowlWet++; continue; }
      seaCells++;
      if(Math.abs(res.level[i] - 0.3) > 1e-5) badLevel++;
    }
  }
  assert(seaCells > 1000 && badLevel === 0, `ocean sits exactly at sea level (${seaCells} cells)`);
  assert(bowlWet === 0, 'landlocked below-sea depression stays dry (no teleporting ocean)');
  //Ocean is still: exact zeros.
  let moving = 0;
  for(let i = 0; i < n * n; i++) if(res.depth[i] > 0 && (res.velX[i] !== 0 || res.velZ[i] !== 0)) moving++;
  assert(moving === 0, 'ocean and ponds are bit-exact still');
}

//--- 2: lake fills to requested level when under the spill ----------------------
{
  const rim = 0.6, depthN = 0.3;                    //bowl floor at 0.3, rim 0.6
  const g = bowl(n, 64, 64, 40, depthN, rim);
  const req = 0.45;                                 //well under the spill
  const res = Solve.run({ grid: g, w: n, h: n, geom: GEOM,
                          intents: { lakes: [{ cx: 64, cy: 64, level: req }] } });
  const lake = res.bodies.find(b => b.kind === 'lake');
  assert(!!lake && lake.cells > 0, 'lake intent claims its basin');
  assert(Math.abs(lake.level - req) < 1e-6, 'under-spill lake sits at the REQUESTED level');
  assert(!lake.outletM3s, 'under-spill lake has no outlet river');
  const c = res.level[64 * n + 64];
  assert(Math.abs(c - req) < 1e-6 && res.depth[64 * n + 64] > 0, 'lake centre is wet at that level');
  //Depth at centre = (0.45 − 0.30) · vScale = 33 m.
  const dC = res.depth[64 * n + 64];
  assert(Math.abs(dC - (req - (rim - depthN)) * GEOM.vScale) < 0.5, `centre depth ≈ ${dC.toFixed(1)} m matches level − floor`);
}

//--- 2b: a lake bit dropped on the basin SLOPE slides to the pit (descend-to-pit) ----
//Before round 4 a slope/rim seed had its own ground as its spill → claimed nothing
//(the crater-rim lake that "wasn't visible").
{
  const g = bowl(n, 64, 64, 40, 0.3, 0.6);
  const res = Solve.run({ grid: g, w: n, h: n, geom: GEOM,
                          intents: { lakes: [{ cx: 94, cy: 64, level: 0.45 }] } });   //ground ≈ 0.47 there
  const lake = res.bodies.find(b => b.kind === 'lake');
  assert(!!lake && lake.cells > 0, 'slope-dropped lake bit slides downhill and claims the basin');
  assert(res.depth[64 * n + 64] > 0, 'the bowl centre is wet from a slope-side click');
}

//--- 3: pressure lake — the surface stands at the REQUEST, pours off every low edge
{
  const g = bowl(n, 64, 64, 30, 0.25, 0.5);         //rim (lowest exits) at 0.5
  const res = Solve.run({ grid: g, w: n, h: n, geom: GEOM,
                          intents: { lakes: [{ cx: 64, cy: 64, level: 0.7, pours: true }] } });
  const lake = res.bodies.find(b => b.kind === 'lake');
  assert(!!lake, 'over-spill lake exists');
  assert(Math.abs(lake.level - 0.7) < 1e-6, `pressure lake stands at the REQUESTED level (${lake.level.toFixed(3)})`);
  //Standing above the rim: centre depth = req − floor, well over the old rim-clamped depth.
  assert(res.depth[64 * n + 64] > (0.7 - 0.5) * GEOM.vScale,
         `the surface really stands above the rim (${res.depth[64 * n + 64].toFixed(1)} m deep at centre)`);
  //...but the flat plain outside can't stand water — it stays dry (no drowned world).
  assert(res.depth[64 * n + 24 - 40] === 0 && res.depth[20 * n + 64] === 0, 'the plain outside stays dry');
  assert(lake.outlets >= 2, `it pours from several edges (${lake.outlets} pour points)`);
  assert(lake.outletM3s > 0, `over-spill lake emits an outlet river (${lake.outletM3s.toFixed(2)} m³/s)`);
  //And the outlet actually shows up as discharge beyond the rim.
  let outsideQ = 0;
  for(let y = 0; y < n; y++){
    for(let x = 0; x < n; x++){
      const d2 = (x - 64) ** 2 + (y - 64) ** 2;
      if(d2 > 34 * 34) outsideQ = Math.max(outsideQ, res.discharge[y * n + x]);
    }
  }
  assert(outsideQ > 0.01, 'outlet discharge escapes the basin');
}

//--- 3b: weir head — raising the slider over the rim widens the outlet ------------
//q ≈ 1.7·L·H^1.5: more head, more river ("as the lake rises the mouth should grow"),
//until the cap keeps an extreme over-ask from becoming a flood.
{
  const outletAt = (level) => {
    const g = bowl(n, 64, 64, 30, 0.25, 0.5);       //spill at 0.5
    const res = Solve.run({ grid: g, w: n, h: n, geom: GEOM,
                            intents: { lakes: [{ cx: 64, cy: 64, level, pours: true }] } });
    const lake = res.bodies.find(b => b.kind === 'lake');
    return lake ? lake.outletM3s : 0;
  };
  const low = outletAt(0.51), mid = outletAt(0.52), capped = outletAt(0.9);
  assert(mid > low * 1.5, `more head pours harder (${low.toFixed(1)} → ${mid.toFixed(1)} m³/s)`);
  assert(capped <= 1.7 * 4 * Math.pow(6, 1.5) + 1e-6,
         `head cap holds an extreme over-ask to a river (${capped.toFixed(1)} m³/s)`);
  assert(capped >= mid, 'outlet never shrinks as the slider rises');
}

//--- 3c: flat-plateau over-ask stays in its pond (the eps-chain claim leak) --------
//A shallow pond dented into a dead-flat plateau, lower land all around. The
//eps-graded routing fill sits eps·(flat run) ABOVE true ground, so claiming against
//it poured over the rim and drowned everything connected below ("the river floods
//everything" — round 7). Claiming against the eps-0 fill is float-exact.
{
  const g = new Float32Array(n * n).fill(0.6);      //plateau
  for(let y = 0; y < n; y++){
    for(let x = 0; x < n; x++){
      const r = Math.hypot(x - 64, y - 64);
      if(r > 40) g[y * n + x] = Math.max(0.2, 0.6 - (r - 40) / 60 * 0.4);   //falls away
      if(r < 8)  g[y * n + x] = 0.55;               //the shallow pond
    }
  }
  const res = Solve.run({ grid: g, w: n, h: n, geom: GEOM,
                          intents: { lakes: [{ cx: 64, cy: 64, level: 0.9, pours: true }] } });   //way over
  const lake = res.bodies.find(b => b.kind === 'lake');
  assert(!!lake && lake.cells > 0 && lake.cells < 400,
         `over-asked pond stays a pond (${lake ? lake.cells : 0} cells, not the world)`);
  assert(Math.abs(lake.level - 0.9) < 1e-6, `pressure pond stands at the request (${lake ? lake.level.toFixed(4) : '—'})`);
  assert(res.depth[64 * n + 84] === 0, 'the flat plateau around it stays dry');
  assert(lake.outletM3s > 10, `the over-ask pours out as a weir river instead (${lake ? lake.outletM3s.toFixed(1) : 0} m³/s)`);
  assert(res.stats.riverCells > 20, `...and the outlet actually stamps a river (${res.stats.riverCells} cells)`);
}

//--- 3d: source dropped IN a lake siphons over the rim as a second outlet ---------
//D8 drains a body through exactly one spill; a spring at the lake's east edge means
//"a second river leaves HERE", so its injection walks over the rim outward from
//where it was dropped. Lake level must not care.
{
  const g = bowl(n, 64, 64, 30, 0.25, 0.5);
  const res = Solve.run({ grid: g, w: n, h: n, geom: GEOM, params: { routeWander: 0 },
    intents: { lakes: [{ cx: 64, cy: 64, level: 0.45 }],
               sources: [{ cx: 80, cy: 64, discharge: 5 }] } });   //inside, east side
  const lake = res.bodies.find(b => b.kind === 'lake');
  assert(!!lake && Math.abs(lake.level - 0.45) < 1e-6, 'in-lake source leaves the lake level alone');
  let eastQ = 0;
  for(let y = 44; y <= 84; y++)
    for(let x = 96; x < n; x++) eastQ = Math.max(eastQ, res.discharge[y * n + x]);
  assert(eastQ > 4, `its discharge pours over the EAST rim where it was dropped (${eastQ.toFixed(1)} m³/s outside)`);
}

//--- 3e: the dry mask sculpts LAKES too (round 10: "define the lake with the brush") -
//Paint a strip through a bowl and the lake keeps its level but loses the far lobe —
//a painted shoreline. No pour there (author's cut, not a crest), so a fully-contained
//ask stays quiet.
{
  const g = bowl(n, 64, 64, 30, 0.25, 0.5);
  const mask = new Uint8Array(n * n);
  for(let y = 34; y <= 94; y++) for(let x = 74; x <= 78; x++) mask[y * n + x] = 1;   //north-south cut
  const res = Solve.run({ grid: g, w: n, h: n, geom: GEOM,
                          intents: { lakes: [{ cx: 64, cy: 64, level: 0.45 }], dryMask: mask } });
  const lake = res.bodies.find(b => b.kind === 'lake');
  assert(!!lake && Math.abs(lake.level - 0.45) < 1e-6, 'masked lake keeps its level');
  assert(res.depth[64 * n + 60] > 0, 'west of the cut is still lake');
  assert(res.depth[64 * n + 76] === 0, 'the painted strip itself is dry');
  assert(res.depth[64 * n + 84] === 0, 'the lobe beyond the cut is no longer lake');
  assert(!lake.outletM3s, 'an authored shoreline is not a pour edge (contained ask stays quiet)');
}

//--- 3f: PAINTED lakes — the region is the authority (round 12) --------------------
//A hand-painted region on a tilted plane (no basin at all — the old escape nightmare):
//water fills the paint to the requested level, NEVER exists outside it, and every
//paint-edge crossing below the level pours a weir river downhill.
{
  const g = tiltedPlane(n, 0.6, 0.3);               //smooth slope, nothing to contain water
  const region = new Uint8Array(n * n);
  for(let y = 40; y <= 70; y++) for(let x = 40; x <= 90; x++) region[y * n + x] = 1;
  const res = Solve.run({ grid: g, w: n, h: n, geom: GEOM, params: { routeWander: 0 },
                          intents: { lakes: [{ cx: 64, cy: 55, level: 0.52, region, pours: true }] } });
  const lake = res.bodies.find(b => b.kind === 'lake');
  assert(!!lake && Math.abs(lake.level - 0.52) < 1e-6, `painted lake stands at the request (${lake ? lake.level.toFixed(3) : '—'})`);
  //Wet exactly where painted AND under the level; bone dry outside the paint.
  let outsideWet = 0, insideWet = 0;
  for(let y = 0; y < n; y++){
    for(let x = 0; x < n; x++){
      const i = y * n + x, wetHere = res.depth[i] > 0 && res.velX[i] === 0 && res.velZ[i] === 0;
      const inR = y >= 40 && y <= 70 && x >= 40 && x <= 90;
      if(wetHere && !inR) outsideWet++;
      if(wetHere && inR) insideWet++;
    }
  }
  assert(outsideWet === 0, 'still water NEVER escapes the paint (the round-12 nightmare, dead)');
  assert(insideWet > 500, `the paint fills where it is below the level (${insideWet} cells)`);
  assert(lake.outletM3s > 1 && lake.outlets >= 1, `paint edges below the level pour rivers (${lake.outletM3s.toFixed(1)} m³/s from ${lake.outlets})`);
  assert(res.stats.riverCells > 20, `...and they stamp real rivers downhill (${res.stats.riverCells} cells)`);
}

//--- 3g: two painted lakes on ONE layer — each fills the patch under its own marker ------
//Lake paint is per layer, so both markers get the union of the paint. Seeding at the union's
//lowest ground sent the high lake into the low lake's basin, where it stood above the ground
//at its own level, and left its own patch dry (island-sholes-redux, 2026-10-16).
{
  const g = new Float32Array(n * n).fill(0.6);
  const bowlAt = (cx, cy, floor) => {
    for(let y = 0; y < n; y++) for(let x = 0; x < n; x++){
      const d2 = ((x - cx) ** 2 + (y - cy) ** 2) / 100;
      if(d2 < 1) g[y * n + x] = Math.min(g[y * n + x], 0.6 - (0.6 - floor) * (1 - d2));
    }
  };
  bowlAt(30, 64, 0.40);                             //the HIGH lake's bowl
  bowlAt(98, 64, 0.20);                             //the LOW lake's bowl, deeper
  const region = new Uint8Array(n * n);
  for(let y = 0; y < n; y++) for(let x = 0; x < n; x++){
    if((x - 30) ** 2 + (y - 64) ** 2 < 100 || (x - 98) ** 2 + (y - 64) ** 2 < 100) region[y * n + x] = 1;
  }
  const res = Solve.run({ grid: g, w: n, h: n, geom: GEOM, params: { routeWander: 0 },
                          intents: { lakes: [{ cx: 30, cy: 64, level: 0.55, region },
                                             { cx: 98, cy: 64, level: 0.45, region }] } });
  const lvl = i => res.depth[i] > 0 ? res.level[i] : NaN;
  const high = 64 * n + 30, low = 64 * n + 98;
  assert(Math.abs(lvl(high) - 0.55) < 1e-6, `the high lake fills ITS patch (${lvl(high)})`);
  assert(Math.abs(lvl(low) - 0.45) < 1e-6, `the low lake fills ITS patch, not the high one's level (${lvl(low)})`);
  const lakes = res.bodies.filter(b => b.kind === 'lake' && !b.auto);
  assert(lakes.length === 2 && lakes.every(b => b.cells > 100), `two lake bodies, each with its own basin (${lakes.map(b => b.cells).join(', ')} cells)`);
}

//--- 4: Dry Zone ocean mask — polders and dams ------------------------------------
{
  //4a: a masked blob in open sea stays dry (polder), the sea around it doesn't care.
  const seaLevel = 0.5;
  const g = coast(n, 0.7, 0.3);                     //bottom ~half below sea level
  const mask = new Uint8Array(n * n);
  for(let y = 100; y <= 110; y++) for(let x = 60; x <= 70; x++) mask[y * n + x] = 1;
  const res = Solve.run({ grid: g, w: n, h: n, geom: GEOM,
                          intents: { seaLevel, oceanMask: mask } });
  const inBlob = 105 * n + 65, beside = 105 * n + 30;
  assert(res.depth[inBlob] === 0, 'polder: masked cells below sea level stay dry');
  assert(res.depth[beside] > 0, 'polder: unmasked sea beside it still floods');
  assert(!!res.oceanDry && res.oceanDry[inBlob] === 1, 'polder: oceanDry flags the masked cells');
  assert(res.oceanDry[10 * n + 64] === 0, 'oceanDry ignores ground above sea level');
}
{
  //4b: the mask DAMS the flood — a below-sea pond connected to the border by a channel
  //dries out when a strip is painted across the channel (paint = seawall).
  const seaLevel = 0.5;
  const mk = () => {
    const g = new Float32Array(n * n).fill(0.7);    //plain above sea level
    for(let y = 58; y < n; y++) for(let x = 62; x <= 66; x++) g[y * n + x] = 0.3;   //channel to border
    for(let y = 0; y < n; y++) for(let x = 0; x < n; x++){
      const d2 = (x - 64) ** 2 + (y - 52) ** 2;
      if(d2 < 100) g[y * n + x] = 0.3;              //pond disc, only reachable via the channel
    }
    return g;
  };
  const pond = 52 * n + 64, channelSeaward = 120 * n + 64;
  const open = Solve.run({ grid: mk(), w: n, h: n, geom: GEOM, intents: { seaLevel } });
  assert(open.depth[pond] > 0, 'dam: without a mask the sea reaches the pond up the channel');
  const dam = new Uint8Array(n * n);
  for(let y = 100; y <= 103; y++) for(let x = 58; x <= 70; x++) dam[y * n + x] = 1;
  const closed = Solve.run({ grid: mk(), w: n, h: n, geom: GEOM,
                             intents: { seaLevel, oceanMask: dam } });
  assert(closed.depth[pond] === 0, 'dam: a painted strip across the channel dries the pond behind it');
  assert(closed.depth[channelSeaward] > 0, 'dam: the channel seaward of the strip stays ocean');
  assert(closed.oceanDry[pond] === 1, 'dam: oceanDry flags the dammed pond for the sea-plane hole');
}


//--- 6: a lake ENDS a river (Dante 2026-10-24: "it hits the lake, yay!") ---------
//A creek runs down a tilted plane into a bowl. With no lake the bowl pools as an
//auto-lake and the creek carries on over its downhill lip. With a user lake (pours
//off, the default) the inflow stops in the lake: nothing leaves below it, and the
//basin above the lake's surface is shore, not a second pond at the spill (the
//two-level lake).
{
  const mk = () => {
    const g = tiltedPlane(n, 0.7, 0.2);
    for(let y = 0; y < n; y++) for(let x = 0; x < n; x++){
      const d2 = ((x - 64) ** 2 + (y - 64) ** 2) / 400;
      if(d2 < 1) g[y * n + x] -= 0.15 * (1 - d2);
    }
    return g;
  };
  const src = [{ cx: 64, cy: 4, discharge: 5 }];
  const below = (res) => { let q = 0; for(let y = 96; y < n; y++) for(let x = 40; x < 88; x++) q = Math.max(q, res.discharge[y * n + x]); return q; };
  const free = Solve.run({ grid: mk(), w: n, h: n, geom: GEOM, params: { routeWander: 0 }, intents: { sources: src } });
  assert(below(free) > 4, `no lake: the creek pools and carries on below the bowl (${below(free).toFixed(1)} m³/s)`);
  const g0 = mk(), floor = g0[64 * n + 64];
  const level = floor + 0.04;                          //well under the downhill spill
  const ended = Solve.run({ grid: mk(), w: n, h: n, geom: GEOM, params: { routeWander: 0 },
                            intents: { sources: src, lakes: [{ cx: 64, cy: 64, level }] } });
  const lk = ended.bodies.find(b => b.kind === 'lake' && !b.auto);
  assert(!!lk && lk.cells > 0, `the lake claims the bowl floor (${lk ? lk.cells : 0} cells)`);
  assert(below(ended) === 0, `a quiet lake ends the river: nothing flows on below it (${below(ended).toFixed(2)} m³/s)`);
  assert(!ended.bodies.some(b => b.auto), 'no auto-pond rings the lake at the basin spill (one lake, one level)');
  let off = 0;
  for(let y = 40; y < 90; y++) for(let x = 40; x < 88; x++){
    const i = y * n + x;
    if(ended.depth[i] > 0 && ended.body[i] >= 0 && Math.abs(ended.level[i] - level) > 1e-6) off++;
  }
  assert(off === 0, `every still cell in the bowl stands at the lake's level (${off} off)`);
  //The creek above the lake still runs.
  assert(ended.discharge[20 * n + 64] > 4, 'the creek still runs down to the lake');
}
{
  //pours:true keeps the old behaviour: an over-asked lake sends water on.
  const g = bowl(n, 64, 64, 30, 0.25, 0.5);
  const quiet = Solve.run({ grid: g, w: n, h: n, geom: GEOM, intents: { lakes: [{ cx: 64, cy: 64, level: 0.7 }] } });
  const ql = quiet.bodies.find(b => b.kind === 'lake');
  assert(!!ql && Math.abs(ql.level - 0.7) < 1e-6 && !ql.outletM3s, 'a quiet over-asked lake stands at its level and pours nothing');
  assert(quiet.stats.riverCells === 0, `...and stamps no outlet rivers (${quiet.stats.riverCells})`);
}


//--- 7: MIN LAKE WIDTH (Dante 2026-10-24: "keep making lake before it decides to create a river")
//A bowl lake on a plateau. A carved approach 48 m wide leaves it, runs gently down, narrows to
//12 m, then falls off a 56 m cliff into a valley below the lake's level. Without a min width the
//lake stops at the approach's mouth. With 30 m it fills the wide approach to its banks, stops
//where the channel narrows (the pour, and with Pours on the creek, start there), and never
//floods the valley. A wide approach that runs straight onto the cliff stops at the lip.
{
  const plain = 0.6, N = m => m / GEOM.vScale;
  const level = plain - N(2);
  const mk = (narrow) => {
    const g = new Float32Array(n * n).fill(plain);
    for(let y = 0; y < n; y++) for(let x = 0; x < n; x++){
      const i = y * n + x, d2 = ((x - 64) ** 2 + (y - 40) ** 2) / 400;
      if(d2 < 1) g[i] = Math.min(g[i], plain - N(30) * (1 - d2));
      if(y >= 50 && y < 80 && x >= 58 && x < 70) g[i] = Math.min(g[i], plain - N(4) - N(0.5) * (y - 50) / 30);
      if(y >= 80 && y < 90){
        if(narrow ? (x >= 63 && x < 66) : (x >= 58 && x < 70)) g[i] = plain - N(4.5) - N(0.5) * (y - 80) / 10;
      }
      if(y >= 90) g[i] = plain - N(60) - N(1) * (y - 90) / 38;
    }
    return g;
  };
  const lakeOf = r => r.bodies.findIndex(b => b.kind === 'lake' && !b.auto);
  const inLake = (r, x0, x1, y0, y1) => { const id = lakeOf(r); let c = 0, t = 0;
    for(let y = y0; y < y1; y++) for(let x = x0; x < x1; x++){ t++; if(r.body[y * n + x] === id && Math.abs(r.level[y * n + x] - level) < 1e-6) c++; } return [c, t]; };
  const valleyLake = r => { const id = lakeOf(r); let c = 0; for(let y = 92; y < n; y++) for(let x = 0; x < n; x++) if(r.body[y * n + x] === id) c++; return c; };
  const lake = (extra) => ({ lakes: [Object.assign({ cx: 64, cy: 40, level }, extra)] });
  const plainR = Solve.run({ grid: mk(true), w: n, h: n, geom: GEOM, intents: lake({}) });
  const [c0] = inLake(plainR, 58, 70, 64, 78);
  assert(c0 === 0, `no min width: the lake stops at the approach's mouth (${c0} approach cells)`);
  const armR = Solve.run({ grid: mk(true), w: n, h: n, geom: GEOM, intents: lake({ minWidthM: 30, pours: true }) });
  const [c1, t1] = inLake(armR, 58, 70, 64, 78);
  assert(c1 === t1, `min width 30 m: the lake fills the 48 m approach bank to bank (${c1}/${t1})`);
  const [c2] = inLake(armR, 63, 66, 82, 90);
  assert(c2 === 0, `...and stops where it narrows to 12 m (${c2} narrow cells)`);
  assert(valleyLake(armR) === 0, `...and never floods the valley below the cliff (${valleyLake(armR)})`);
  const lk = armR.bodies[lakeOf(armR)];
  let qNarrow = 0; for(let x = 60; x < 69; x++) qNarrow = Math.max(qNarrow, armR.discharge[85 * n + x]);
  assert(lk.outletM3s > 0 && qNarrow > 0.3, `...where Pours starts the creek (${qNarrow.toFixed(2)} m³/s in the narrows)`);
  const wideR = Solve.run({ grid: mk(false), w: n, h: n, geom: GEOM, intents: lake({ minWidthM: 30 }) });
  const [c3, t3] = inLake(wideR, 58, 70, 82, 89);
  assert(c3 === t3 && valleyLake(wideR) === 0, `a wide approach onto the cliff: lake to the lip (${c3}/${t3}), valley dry (${valleyLake(wideR)})`);
}


//--- 8: a lake over its rim on ROUGH ground stays a lake (sunken-shores, 2026-10-24) ---------
//The crater lake at 27 m flooded 36 000 m² down to the sea: the slopes outside were dotted with
//millimetre hollows, each one a "pit" the water could stand in, so every cell read standing and
//the claim walked down the valley. Hollows under standingPitMinDepthM don't hold water.
{
  const plain = 0.5, N = m => m / GEOM.vScale;
  const mk = () => {
    const g = new Float32Array(n * n);
    let seed = 11; const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
    for(let y = 0; y < n; y++) for(let x = 0; x < n; x++){
      const r = Math.sqrt((x - 64) ** 2 + (y - 64) ** 2);
      //a cone falling away to the map edge, a crater in its top, hollows 0-10 cm deep everywhere
      let v = plain - N(0.05) * Math.max(0, r - 20);
      if(r < 14) v = Math.min(v, plain - N(10) * (1 - (r / 14) ** 2));
      g[y * n + x] = v - N(0.1) * rnd();
    }
    return g;
  };
  const level = plain + N(1);        //a metre over the rim
  const r = Solve.run({ grid: mk(), w: n, h: n, geom: GEOM, intents: { lakes: [{ cx: 64, cy: 64, level, pours: true }] } });
  const lk = r.bodies.find(b => b.kind === 'lake' && !b.auto);
  assert(!!lk && lk.cells > 400 && lk.cells < 1200, `the crater holds the lake, not the mountain's flanks (${lk ? lk.cells : 0} cells)`);
  assert(lk && lk.outletM3s > 0, `...and it pours over its rim (${lk ? lk.outletM3s.toFixed(1) : 0} m³/s)`);
  const old = Solve.run({ grid: mk(), w: n, h: n, geom: GEOM, params: { standingPitMinDepthM: 0 }, intents: { lakes: [{ cx: 64, cy: 64, level, pours: true }] } });
  const ol = old.bodies.find(b => b.kind === 'lake' && !b.auto);
  //Counting the hollows again, the own-basin rule (test 10) still holds the crater: a flank
  //hollow spills lower than the lake, so the lake pours into it instead of standing over it.
  assert(ol && ol.cells < 1.5 * lk.cells, `...and holds even counting millimetre hollows (${ol ? ol.cells : 0} cells)`);
}

//--- 9: a dimple INSIDE the basin is no pour (sunken-shores, 2026-10-26) --------------------
//The 27 m crater's inner shelf had a 20 cm dimple, under the spill but shallower than
//standingPitMinDepthM. Its label walk fell back to down[], stepped back onto its own path and
//read that as "away", so the dimple became the lowest pour: the outlet ran straight back into
//the lake and was swallowed, and the carved notch stayed dry. Fails on the old engine (3.63 of 4.87).
{
  const S = 0.5, N = m => m / GEOM.vScale;
  const g = new Float32Array(n * n);
  for(let y = 0; y < n; y++) for(let x = 0; x < n; x++){
    const r = Math.sqrt((x - 64) ** 2 + (y - 64) ** 2);
    let v = r < 16 ? S + N(2) : S + N(2) - N(0.3) * (r - 16);                    //rim, cone falling away
    if(x >= 62 && x <= 66 && y < 64 && r >= 12) v = Math.min(v, S - N(0.3) * Math.max(0, r - 14));   //north notch
    if(r < 13) v = S - N(0.3);                                                    //inner shelf
    if(r < 9) v = S - N(10);                                                      //the pool
    g[y * n + x] = v;
  }
  g[72 * n + 72] = S - N(0.45);                                                   //a 15 cm dimple on the shelf
  const r = Solve.run({ grid: g, w: n, h: n, geom: GEOM, intents: { lakes: [{ cx: 64, cy: 64, level: S + N(0.5), pours: true }] } });
  const lk = r.bodies.find(b => b.kind === 'lake' && !b.auto);
  let q = 0;
  for(let y = 0; y < 40; y++) for(let x = 55; x < 74; x++) q = Math.max(q, r.discharge[y * n + x]);
  assert(lk && q > 0.95 * lk.outletM3s, `the whole outlet runs down the notch (${q.toFixed(2)} of ${lk ? lk.outletM3s.toFixed(2) : 0} m³/s)`);
}

//--- 10: a lake over its rim pours INTO a fall pool below, it doesn't stand over it ----------
//After the carve, the fall pools down the 27 m crater's channel were pits, so every cell above
//them read "standing" and the lake stood at 27 m over the whole valley to the sea (sunken-shores,
//2026-10-26). Standing now means the lake's own pit, a shared fill, or a basin whose fill reaches
//the surface. Fails on the old engine.
{
  const S = 0.5, N = m => m / GEOM.vScale;
  const g = new Float32Array(n * n);
  for(let y = 0; y < n; y++) for(let x = 0; x < n; x++){
    const r = Math.sqrt((x - 64) ** 2 + (y - 80) ** 2);
    let v = S + N(3);                                                            //plateau
    if(r < 14) v = S - N(8) * (1 - (r / 14) ** 2);                               //crater
    if(x >= 62 && x <= 66 && y < 70) v = S - N(0.25) * Math.max(0, 66 - y);      //notch at y=66, channel north
    if(x >= 60 && x <= 68 && y >= 40 && y <= 46) v = S - N(9);                  //a 2 m+ fall pool in it
    g[y * n + x] = v;
  }
  const level = S + N(1);
  const r = Solve.run({ grid: g, w: n, h: n, geom: GEOM, intents: { lakes: [{ cx: 64, cy: 80, level, pours: true }] } });
  const id = r.bodies.findIndex(b => b.kind === 'lake' && !b.auto);
  const pool = 43 * n + 64;
  assert(id >= 0 && r.body[pool] !== id, `the fall pool is not part of the lake (pool level ${r.depth[pool] > 0 ? (r.level[pool] * GEOM.vScale).toFixed(1) : '-'} m, lake ${(level * GEOM.vScale).toFixed(1)} m)`);
  let q = 0;
  for(let x = 56; x < 72; x++) q = Math.max(q, r.discharge[20 * n + x]);
  assert(q > 0.9 * r.bodies[id].outletM3s, `...and the outlet runs on past it (${q.toFixed(2)} m³/s)`);
}

//--- 11: a lake's wide arm doesn't run round the mountain along its contour ------------------
//Min Lake Width tested the disc against all ground under the surface. On a flank that is the
//whole slope, so the disc fit everywhere and only the drop cap shaped the arm: a thin band along
//the contour, all the way round, pouring a fall off every gully (sunken-shores, 2026-10-26). The
//disc now has to fit the band the arm may fill. Without that it adds 138 cells round the flank here.
{
  const S = 0.5, N = m => m / GEOM.vScale;
  const g = new Float32Array(n * n);
  for(let y = 0; y < n; y++) for(let x = 0; x < n; x++){
    const r = Math.sqrt((x - 64) ** 2 + (y - 64) ** 2);
    let v = S + N(1) - N(0.3 * GEOM.spacingWorld) * Math.max(0, r - 12);        //a 30% cone, top 1 m over the notch
    if(r < 10) v = S - N(6) * (1 - (r / 10) ** 2);                              //crater
    if(x >= 63 && x <= 65 && y < 64 && r >= 9 && r <= 13) v = Math.min(v, S);   //notch north
    g[y * n + x] = v;
  }
  const cells = (minWidthM) => {
    const r = Solve.run({ grid: g, w: n, h: n, geom: GEOM,
                          intents: { lakes: [{ cx: 64, cy: 64, level: S + N(0.5), pours: true, minWidthM }] } });
    const lk = r.bodies.find(b => b.kind === 'lake' && !b.auto);
    return lk ? lk.cells : 0;
  };
  const plain = cells(0), armed = cells(3 * GEOM.spacingWorld);
  assert(armed <= plain + 40, `the arm stays off the flank (${armed} cells with Min Width, ${plain} without)`);
}

//--- 12: a small world pours smaller rivers (WaterSolve.worldScale) --------------------------
//The defaults were tuned on 1-4 km worlds; a 256 m world's islands could not hold the 10-14 m
//rivers they made (checkerboard-islands, 2026-12-16). Below 1 km the lake-outlet defaults scale:
//the weir's crest length by s (so its discharge by s), the floor by s². An author's own value is
//used as given.
{
  assert(Solve.worldScale(256, 256) === 0.25 && Solve.worldScale(1024, 1024) === 1 && Solve.worldScale(4096, 4096) === 1 &&
         Solve.worldScale(64, 64) === 0.25, 'worldScale: 0.25 at 256 m, 1 from 1 km up, floored at 0.25');
  const g = bowl(n, 64, 64, 30, 0.1, 0.05);
  const pour = (geom, params) => {
    const r = Solve.run({ grid: g, w: n, h: n, geom, params,
                          intents: { lakes: [{ cx: 64, cy: 64, level: 0.7, pours: true }] } });
    return (r.bodies.find(b => b.kind === 'lake' && !b.auto) || {}).outletM3s || 0;
  };
  const big = pour(GEOM), small = pour(Object.assign({}, GEOM, { worldScale: 0.25 }));
  assert(big > 0 && Math.abs(small / big - 0.25) < 0.02, `a quarter-scale world pours a quarter of the weir (${big.toFixed(2)} -> ${small.toFixed(2)} m³/s)`);
  const own = pour(Object.assign({}, GEOM, { worldScale: 0.25 }), { weirCrestM: 4 });
  assert(Math.abs(own - big) < 1e-6, `...but a crest length the author set is not scaled (${own.toFixed(2)} m³/s)`);
}

console.log(process.exitCode ? 'check-bodies: FAIL' : 'check-bodies: PASS');
