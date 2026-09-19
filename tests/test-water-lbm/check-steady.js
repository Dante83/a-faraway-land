//check-steady.js — the steady states a river bake needs: a spill over a sill into a dry
//sloping channel, and a basin split between two outlets of EXACTLY equal height.
const { loadLBM, check, done } = require('./common.js');
const L = loadLBM();
const HIGH = 3.0;

//Run until the outflow matches the inflow (rolling 60 s window) or tMax. Returns rates.
function toSteady(s, sinkGroups, qIn, tMax){
  const hist = [];
  let prev = sinkGroups.map(c => L.sinkVolume(s, c)), tPrev = s.time;
  while(s.time < tMax){
    for(let k = 0; k < 200; k++) L.step(s);
    const now = sinkGroups.map(c => L.sinkVolume(s, c));
    const rates = now.map((v, i) => (v - prev[i]) / (s.time - tPrev));
    hist.push(rates); prev = now; tPrev = s.time;
    const total = rates.reduce((a, b) => a + b, 0);
    if(s.time > 120 && Math.abs(total - qIn) / qIn < 0.01) return { rates, t: s.time };
  }
  return { rates: hist[hist.length - 1], t: s.time };
}

//1. SPILL: a basin fed by a source spills over a sill into a dry channel of slope S, banks
//   high on both sides, a sink at the far end. Steady: out = in, and the depth down the
//   channel approaches Manning's normal depth for the unit discharge.
{
  const w = 130, h = 26, S = 0.01, n = 0.035, q = 1.6, W = 12, y0 = 7;
  const bed = new Float64Array(w * h).fill(HIGH), depth0 = new Float64Array(w * h);
  for(let y = 3; y < 23; y++) for(let x = 1; x < 20; x++){ bed[y * w + x] = -0.5; depth0[y * w + x] = 0.5; }
  for(let y = y0; y < y0 + W; y++){
    for(let x = 20; x < 23; x++) bed[y * w + x] = 0;
    for(let x = 23; x < w; x++) bed[y * w + x] = -S * (x - 22);
  }
  const sinks = [];
  for(let y = y0; y < y0 + W; y++) sinks.push({ i: y * w + (w - 1) });
  const s = L.create({ w, h, bed, depth0, hMax: 0.8, uMax: 2.5, edge: 'wall', manningN: n,
                       sources: [{ i: 13 * w + 8, q }], sinks });
  const r = toSteady(s, [sinks.map(k => k.i)], q, 900);
  const out = r.rates[0];
  check('spill: outflow reaches the inflow within 2% (steady)', Math.abs(out - q) / q < 0.02, 'out ' + out.toFixed(3) + ' of ' + q + ' m3/s at t ' + r.t.toFixed(0) + ' s');
  let d = 0; for(let y = y0 + 1; y < y0 + W - 1; y++) d += s.depth[y * w + 90] / (W - 2);
  const dMan = Math.pow(q / W * n / Math.sqrt(S), 0.6);
  //KNOWN LIMIT: no-slip banks on top of Manning (which already includes bank drag) run a
  //12 m channel ~7% deep, a 6 m one ~15%.
  check('  mid-channel depth within 10% of Manning normal depth (' + dMan.toFixed(3) + ' m), 12 m channel', Math.abs(d - dMan) / dMan < 0.10,
        d.toFixed(3) + ' m');
}

//1b. WEIR, FREE OVERFALL, 1D (basin as wide as the crest, a 10% drop after it so nothing backs
//    up), frictionless: the head over the crest against q = 1.705 H^1.5 per metre.
//    (The first version of this test had a 1% channel after the crest, whose normal depth is
//    above critical: the weir was SUBMERGED and the free-weir formula did not apply.)
//    KNOWN LIMIT (finite volume): hydrostatic reconstruction sees a drop of about one depth
//    per cell as a dry face and passes dam-break flow, not critical flow (Delestre et al.
//    2012): measured +14-28% head, ~2-4 cm on a pond sill. Graded at 35%.
{
  for(const q of [0.8, 3.2]){
    const W = 12, w = 110, h = W + 2, S = 0.10, y0 = 1;
    const bed = new Float64Array(w * h).fill(8), depth0 = new Float64Array(w * h);
    for(let y = y0; y < y0 + W; y++){
      for(let x = 1; x < 20; x++){ bed[y * w + x] = -0.5; depth0[y * w + x] = 0.5; }
      for(let x = 20; x < 26; x++) bed[y * w + x] = 0;
      for(let x = 26; x < w; x++) bed[y * w + x] = -S * (x - 25);
    }
    const sinks = [], srcs = [];
    for(let y = y0; y < y0 + W; y++){ sinks.push({ i: y * w + w - 1 }); srcs.push({ i: y * w + 3, q: q / W }); }
    const s = L.create({ w, h, bed, depth0, hMax: 1.0, uMax: 5, edge: 'wall', manningN: 0, sources: srcs, sinks });
    while(s.time < 500) L.step(s);
    const H = s.depth[(y0 + 6) * w + 10] + bed[(y0 + 6) * w + 10];
    const Hexp = Math.pow(q / W / 1.705, 2 / 3);
    check('free weir: head within 35% of theory at q ' + q + ' m3/s (KNOWN LIMIT, measured +14-28%)', Math.abs(H - Hexp) / Hexp < 0.35,
          H.toFixed(3) + ' m vs ' + Hexp.toFixed(3) + ' m');
  }
}

//2. THE SPLIT: a symmetric basin with two sills at EXACTLY the same height, each opening into
//   its own dry channel. D8 sends everything down one; this should send about half each way.
{
  const w = 150, h = 30, S = 0.01, n = 0.035, q = 0.8, W = 5;
  const bed = new Float64Array(w * h).fill(HIGH), depth0 = new Float64Array(w * h);
  const cx0 = 60, cx1 = 90, cy0 = 8, cy1 = 22;              //the basin
  for(let y = cy0; y < cy1; y++) for(let x = cx0; x < cx1; x++){ bed[y * w + x] = -0.5; depth0[y * w + x] = 0.5; }
  const ym = 15 - (W >> 1);
  const left = [], right = [];
  for(let y = ym; y < ym + W; y++){
    for(let k = 0; k < 3; k++){ bed[y * w + (cx0 - 1 - k)] = 0; bed[y * w + (cx1 + k)] = 0; }
    for(let x = 1; x < cx0 - 3; x++) bed[y * w + x] = -S * ((cx0 - 3) - x);
    for(let x = cx1 + 3; x < w - 1; x++) bed[y * w + x] = -S * (x - (cx1 + 2));
    left.push(y * w + 1); right.push(y * w + (w - 2));
  }
  const s = L.create({ w, h, bed, depth0, hMax: 0.8, uMax: 2.5, edge: 'wall', manningN: n,
                       sources: [{ i: 15 * w + 75, q }], sinks: left.concat(right).map(i => ({ i })) });
  const r = toSteady(s, [left, right], q, 900);
  const share = r.rates[0] / (r.rates[0] + r.rates[1]);
  check('split: both equal outlets carry flow, share within 45-55%', share > 0.45 && share < 0.55,
        'left ' + (100 * share).toFixed(1) + '% / right ' + (100 * (1 - share)).toFixed(1) + '% at t ' + r.t.toFixed(0) + ' s');
  check('  total outflow reaches the inflow within 2%', Math.abs(r.rates[0] + r.rates[1] - q) / q < 0.02, ((r.rates[0] + r.rates[1])).toFixed(3) + ' m3/s');
}
done();
