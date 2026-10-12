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

finish();
