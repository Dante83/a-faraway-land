//check-seam-slope — slope/curvature masks must AGREE at a tile seam.
//
//Two edge-aligned tiles share a boundary texel (A's last column IS B's first). Each used to take
//a one-sided gradient there, so a slope-gated mask (rock on cliffs) came out different on the
//two sides of every seam, which vertex displacement turned into a visible step. With
//geom.nbr the border taps read the adjacent tile and both sides take the same central difference.
//
//Run: node tests/test-masks/check-seam-slope.js

const H = require('./common.js');
const ALand = H.loadALand(['src/js/runtime/layers/LayerMask.js']);
const LM = ALand.runtime.layers.LayerMask;

const W = 33, HT = 33, SP = 1;
//One continuous surface, cut into two tiles that share column 32 of A / column 0 of B.
const GW = 2 * (W - 1) + 1;
let surf = (gx, gz) => 0.001 * gx * gx + 0.0004 * gz + 0.01 * Math.sin(gx * 0.5);
const tile = (x0) => { const a = new Float32Array(W * HT); for(let z = 0; z < HT; z++) for(let x = 0; x < W; x++) a[z * W + x] = surf(x0 + x, z); return a; };
let A, B;
let VS = 100;
const geom = (nbr) => ({ width: W, height: HT, spacingWorld: SP, vScale: VS, nbr });

for(const type of ['slope', 'curvature']){
  //keep curvature inside its band so the control is not saturated, and convex everywhere so it is non-zero
  VS = type === 'slope' ? 100 : 8;
  if(type === 'curvature') surf = (gx, gz) => 0.003 * gx * gx + 0.002 * gz * gz;
  A = tile(0); B = tile(W - 1);
  const spec = { type, min: type === 'slope' ? 20 : 0.0, max: type === 'slope' ? 90 : 0.3, feather: type === 'slope' ? 30 : 0.3, invert: false };
  const ma = LM.compute(spec, A, geom({ r: B })), mb = LM.compute(spec, B, geom({ l: A }));
  let worst = 0;
  for(let z = 1; z < HT - 1; z++) worst = Math.max(worst, Math.abs(ma[z * W + W - 1] - mb[z * W]));
  H.ok(worst < 1e-6, type + ': seam texels agree with neighbours bound (worst diff ' + worst + ')');
  const oa = LM.compute(spec, A, geom(null)), ob = LM.compute(spec, B, geom(null));
  let old = 0;
  for(let z = 1; z < HT - 1; z++) old = Math.max(old, Math.abs(oa[z * W + W - 1] - ob[z * W]));
  if(type === 'slope') H.ok(old > 1e-4, type + ': (control) without neighbours the two sides disagree (' + old + ')');
  //interior is untouched by the neighbours
  let inner = 0;
  for(let z = 1; z < HT - 1; z++) for(let x = 1; x < W - 1; x++) inner = Math.max(inner, Math.abs(ma[z * W + x] - oa[z * W + x]));
  H.ok(inner === 0, type + ': interior texels unchanged');
}
H.done('check-seam-slope');
