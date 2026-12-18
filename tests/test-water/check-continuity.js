//check-continuity.js — a river is ONE piece of water from its source to the sea (Dante, 2026-12-17:
//"so that way the water doesn't vanish into nothing"). Each case is a break checkerboard-islands had:
//a dam between a spring's hollow and its creek, a shelf between a fall's foot and the sea, water laid
//in a notch the terrain does not have, a wall of lake beside a thin creek. Run-outs are checked on a
//river that SPLITS too: each arm has its own mouth.
const { loadEngine, assert } = require('./common.js');
const Solve = loadEngine();

const n = 160, sp = 0.5, vS = 320, geom = { spacingWorld: sp, vScale: vS, worldScale: 0.25 };
const N = m => (m + 64) / vS, M = v => v * vS - 64;
const grid = f => { const g = new Float32Array(n * n); for(let y = 0; y < n; y++) for(let x = 0; x < n; x++) g[y * n + x] = N(f(x * sp, y * sp)); return g; };
//Solve, carve, and solve again on the carved ground, as the editor does.
function build(g, intents, params){
  const P = Object.assign({ routeWander: 0 }, params);
  const r1 = Solve.run({ grid: g, w: n, h: n, geom, intents, params: P });
  const c = Solve.carveChannels({ grid: g, w: n, h: n, geom, params: P, solve: r1, sources: intents.sources });
  const g2 = new Float32Array(n * n); for(let i = 0; i < n * n; i++) g2[i] = g[i] + c.delta[i];
  const r2 = Solve.run({ grid: g2, w: n, h: n, geom, intents, params: P, fallSites: c.fallSites, spillForks: c.spillForks });
  return { r1, c, g2, r2 };
}
//The flow path from a cell to the sea: [{i, g, lvl, d}] in metres.
function follow(R, cx, cy){
  const out = []; let i = cy * n + cx;
  for(let k = 0; i >= 0 && k < 4 * n; k++){
    const b = R.r2.body[i];
    if(b >= 0 && R.r2.bodies[b].kind === 'ocean') break;
    out.push({ i, x: i % n, y: (i / n) | 0, g: M(R.g2[i]), lvl: M(R.r2.level[i]), d: R.r2.depth[i] });
    i = R.r2.down[i];
  }
  return out;
}

//--- 1. a spring in a hollow: no dam between it and its creek -----------------------------------------
{
  //a 0.9 m hollow round the source, its rim cut by a creek that goes over a 3 m edge 8 m on
  const f = (x, y) => {
    const slope = y < 50 ? 8 - 0.02 * y : (y < 52 ? 7 - 1.6 * (y - 50) : 3.8 - 0.22 * (y - 52));
    const r = Math.hypot(x - 40, y - 36);
    return slope + 0.12 * Math.abs(x - 40) - (r < 6 ? 0.9 * (1 - r * r / 36) : 0);
  };
  const intents = { seaLevel: N(0), sources: [{ cx: 80, cy: 72, discharge: 0.78 }] };
  const dam = R => { const p = follow(R, 80, 72).filter(q => q.y <= 98); let rise = 0, lo = Infinity; p.forEach(q => { lo = Math.min(lo, q.g); rise = Math.max(rise, q.g - lo); }); return { rise, thin: Math.min(...p.map(q => q.d)), p }; };
  const on = dam(build(grid(f), intents)), off = dam(build(grid(f), intents, { carvePondLeadM: 0 }));
  assert(off.rise > on.rise + 0.1, `(control) without the cut the hollow's floor dams the creek (${(100 * off.rise).toFixed(0)} cm, with it ${(100 * on.rise).toFixed(0)} cm)`);
  assert(on.rise < 0.3 && on.thin > 0.1, `the spring runs into its creek: bed rises at most ${(100 * on.rise).toFixed(0)} cm, never shallower than ${(100 * on.thin).toFixed(0)} cm`);
}

//--- 2. a fall near the sea runs out to it in one even channel; 3. so does each arm of a split --------
const cliffY = 44, coast = (y) => y < cliffY ? 6 - 0.02 * y : (y < cliffY + 1 ? 5.1 - 3.6 * (y - cliffY) : (y < 51 ? 1.5 : 1.5 - 0.8 * (y - 51)));
const steepest = R => (path) => {
  //metres of drop over 1.5 m along the path, past the last fall's pool
  const lip = path.map(q => R.c.fallSites.some(s => Math.hypot(s.x - q.x, s.y - q.y) * sp < s.landing + s.pool.radius + 0.5)).lastIndexOf(true);
  const p = path.slice(lip + 1); let s = 0;
  for(let k = 3; k < p.length; k++) s = Math.max(s, (p[k - 3].lvl - p[k].lvl) / (3 * sp));
  return { s, p };
};
{
  //(a shelf 1.9 m up, 7 m wide, then a descent to the sea at 22°, short of a fall)
  const shelf = y => y < cliffY ? 6 - 0.02 * y : (y < cliffY + 1 ? 5.1 - 3.2 * (y - cliffY) : (y < 52 ? 1.9 : 1.9 - 0.4 * (y - 52)));
  const f = (x, y) => shelf(y) + (y < cliffY ? 0.25 : 0.1) * Math.abs(x - 40);
  const intents = { seaLevel: N(0), sources: [{ cx: 80, cy: 20, discharge: 1.5 }] };
  const R = build(grid(f), intents), O = build(grid(f), intents, { carveRunoutM: 0 });
  const a = steepest(R)(follow(R, 80, 20)), b = steepest(O)(follow(O, 80, 20));
  assert(R.c.stats.runoutCells > 0 && R.c.fallSites.length === 1 && R.c.fallSites[0].drop > O.c.fallSites[0].drop + 0.5,
         `one fall takes the whole drop (${R.c.fallSites[0].drop.toFixed(1)} m, ${O.c.fallSites[0].drop.toFixed(1)} m before a second descent)`);
  assert(a.s < 0.2 && b.s > a.s && a.p.every(q => q.d > 0.05), `...and runs on to the sea at most ${(100 * a.s).toFixed(0)}% steep (${(100 * b.s).toFixed(0)}% over the old shelf), wet all the way`);
}
{
  //one creek down to y = 16, then two arms 24 m apart, each over the cliff to its own mouth
  const arm = y => y < 16 ? 0 : Math.min(12, y - 16);
  const f = (x, y) => coast(y) + (y < cliffY ? 0.25 : 0.1) * Math.min(Math.abs(x - 40 - arm(y)), Math.abs(x - 40 + arm(y)));
  const intents = { seaLevel: N(0), sources: [{ cx: 80, cy: 12, discharge: 3 }] };
  const R = build(grid(f), intents);
  const row = y => { const s = []; for(let x = 0; x < n; x++){ const i = y * n + x; if(R.r2.depth[i] > 0.05 && R.r2.body[i] < 0) s.push(x * sp); } return s; };
  const arms = [70, 96].map(y => { const s = row(y); return [s.filter(x => x < 36).length, s.filter(x => x > 44).length]; });
  assert(arms.every(a => a[0] > 0 && a[1] > 0), `a river that splits keeps both arms, above the falls and on the way to the sea (wet cells left/right ${JSON.stringify(arms)})`);
  const sites = R.c.fallSites, left = sites.filter(s => s.x * sp < 40), right = sites.filter(s => s.x * sp > 40);
  assert(left.length === 1 && right.length === 1, `...with one fall on each (${left.length} / ${right.length})`);
  for(const s of [left[0], right[0]]) if(s){
    const q = steepest(R)(follow(R, Math.round(s.x - 3 * s.fx), Math.round(s.y - 3 * s.fy)));
    assert(q.p.length > 2 && q.s < 0.2 && q.p.every(k => k.d > 0.05), `...each running on to its own mouth, at most ${(100 * q.s).toFixed(0)}% steep, wet all the way`);
  }
}

//--- 4. a breached dam is water over the REAL ground --------------------------------------------------
{
  const f = (x, y) => 12 - 0.1 * y + 0.3 * Math.abs(x - 40) + (Math.abs(y - 40) < 1.5 ? 0.45 : 0);    //a bump across the creek
  const g = grid(f);
  const r = Solve.run({ grid: g, w: n, h: n, geom, intents: { seaLevel: N(0), sources: [{ cx: 80, cy: 20, discharge: 0.8 }] }, params: { routeWander: 0 } });
  let worst = Infinity; for(let y = 30; y < 110; y++){ const i = y * n + 80; worst = Math.min(worst, r.level[i] < 0 ? -1 : M(r.level[i]) - M(g[i])); }
  assert(r.stats.damsBreached > 0 && worst > 0.1, `the creek stands at least ${(100 * worst).toFixed(0)} cm over the ground that ships, the bump included (${r.stats.damsBreached} breached)`);
  let off = 0; for(let i = 0; i < n * n; i++) if(r.depth[i] > 0) off = Math.max(off, Math.abs(r.depth[i] - (r.level[i] - g[i]) * vS));
  assert(off < 1e-2, `...and every depth is measured from that ground (${(100 * off).toFixed(1)} cm off at most)`);
}

//--- 5. a lake over its rim comes down to its creek as a tongue ---------------------------------------
{
  const f = (x, y) => { const r = Math.hypot(x - 40, y - 24); if(r < 8) return 5; const rim = 6 + (y > 24 && Math.abs(x - 40) < 3 ? 0 : 3); return r < 10 ? rim : 6 - 0.12 * Math.max(0, y - 34) + 0.3 * Math.abs(x - 40); };
  const intents = { seaLevel: N(-10), lakes: [{ cx: 80, cy: 48, level: N(6.9), pours: true, region: null }] };
  const step = P => { const r = Solve.run({ grid: grid(f), w: n, h: n, geom, intents, params: Object.assign({ routeWander: 0 }, P) });
    let i = 48 * n + 80, w = 0, seen = false; for(let y = 48; y < 90; y++){ const a = y * n + 80, b = a + n; if(r.depth[a] > 0 && r.depth[b] > 0) w = Math.max(w, M(r.level[a]) - M(r.level[b])); else if(y < 85) seen = true; } return { w, gap: seen }; };
  const on = step({}), off = step({ lakeTongueSlope: 0 });
  assert(off.w > 0.4, `(control) without it the lake ends in a ${(100 * off.w).toFixed(0)} cm step of water`);
  assert(on.w <= 0.29 && !on.gap, `the lake comes down to its creek by at most ${(100 * on.w).toFixed(0)} cm a cell (0.5 m), with no gap`);
}
console.log(process.exitCode ? 'check-continuity: FAIL' : 'check-continuity: all ok');
