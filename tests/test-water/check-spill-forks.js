//check-spill-forks.js — a pond that would also pour over a second notch splits its flow
//(WaterSolve _spillForks, Dante 2026-10-25: "ask if both paths would fill if the water raised up").
//
//A creek runs south into a basin on a plateau. The basin's main notch faces south, a second notch
//faces west a metre higher, each down its own valley to the sea. D8 alone pours the whole creek
//south; raised spillForkRiseM (2 m), the pond reaches the west notch too and splits by weir.
const { loadEngine, assert } = require('./common');

const Solve = loadEngine();
const n = 200, GEOM = { spacingWorld: 1, vScale: 100 };
const N = m => (m + 50) / 100;
const Q0 = 4;

//alt: { sillM, mouthX } — the west notch's height above the main one, and where its valley meets
//the sea (x on the south shore; null = it runs west to the west shore).
function world(alt){
  const g = new Float32Array(n * n);
  for(let y = 0; y < n; y++) for(let x = 0; x < n; x++){
    let m = 20;
    const r = Math.hypot(x - 100, y - 100);
    if(r < 15) m = Math.min(m, 10 + 4 * (r / 15) ** 2);                          //the basin, rim 14
    if(Math.abs(x - 100) <= 2 && y < 100) m = Math.min(m, 19 - 4 * (y / 100));     //the creek in from the north
    if(Math.abs(x - 100) <= 2 && y >= 112) m = Math.min(m, y <= 117 ? 14 : 14 - 19 * ((y - 117) / 82));   //main notch 14 → the south shore
    if(alt){
      const sill = 14 + alt.sillM;
      if(alt.mouthX == null){
        if(Math.abs(y - 100) <= 2 && x <= 88) m = Math.min(m, x >= 83 ? sill : sill - (sill + 5) * ((83 - x) / 83));   //west valley → the west shore
      } else {
        //a valley that turns south from the west notch and meets the same shore at alt.mouthX
        if(Math.abs(y - 100) <= 2 && x <= 88 && x >= alt.mouthX - 2) m = Math.min(m, x >= 83 ? sill : sill - 0.5 * ((83 - x) / 83));
        if(Math.abs(x - alt.mouthX) <= 2 && y >= 100) m = Math.min(m, sill - 0.5 - (sill + 4.5) * ((y - 100) / 99));
      }
    }
    g[y * n + x] = N(m);
  }
  return g;
}
const intents = () => ({ seaLevel: N(0), sources: [{ cx: 100, cy: 6, discharge: Q0 }] });
const qAt = (res, x0, x1, y0, y1) => { let q = 0; for(let y = y0; y <= y1; y++) for(let x = x0; x <= x1; x++) q = Math.max(q, res.discharge[y * n + x]); return q; };
const south = res => qAt(res, 96, 104, 150, 160);
const west = res => qAt(res, 30, 40, 96, 104);

//--- 1: the pond splits, by weir ---------------------------------------------------------------
{
  const g = world({ sillM: 1 });
  const off = Solve.run({ grid: g, w: n, h: n, geom: GEOM, intents: intents(), params: { spillForkRiseM: 0 } });
  assert(west(off) < 0.05 && south(off) > 0.9 * Q0, `(control) without spill forks the pond pours south only (${south(off).toFixed(2)} / ${west(off).toFixed(2)} m³/s)`);
  const r1 = Solve.run({ grid: g, w: n, h: n, geom: GEOM, intents: intents() });
  const want = 1 / (Math.pow(2, 1.5) + 1);                     //head 1 m against the main notch's 2 m
  const f = r1.spillForks || [];
  assert(f.length === 1, `one fork found (${f.length})`);
  assert(f.length && Math.abs(f[0].share - want) < 0.03, `its share is the weir's: ${f.length ? f[0].share.toFixed(3) : '-'} vs ${want.toFixed(3)}`);
  assert(west(r1) > 0.8 * want * Q0 && south(r1) > 0.8 * (1 - want) * Q0,
         `both valleys run: south ${south(r1).toFixed(2)}, west ${west(r1).toFixed(2)} m³/s`);

  //--- 2: carved and solved again, the fork is replayed and both ways still run ----------------
  const c = Solve.carveChannels({ grid: g, w: n, h: n, geom: GEOM, solve: r1 });
  assert(c.spillForks && c.spillForks.length === 1, 'the carve hands the fork on');
  const carved = g.map((v, i) => Math.min(1, Math.max(0, v + c.delta[i])));
  const notch = 100 * n + 84;
  assert(carved[notch] < g[notch] - 0.5 / GEOM.vScale, `the west notch is cut down (${((g[notch] - carved[notch]) * GEOM.vScale).toFixed(2)} m)`);
  const r2 = Solve.run({ grid: carved, w: n, h: n, geom: GEOM, intents: intents(), spillForks: c.spillForks });
  assert((r2.spillForks || []).length === 1, 'the re-solve replays it');
  assert(west(r2) > 0.8 * want * Q0 && south(r2) > 0.8 * (1 - want) * Q0,
         `...and both valleys still run: south ${south(r2).toFixed(2)}, west ${west(r2).toFixed(2)} m³/s`);
  //no climbing water at the notch: the fork's surface never stands above the pond's by more than a step
  let worst = 0;
  for(let x = 80; x <= 99; x++){ const i = 100 * n + x; if(r2.depth[i] > 0.03 && r2.body[i] < 0) worst = Math.max(worst, (r2.level[i] - c.spillForks[0].level) * GEOM.vScale); }
  assert(worst < 0.6, `the fork leaves the pond without climbing (${worst.toFixed(2)} m over the pond)`);
  //the main notch cut lower still drains the pond away from the fork's path: the fork is led
  //to it from the pond's edge, not sent across dry ground (sunken-shores 584,777)
  const drained = carved.slice();
  for(let y = 112; y < n; y++) for(let x = 98; x <= 102; x++) drained[y * n + x] -= 2.5 / GEOM.vScale;
  const r3 = Solve.run({ grid: drained, w: n, h: n, geom: GEOM, intents: intents(), spillForks: c.spillForks });
  let gap = 0, seenPond = false;
  for(let x = 99; x >= 80; x--){
    const i = 100 * n + x, wet = r3.depth[i] > 0.005;
    if(r3.body[i] >= 0 || wet){ seenPond = true; continue; }
    if(seenPond) gap++;
  }
  assert(west(r3) > 0.5 * want * Q0 && gap === 0, `...and with the pond drained below its path the fork still leaves its edge (west ${west(r3).toFixed(2)} m³/s, ${gap} dry cells between)`);
  //a re-solve told there are no forks keeps to one way (Compile on a world carved before forks)
  const none = Solve.run({ grid: g, w: n, h: n, geom: GEOM, intents: intents(), spillForks: [] });
  assert((none.spillForks || []).length === 0 && west(none) < 0.05, 'spillForks: [] finds none of its own');
}

//--- 3: a notch past the rise stays dry ---------------------------------------------------------
{
  const r = Solve.run({ grid: world({ sillM: 2.5 }), w: n, h: n, geom: GEOM, intents: intents() });
  assert((r.spillForks || []).length === 0 && west(r) < 0.05, `a notch 2.5 m up does not fork (${(r.spillForks || []).length})`);
}

//--- 4: two mouths on the same shore close together are one outlet ------------------------------
{
  const r = Solve.run({ grid: world({ sillM: 1, mouthX: 80 }), w: n, h: n, geom: GEOM, intents: intents() });
  assert((r.spillForks || []).length === 0, `a second way meeting the sea 20 m from the first does not fork (${(r.spillForks || []).length})`);
  const far = Solve.run({ grid: world({ sillM: 1, mouthX: 20 }), w: n, h: n, geom: GEOM, intents: intents() });
  assert((far.spillForks || []).length === 1, `...80 m from it, it does (${(far.spillForks || []).length})`);
}

console.log(process.exitCode ? 'check-spill-forks: FAIL' : 'check-spill-forks: PASS');
