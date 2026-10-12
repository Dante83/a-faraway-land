//check-versioning — payload.v gates every output change, and v1 is frozen.
//
//A live noise layer saves only its spec, so a shaper change reshapes every saved
//world on reload unless it is versioned. This pins: (1) a missing v IS v1 (same
//grid, same fieldId as before versioning existed), (2) v2's only change so far —
//volcanic calderas digging below the plain — leaves every other type and every
//caldera ≤100% byte-identical, actually digs, and stays continuous, (3) integer
//params are rounded so CPU and GPU loop the same number of times.
const { loadNoiseField, genFull, stats, byteEqual, check, finish } = require('./common.js');

const NF = loadNoiseField();
const V = 220;

check(NF.VERSION >= 2, 'VERSION exported', 'VERSION=' + NF.VERSION);

//(1) missing v ≡ v1, and v1's fieldId has no version suffix.
const base = { type: 'volcanic', seed: 9, params: NF.defaults('volcanic'), resolution: 1024, worldX: 2048, worldZ: 2048 };
check(NF.fieldId(base, V) === NF.fieldId(Object.assign({}, base, { v: 1 }), V), 'fieldId: missing v == v1');
check(NF.fieldId(base, V) !== NF.fieldId(Object.assign({}, base, { v: 2 }), V), 'fieldId: v2 is a different field');
check(byteEqual(genFull(NF, 'volcanic'), genFull(NF, 'volcanic', { version: 1 })), 'generate: missing version == v1');

//(2a) v2 changes nothing but deep calderas.
for(const type of NF.TYPES){
  check(byteEqual(genFull(NF, type, { version: 1 }), genFull(NF, type, { version: 2 })),
    `${type}: v1 == v2 at defaults`);
}
const shallow = Object.assign(NF.defaults('volcanic'), { calderaDepth: 1, calderaRadius: 0.3 });
check(byteEqual(genFull(NF, 'volcanic', { params: shallow, version: 1 }), genFull(NF, 'volcanic', { params: shallow, version: 2 })),
  'volcanic: v1 == v2 for calderaDepth ≤ 100%');

//(2b) deep calderas dig in v2 and deepen with the slider (v1 stays flat-floored).
const deep = d => Object.assign(NF.defaults('volcanic'), { calderaDepth: d, calderaRadius: 0.3 });
const v1min = stats(genFull(NF, 'volcanic', { params: deep(2), version: 1 }), V).min;
const m15 = stats(genFull(NF, 'volcanic', { params: deep(1.5), version: 2 }), V).min;
const m20 = stats(genFull(NF, 'volcanic', { params: deep(2), version: 2 }), V).min;
check(m15 < v1min - 10 && m20 < m15 - 10, 'volcanic v2: caldera depth past 100% digs deeper',
  `v1@200% ${v1min.toFixed(1)}m, v2@150% ${m15.toFixed(1)}m, v2@200% ${m20.toFixed(1)}m`);

//(2c) continuity of the v2 pit fold (the max-from-−∞ fold would jump at a
//neighbour cone's rim). Same two-stage test as check-continuity.
{
  const WORLD = 4096, SUB = 100, EPS = 0.5, LIMIT_M = 4, out = new Float32Array(1);
  const params = Object.assign(NF.defaults('volcanic'), { calderaDepth: 2, calderaRadius: 0.5, density: 0.9, coneRadius: 1.0 });
  const at = (wx, wz) => NF.generate({ type: 'volcanic', seed: 77, params, version: 2, n: WORLD * SUB, worldX: WORLD, worldZ: WORLD,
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
  check(maxResidual < LIMIT_M * 0.6, 'volcanic v2: deep calderas are continuous', `max after 8x refine ${maxResidual.toFixed(2)}m`);
}

//(3) integer params round (CPU `o < 4.5` ran 5 octaves, GPU int(4.5) ran 4).
check(NF.normalize('hills', { octaves: 4.4 }).octaves === 4 && NF.normalize('hills', { octaves: 4.6 }).octaves === 5,
  'octaves rounds to an integer');
check(NF.normalize('canyons', { steps: 3.7 }).steps === 4, 'steps rounds to an integer');

//(4) GOLDENS. Every version's output is a contract with the worlds saved under
//it — these digests must never change. A failure here means a shaper edit
//leaked into an existing version: gate it on a NEW version instead (and add
//its row). v1 was verified byte-identical to the pre-versioning code (77fd93a).
const GOLDEN = {
  1: {"dunes":"a3c05d6b","hills":"e8cafdb7","mountains":"e8b1fbe0","mesas":"e5800ed7","canyons":"d476962d","karst":"91369a91","badlands":"8dc1d487","glacial":"d979a0fb","volcanic":"8f00eb1c","terraces":"48f8f21e","strato":"6dabd266"},
  2: {"dunes":"a3c05d6b","hills":"e8cafdb7","mountains":"e8b1fbe0","mesas":"e5800ed7","canyons":"d476962d","karst":"91369a91","badlands":"8dc1d487","glacial":"d979a0fb","volcanic":"8f00eb1c","terraces":"48f8f21e","strato":"6dabd266"},
  3: {"dunes":"7cf7707a","hills":"5bed04c7","mountains":"df6946f3","mesas":"3a885649","canyons":"b208808c","karst":"a983cd93","badlands":"82bcfb48","glacial":"1e741614","volcanic":"6478be8e","terraces":"551f3259","strato":"57d26267"}
};
function digest(g){
  const b = new Uint8Array(g.buffer);
  let h = 0x811c9dc5;
  for(let i = 0; i < b.length; i++) h = Math.imul(h ^ b[i], 0x01000193) >>> 0;
  return h.toString(16).padStart(8, '0');
}
check(!!GOLDEN[NF.VERSION], 'every version has goldens', 'VERSION=' + NF.VERSION);
for(const v of Object.keys(GOLDEN)){
  const bad = NF.TYPES.filter(t => digest(NF.generate({ type: t, seed: 1024, params: NF.defaults(t), n: 128,
    worldX: 2048, worldZ: 2048, vScale: 220, version: +v })) !== GOLDEN[v][t]);
  check(!bad.length, `v${v} output frozen (all types)`, bad.length ? 'changed: ' + bad.join(', ') : null);
}

//(5) v3 does what its sliders say. 2 m texels, several seeds (one 4 km field
//holds too few mesas/canyons for a tight area estimate).
const G3 = (type, params, seed, n, world) => NF.generate({ type, seed: seed || 5, params: Object.assign(NF.defaults(type), params || {}),
  n: n || 512, worldX: world || 4096, worldZ: world || 4096, vScale: 1, version: 3 });
const frac = (type, params, pred) => {
  let c = 0, t = 0;
  for(const seed of [3, 17, 101, 2024]){ const g = G3(type, params, seed); for(const x of g){ if(pred(x)) c++; t++; } }
  return c / t;
};
for(const pl of [0.2, 0.35, 0.6]){
  const f = frac('mesas', { plateau: pl, roughness: 0 }, x => x >= 30);
  check(Math.abs(f - pl) < 0.07, `mesas v3: Plateau area ${pl * 100}% is that much of the map`, (f * 100).toFixed(1) + '%');
}
for(const w of [0.1, 0.25, 0.45]){
  const f = frac('canyons', { width: w }, x => x < -1);
  check(Math.abs(f - w) < 0.07, `canyons v3: Channel width ${w * 100}% carves about that much`, (f * 100).toFixed(1) + '%');
}
{
  const N = 2048, W = 1024, g = G3('dunes', { warp: 0 }, 3, N, W);
  let m = 0;
  for(let j = 0; j < N; j += 8) for(let i = 1; i < N; i++) m = Math.max(m, Math.abs(g[j * N + i] - g[j * N + i - 1]) / (W / N));
  const deg = Math.atan(m) * 180 / Math.PI;
  check(deg < 36, 'dunes v3: slip faces at the angle of repose (~34°)', deg.toFixed(1) + '°');
}
for(const type of ['volcanic', 'strato']){
  const amp = NF.defaults(type).amplitude;
  const mx = stats(G3(type, {}, 5, 512, 8192), 1).max;
  check(mx > amp * 0.93 && mx < amp * 1.1, `${type} v3: the rim reaches the slider height`, `${mx.toFixed(1)} of ${amp} m`);
}
{
  const amp = NF.defaults('terraces').amplitude, st = NF.defaults('terraces').step;
  const s = stats(G3('terraces'), 1);
  check(s.max - s.min > amp - st - 1, 'terraces v3: Relief is the real span (to within a step)', `${(s.max - s.min).toFixed(1)} of ${amp} m`);
}
{
  const small = Object.assign(NF.defaults('volcanic'), { coneRadius: 0.1 });
  const mx = stats(G3('volcanic', small, 5, 512, 8192), 1).max;
  check(mx > NF.defaults('volcanic').amplitude * 0.9, 'volcanic v3: a small cone keeps its caldera inside it', mx.toFixed(1) + ' m');
}

finish();
