//check-continuity — no archetype may contain a JUMP discontinuity.
//
//The bug class this guards: the first volcanic shaper evaluated cones from the
//NEAREST worley cell only, so crossing a Voronoi boundary between a selected and
//an unselected cell snapped the height mid-slope — sharp straight cliffs across
//the field (Dante's screenshot). The fix is point-scatter accumulation (every
//feature ends at its own radius), and this check keeps it fixed for every type:
//sample many random 0.5 m steps; a legitimate slope moves ≤ a few meters over
//half a meter (steepest legit case: karst dome feet ≈ 1.5 m, canyon strata
//risers ≈ 2 m), while a discontinuity moves the full feature height regardless
//of step size. Threshold 4 m.
const { loadNoiseField, check, finish } = require('./common.js');

const NF = loadNoiseField();

//Deterministic point sequence (no Math.random — reruns must agree).
let rngState = 12345;
function rng(){
  rngState = (Math.imul(rngState, 1103515245) + 12345) >>> 0;
  return rngState / 0xFFFFFFFF;
}

const WORLD = 4096, VSCALE = 220, EPS = 0.5, N = 6000, LIMIT_M = 4;
//Positions are evaluated through generate() with a 1×1 region (the same code
//path the grids use), on a virtual grid 100× finer than 1 m so the region's
//texel-centre quantization (±5 mm) is negligible against the 0.5 m step.
const SUB = 100;

//v1 (every pre-versioning layer) and the current version — v3's texel-aware
//octaves see a 1 cm virtual texel here, i.e. the most detail they ever add.
for(const version of [1, NF.VERSION])
for(const type of NF.TYPES){
  const params = NF.defaults(type);
  const out = new Float32Array(1);
  const at = (wx, wz) => NF.generate({ type, seed: 77, params, n: WORLD * SUB, worldX: WORLD, worldZ: WORLD,
                                       vScale: VSCALE, version, x0: Math.round(wx * SUB), y0: Math.round(wz * SUB), w: 1, h: 1, out })[0];
  //Two-stage: any step moving > LIMIT_M is either a legitimately steep wall
  //(slot-canyon strata approach vertical — the move SHRINKS with the step) or a
  //true discontinuity (the move persists as the step shrinks 8×). Only the
  //latter fails.
  let maxJump = 0, maxResidual = 0;
  for(let i = 0; i < N; i++){
    const wx = rng() * (WORLD - 8) + 4, wz = rng() * (WORLD - 8) + 4;
    const ang = rng() * Math.PI * 2;
    const cx = Math.cos(ang), cz = Math.sin(ang);
    const a = at(wx, wz);
    const b = at(wx + cx * EPS, wz + cz * EPS);
    const d = Math.abs(a - b) * VSCALE;
    if(d > maxJump) maxJump = d;
    if(d > LIMIT_M){
      //Refine: bisect to the steepest 1/8 segment; a slope's move scales down
      //~8×, a jump's doesn't. Walk the 8 sub-segments and take the largest.
      let worst = 0;
      for(let s2 = 0; s2 < 8; s2++){
        const f0 = s2 / 8, f1 = (s2 + 1) / 8;
        const va = at(wx + cx * EPS * f0, wz + cz * EPS * f0);
        const vb = at(wx + cx * EPS * f1, wz + cz * EPS * f1);
        const dd = Math.abs(va - vb) * VSCALE;
        if(dd > worst) worst = dd;
      }
      if(worst > maxResidual) maxResidual = worst;
    }
  }
  check(maxResidual < LIMIT_M * 0.6,
    `v${version} ${type}: continuous (steep is fine, jumps are not)`,
    `max step ${maxJump.toFixed(2)}m, max after 8x refine ${maxResidual.toFixed(2)}m`);
}

finish();
