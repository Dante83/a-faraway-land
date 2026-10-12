//check-sliders — every noise slider does what its label says.
//
//The % sliders are map fractions resolved through measured quantile tables
//(make-quantiles.js), the height sliders are the heights you get, dunes stand
//at the angle of repose, calderas can dig below the plain, and count params
//are integers (CPU `o < 4.5` runs 5 octaves, GPU int(4.5) runs 4).
const { loadNoiseField, stats, check, finish } = require('./common.js');

const NF = loadNoiseField();
const V = 220;

//2 m texels, several seeds (one 4 km field holds too few mesas/canyons for a
//tight area estimate).
const G3 = (type, params, seed, n, world) => NF.generate({ type, seed: seed || 5, params: Object.assign(NF.defaults(type), params || {}),
  n: n || 512, worldX: world || 4096, worldZ: world || 4096, vScale: 1 });
const frac = (type, params, pred) => {
  let c = 0, t = 0;
  for(const seed of [3, 17, 101, 2024]){ const g = G3(type, params, seed); for(const x of g){ if(pred(x)) c++; t++; } }
  return c / t;
};
for(const pl of [0.2, 0.35, 0.6]){
  const f = frac('mesas', { plateau: pl, roughness: 0 }, x => x >= 30);
  check(Math.abs(f - pl) < 0.07, `mesas: Plateau area ${pl * 100}% is that much of the map`, (f * 100).toFixed(1) + '%');
}
for(const w of [0.1, 0.25, 0.45]){
  const f = frac('canyons', { width: w }, x => x < -1);
  check(Math.abs(f - w) < 0.07, `canyons: Channel width ${w * 100}% carves about that much`, (f * 100).toFixed(1) + '%');
}
{
  const N = 2048, W = 1024, g = G3('dunes', { warp: 0 }, 3, N, W);
  let m = 0;
  for(let j = 0; j < N; j += 8) for(let i = 1; i < N; i++) m = Math.max(m, Math.abs(g[j * N + i] - g[j * N + i - 1]) / (W / N));
  const deg = Math.atan(m) * 180 / Math.PI;
  check(deg < 36, 'dunes: slip faces at the angle of repose (~34°)', deg.toFixed(1) + '°');
}
for(const type of ['volcanic', 'strato']){
  const amp = NF.defaults(type).amplitude;
  const mx = stats(G3(type, {}, 5, 512, 8192), 1).max;
  check(mx > amp * 0.93 && mx < amp * 1.1, `${type}: the rim reaches the slider height`, `${mx.toFixed(1)} of ${amp} m`);
}
{
  const amp = NF.defaults('terraces').amplitude, st = NF.defaults('terraces').step;
  const s = stats(G3('terraces'), 1);
  check(s.max - s.min > amp - st - 1, 'terraces: Relief is the real span (to within a step)', `${(s.max - s.min).toFixed(1)} of ${amp} m`);
}
{
  const small = Object.assign(NF.defaults('volcanic'), { coneRadius: 0.1 });
  const mx = stats(G3('volcanic', small, 5, 512, 8192), 1).max;
  check(mx > NF.defaults('volcanic').amplitude * 0.9, 'volcanic: a small cone keeps its caldera inside it', mx.toFixed(1) + ' m');
}

//Deep calderas dig below the plain, deeper with the slider, and stay continuous
//(a single max-fold from −∞ would jump at a neighbour cone's ~0 rim).
{
  const deep = d => ({ calderaDepth: d, calderaRadius: 0.5 });
  const m10 = stats(G3('volcanic', deep(1), 5, 512, 8192), 1).min;
  const m15 = stats(G3('volcanic', deep(1.5), 5, 512, 8192), 1).min;
  const m20 = stats(G3('volcanic', deep(2), 5, 512, 8192), 1).min;
  check(m15 < m10 - 10 && m20 < m15 - 10, 'volcanic: caldera depth past 100% digs deeper',
    `100% ${m10.toFixed(1)}m, 150% ${m15.toFixed(1)}m, 200% ${m20.toFixed(1)}m`);

  const WORLD = 4096, SUB = 100, EPS = 0.5, LIMIT_M = 4, out = new Float32Array(1);
  const params = Object.assign(NF.defaults('volcanic'), { calderaDepth: 2, calderaRadius: 0.5, density: 0.9, coneRadius: 1.0 });
  const at = (wx, wz) => NF.generate({ type: 'volcanic', seed: 77, params, n: WORLD * SUB, worldX: WORLD, worldZ: WORLD,
                                       vScale: V, x0: Math.round(wx * SUB), y0: Math.round(wz * SUB), w: 1, h: 1, out })[0];
  let st = 4242;
  const rng = () => (st = (Math.imul(st, 1103515245) + 12345) >>> 0) / 0xFFFFFFFF;
  let maxResidual = 0;
  for(let i = 0; i < 6000; i++){
    const wx = rng() * (WORLD - 8) + 4, wz = rng() * (WORLD - 8) + 4, ang = rng() * Math.PI * 2;
    const cx = Math.cos(ang), cz = Math.sin(ang);
    if(Math.abs(at(wx, wz) - at(wx + cx * EPS, wz + cz * EPS)) * V <= LIMIT_M) continue;
    for(let s = 0; s < 8; s++){
      const d = Math.abs(at(wx + cx * EPS * s / 8, wz + cz * EPS * s / 8) - at(wx + cx * EPS * (s + 1) / 8, wz + cz * EPS * (s + 1) / 8)) * V;
      if(d > maxResidual) maxResidual = d;
    }
  }
  check(maxResidual < LIMIT_M * 0.6, 'volcanic: deep calderas are continuous', `max after 8x refine ${maxResidual.toFixed(2)}m`);
}

check(NF.normalize('hills', { octaves: 4.4 }).octaves === 4 && NF.normalize('hills', { octaves: 4.6 }).octaves === 5,
  'octaves rounds to an integer');
check(NF.normalize('canyons', { steps: 3.7 }).steps === 4, 'steps rounds to an integer');

finish();
