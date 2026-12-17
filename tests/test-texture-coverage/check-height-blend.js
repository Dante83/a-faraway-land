//check-height-blend — height blending must actually fire at UNEQUAL coverage.
//
//DANTE'S BUG: "we seem to have a fade but we don't fade by height. If sand is 90% the little
//peaks on the heightmap of the rocks should peek through. If sand is 10% and the rocks
//dominate, the sand should be in the grooves of the rocks."
//
//The shader picks a texel's winner from `cand_i = w_i + HB_S * h_i` over weights that
//normalize to sum 1, keeping everything within `hbD` of the leader. So height can only
//reorder two materials when its range is comparable to the weight gap between them. Two
//things broke that, and they multiply:
//
//  1. HB_S was 0.6 against a weight axis spanning 1.0, so any gap wider than 0.6 + hbD was
//     unreachable no matter how much relief a material had.
//  2. Real height maps do not span 0..1. Rock, sand and gravel all cluster around mid-grey
//     and use maybe 0.3 of the byte range, so the EFFECTIVE height authority was ~0.18
//     weight units.
//
//At 90/10 the minority material's weight therefore went to exactly zero, and every
//transition rendered as a plain cross-fade whatever heightBlend said. The fix measures each
//map's real span at atlas build (MaterialLibrary._heightRange) so the shader can stretch it
//to 0..1, and puts HB_S at 1.0 so the two axes match.
//
//This file checks the measurement numerically, checks it reaches paramsTex, and ports the
//shader's blend arithmetic to JS — reading the constants OUT of terrain.frag so the port
//cannot drift from what actually ships.

const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '../..');

let pass = 0, fail = 0;
function check(cond, msg, detail){
  if(cond){ pass++; console.log('[ ok ] ' + msg); }
  else { fail++; console.log('[FAIL] ' + msg + (detail != null ? ' — ' + detail : '')); }
}
function near(got, want, tol, msg){
  const ok = Math.abs(got - want) <= tol;
  check(ok, msg, ok ? null : `got ${got}, want ${want} ±${tol}`);
}

//--- stubs (same shape as check-material-atlas) ---------------------------------
const THREE = {
  RGBAFormat: 'RGBAFormat', UnsignedByteType: 'UnsignedByteType', FloatType: 'FloatType',
  LinearFilter: 'LinearFilter', NearestFilter: 'NearestFilter',
  LinearMipmapLinearFilter: 'LinearMipmapLinearFilter',
  ClampToEdgeWrapping: 'ClampToEdgeWrapping', RepeatWrapping: 'RepeatWrapping',
  NoColorSpace: 'NoColorSpace', SRGBColorSpace: 'SRGBColorSpace',
  DataTexture: function(data, w, h){ this.image = { data, width: w, height: h }; this.dispose = function(){}; },
  DataArrayTexture: function(data, w, h, d){
    this.image = { data, width: w, height: h, depth: d };
    this.dispose = function(){ this.disposed = true; };
  }
};
function img(w, h, at){
  return { width: w, height: h, naturalWidth: w, naturalHeight: h, _at: at || (() => [128, 128, 128]) };
}
const document = {
  createElement(tag){
    if(tag !== 'canvas') return {};
    const cv = { width: 1, height: 1 };
    let buf = null;
    const ctx = {
      clearRect(){ buf = null; },
      drawImage(image){
        const n = cv.width * cv.height;
        buf = new Uint8ClampedArray(n * 4);
        for(let i = 0; i < n; i++){
          const px = image._at ? image._at(i, n) : [128, 128, 128];
          buf[i*4] = px[0]; buf[i*4+1] = px[1]; buf[i*4+2] = px[2]; buf[i*4+3] = 255;
        }
      },
      getImageData(x, y, w, h){ return { data: buf || new Uint8ClampedArray(w * h * 4) }; }
    };
    cv.getContext = () => ctx;
    return cv;
  }
};
function loadML(){
  const ALand = { core: {}, runtime: {} };
  const src = fs.readFileSync(path.join(ROOT, 'src/js/runtime/shading/MaterialLibrary.js'), 'utf8');
  new Function('ALand', 'THREE', 'document', 'console', 'window', src)(
    ALand, THREE, document, { info(){}, warn(){}, error(){} }, {});
  return ALand.runtime.MaterialLibrary;
}
const ML = loadML();

//An RGBA byte layer whose R channel is `fn(i, n)` in 0..255.
function layer(n, fn){
  const d = new Uint8Array(n * 4);
  for(let i = 0; i < n; i++){ const v = fn(i, n); d[i*4] = v; d[i*4+1] = v; d[i*4+2] = v; d[i*4+3] = 255; }
  return d;
}

//--- 1. _heightRange measures the span, not the extremes -----------------------
{
  check(ML._heightRange(layer(1024, () => 128)) === null,
        'a flat mid-grey height map (every scaffolded world ships one) reports no relief');
  check(ML._heightRange(layer(1024, (i, n) => 128 + (i < n / 2 ? 0 : 3))) === null,
        'a map whose whole span is under the noise floor reports no relief too');

  //A real-looking map: uniformly spread over 0.4..0.6, i.e. 102..153 of the byte range.
  const r = ML._heightRange(layer(2000, (i, n) => 102 + Math.round(i / (n - 1) * 51)));
  check(!!r, 'a map that genuinely varies reports a range');
  if(r){
    near(r.lo, 0.4, 0.01, 'the low end lands at the 2nd percentile (~0.4)');
    near(r.hi, 0.6, 0.01, 'the high end at the 98th (~0.6)');
    near(1 / (r.hi - r.lo), 5, 0.3, 'so the gain is ~5x — the whole point of measuring');
  }

  //Percentiles, not min/max: a handful of outliers must not flatten everything else. One
  //texel at 0 and one at 255 inside an otherwise 0.4..0.6 map.
  const spiky = layer(2000, (i, n) => (i === 0 ? 0 : i === 1 ? 255 : 102 + Math.round(i / (n - 1) * 51)));
  const rs = ML._heightRange(spiky);
  check(!!rs && rs.lo > 0.3 && rs.hi < 0.7,
        'two outlier texels do not stretch the range back to 0..1',
        rs ? `${rs.lo.toFixed(3)}..${rs.hi.toFixed(3)}` : 'null');
}

//--- 2. the measurement reaches paramsTex row 1 --------------------------------
function makeLib(materials, images){
  const lib = new ML(materials, '');
  lib._loadImage = (url) => images[url] ? Promise.resolve(images[url]) : Promise.reject(new Error('404 ' + url));
  return lib;
}
{
  //rock: height spread over 0.2..0.8.  sand: flat 128 (a placeholder, no relief).
  const images = {
    'r/a.png': img(8, 8), 'r/n.png': img(8, 8), 'r/o.png': img(8, 8),
    'r/h.png': img(8, 8, (i, n) => { const v = 51 + Math.round(i / (n - 1) * 153); return [v, v, v]; }),
    's/a.png': img(8, 8), 's/n.png': img(8, 8), 's/o.png': img(8, 8),
    's/h.png': img(8, 8, () => [128, 128, 128])
  };
  const lib = makeLib([
    { name: 'rock', albedo: 'r/a.png', normal: 'r/n.png', orm: 'r/o.png', height: 'r/h.png' },
    { name: 'sand', albedo: 's/a.png', normal: 's/n.png', orm: 's/o.png', height: 's/h.png' }
  ], images);

  lib.load().then(() => {
    check(lib.hasHeight[0] === 1, 'the varying height map counts as relief');
    check(lib.hasHeight[1] === 0, 'the flat one does not');

    const tex = lib.paramsTex, n = tex.image.width, d = tex.image.data;
    check(n === 2 && tex.image.height === 4, 'paramsTex is N×4', `${n}×${tex.image.height}`);
    //Row 0 unchanged — the shader and check-invariants both index it by swizzle.
    near(d[1], 0.3, 1e-5, 'row 0 still carries heightBlend for the relief material');
    near(d[5], 0, 1e-5, 'and 0 for the one with none');
    //Row 1 starts at texel n.
    near(d[n*4], 0.2, 0.02, 'row 1 carries the measured low end (~0.2)');
    near(d[n*4 + 1], 1 / 0.6, 0.15, 'and the gain (~1.67)');
    near(d[(n+1)*4], 0, 1e-5, 'a material with no relief normalizes to itself: lo 0');
    near(d[(n+1)*4 + 1], 1, 1e-5, '…and gain 1 — bit-exactly the old behaviour');
    //Row 3 starts at texel 3n: stochastic tiling, on unless map.json says false.
    near(d[3*n*4], 1, 1e-6, 'row 3: stochastic tiling defaults ON');
    near(d[(3*n+1)*4], 1, 1e-6, '…for every material that does not opt out');

    blendMath();
  }, (err) => { check(false, 'library loaded', String(err)); finish(); });
}

//--- 3. the blend arithmetic, ported from the shader that ships ----------------
function blendMath(){
  const frag = fs.readFileSync(path.join(ROOT, 'src/glsl/terrain/terrain.frag'), 'utf8');
  //Anchored on `const float` — the constants are DISCUSSED by name in the comments right
  //above them ("no two candidates can differ by more than 1 + HB_S = 2.0"), and a loose
  //regex happily reads the number out of the prose instead.
  const gs = /const float HB_S\s*=\s*([\d.]+)/.exec(frag);
  const gm = /const float HB_DEPTH_MIN\s*=\s*([\d.]+)/.exec(frag);
  const go = /const float HB_DEPTH_OFF\s*=\s*([\d.]+)/.exec(frag);
  check(!!(gs && gm && go), 'the three blend constants are readable out of terrain.frag');
  if(!(gs && gm && go)) return finish();
  const HB_S = parseFloat(gs[1]), HB_DEPTH_MIN = parseFloat(gm[1]), HB_DEPTH_OFF = parseFloat(go[1]);

  check(HB_DEPTH_OFF >= 1 + HB_S,
        'the off-window spans the whole candidate range (1 + HB_S), so "off" culls nothing',
        `${HB_DEPTH_OFF} vs ${1 + HB_S}`);

  //terrain.frag:1104-1132, two slots.
  function blend(wA, wB, hA, hB, strength, s){
    const hbD = Math.min(HB_DEPTH_MIN / Math.max(strength, 0.001), HB_DEPTH_OFF);
    if(!(strength > 0.001 && hbD < HB_DEPTH_OFF)) return [wA, wB];
    const S = (s == null) ? HB_S : s;
    const cA = wA + S * hA, cB = wB + S * hB;
    const hMax = Math.max(cA, cB);
    const sA = Math.max(cA - (hMax - hbD), 0), sB = Math.max(cB - (hMax - hbD), 0);
    const sum = sA + sB;
    return sum > 0.0001 ? [sA / sum, sB / sum] : [wA, wB];
  }

  //Deterministic sampler over two independent height fields.
  function survey(wA, wB, hRangeLo, hRangeHi, strength, s){
    let seed = 12345;
    const rnd = () => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed / 0x7fffffff; };
    const span = hRangeHi - hRangeLo;
    let bAny = 0, bWins = 0, hASum = 0, N = 40000;
    for(let i = 0; i < N; i++){
      const hA = hRangeLo + rnd() * span, hB = hRangeLo + rnd() * span;
      const [oa, ob] = blend(wA, wB, hA, hB, strength, s);
      if(ob > 0.001){ bAny++; hASum += hA; }     //where B shows, how high is A there?
      if(ob > oa) bWins++;
    }
    return { any: bAny / N, wins: bWins / N, meanHostHeight: bAny ? hASum / bAny : 0.5 };
  }

  const STR = 0.3;   //MaterialLibrary._HB_DEFAULT

  //THE REGRESSION. Pre-fix: HB_S 0.6 and an un-normalized map using 0.35..0.65 of the range.
  {
    const old = survey(0.9, 0.1, 0.35, 0.65, STR, 0.6);
    check(old.any === 0,
          'PRE-FIX: at 90/10 with a real (narrow) height map the minority material got EXACTLY zero',
          `${(old.any * 100).toFixed(2)}%`);
  }

  //POST-FIX: the map is normalized to 0..1 and HB_S matches the weight axis.
  {
    const r = survey(0.9, 0.1, 0, 1, STR);
    check(r.any > 0.05,
          'sand 90 / rock 10: the rock now survives on a real fraction of texels — its peaks',
          `${(r.any * 100).toFixed(1)}% of texels`);
    check(r.wins > 0.005 && r.wins < 0.15,
          'and outright dominates only a small top slice of them, not the whole tile',
          `${(r.wins * 100).toFixed(1)}%`);
  }
  {
    const r = survey(0.5, 0.5, 0, 1, STR);
    check(Math.abs(r.wins - 0.5) < 0.05, '50/50 is a true interlock down the middle',
          `${(r.wins * 100).toFixed(1)}%`);
  }
  {
    //"The sand should be in the GROOVES of the rocks" — the positional half of the claim, and
    //a different measurement from "how much of it shows". Where the 10% material survives,
    //the dominant material's own height must be low: it is being displaced out of its dips,
    //not sprinkled over its peaks. Mean host height well under 0.5 is exactly that.
    const r = survey(0.9, 0.1, 0, 1, STR);
    check(r.meanHostHeight < 0.4,
          'sand 10 / rock 90: the minority sits where the dominant material dips — its grooves',
          `mean host height ${r.meanHostHeight.toFixed(3)} (0.5 would mean "everywhere")`);
  }

  //heightBlend is the SOFTNESS knob: a crisper setting narrows the transition band.
  {
    const soft  = survey(0.6, 0.4, 0, 1, 0.1);
    const crisp = survey(0.6, 0.4, 0, 1, 1.0);
    check(crisp.any < soft.any,
          'heightBlend still reads as softness: 1.0 gives a narrower band than 0.1',
          `crisp ${(crisp.any * 100).toFixed(1)}% vs soft ${(soft.any * 100).toFixed(1)}%`);
  }

  //Strength 0 must remain the bit-exact legacy cross-fade.
  {
    const [a, b] = blend(0.7, 0.3, 0.9, 0.1, 0);
    check(a === 0.7 && b === 0.3, 'strength 0 leaves the plain linear cross-fade untouched');
  }

  finish();
}

function finish(){
  console.log('');
  console.log(fail ? `${fail} check(s) FAILED` : `all ${pass} checks passed`);
  process.exit(fail ? 1 : 0);
}
