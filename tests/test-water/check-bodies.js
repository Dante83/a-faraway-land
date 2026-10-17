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
                          intents: { lakes: [{ cx: 64, cy: 64, level: 0.7 }] } });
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
                            intents: { lakes: [{ cx: 64, cy: 64, level }] } });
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
                          intents: { lakes: [{ cx: 64, cy: 64, level: 0.9 }] } });   //way over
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
                          intents: { lakes: [{ cx: 64, cy: 55, level: 0.52, region }] } });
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

console.log(process.exitCode ? 'check-bodies: FAIL' : 'check-bodies: PASS');
