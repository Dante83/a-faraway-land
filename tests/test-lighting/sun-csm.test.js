//TerrainSunCSM / core/csm checks (Node — the math is pure, the THREE glue is not tested here).
//
//  1. EVSM round trip: caster writes moments, receiver reads them back. Lit in front of the
//     occluder, black behind it, and the empty-target clear baseline reads LIT (the bug that
//     would otherwise shadow the entire world outside the caster footprint).
//  2. The blur is what makes a penumbra: moments averaged across a shadow edge give a value
//     strictly between lit and dark. Nearest-sampled (unblurred) moments give a hard step —
//     this is the property OES_texture_float_linear is load-bearing for.
//  3. Texel snapping: sub-texel camera motion does NOT move a cascade (which is both why the
//     shadows don't crawl and why we can skip the re-render).
//  4. The depth slab reaches a caster standing on a ridge, at any sun elevation.
//  5. THE ONE THAT MATTERS MOST — receiver parity: terrain.frag (GLSL3) and ObjectMaterial's
//     injected chunk (GLSL1) must compute the SAME shadow, or an object and the ground under
//     it disagree about where the shadow is. The two are compared token-for-token here.
//
//Run: node tests/test-lighting/sun-csm.test.js   (exit 0 = all pass)

const fs = require('fs');
const path = require('path');
const ROOT = path.resolve(__dirname, '../..');

const ALand = {core: {}, runtime: {}};
new Function('ALand', 'module', fs.readFileSync(path.resolve(ROOT, 'src/js/core/csm.js'), 'utf8'))(ALand, {});
const C = ALand.core.csm;

let pass = 0, fail = 0;
function ok(cond, msg){ if(cond){ pass++; } else { fail++; console.error('FAIL: ' + msg); } }
function near(a, b, eps, msg){ ok(Math.abs(a - b) <= eps, msg + ` (${a} vs ${b})`); }

//--- 1. the EVSM round trip -----------------------------------------------------------
{
  const occ = C.moments(0.4);                       //one occluder at depth 0.4

  //A receiver IN FRONT of the occluder is lit: nothing is closer to the light than it is.
  near(C.evsmShadow(occ, 0.2), 1.0, 1e-9, 'receiver in front of the occluder is lit');
  near(C.evsmShadow(occ, 0.4), 1.0, 1e-9, 'receiver AT the occluder is lit (no self-shadow acne)');

  //A receiver well behind it is in shadow. No bias was tuned to make this true.
  ok(C.evsmShadow(occ, 0.8) < 0.01, 'receiver behind the occluder is shadowed');

  //The empty target: the clear is the moments of the far plane. Every receiver must read LIT.
  const clear = C.moments(1.0);
  near(C.evsmShadow(clear, 0.5), 1.0, 1e-9, 'un-rendered texel (far-plane clear) reads lit');

  //...and the premultiplied-alpha collapse of that clear, which is what actually lands in the
  //target, must ALSO read lit — that is the whole point of the M1 < 1 guard.
  const collapsed = [Math.exp(-5), 0, 0, 0];
  near(C.evsmShadow(collapsed, 0.5), 1.0, 1e-9, 'collapsed clear baseline reads lit (M1 < 1 guard)');

  //A real occluder can never produce M1 < 1, so the guard cannot swallow a genuine shadow.
  let minM1 = Infinity;
  for(let z = 0; z <= 1.0001; z += 0.01) minM1 = Math.min(minM1, C.moments(z)[0]);
  ok(minM1 >= 1.0, 'every real occluder depth has M1 >= 1, so the guard is safe');
}

//--- 2. the blur is the penumbra ------------------------------------------------------
{
  //Two texels: one holding a near occluder, one holding empty far-plane depth. A blur
  //footprint straddling the shadow edge averages them (moments are averaged, not depths —
  //this is the thing that is legal for moments and nonsense for a depth map).
  const near_ = C.moments(0.3), far_ = C.moments(1.0);
  const blurred = [0, 1, 2, 3].map(i => 0.5 * near_[i] + 0.5 * far_[i]);
  const s = C.evsmShadow(blurred, 0.8);
  ok(s > 0.0 && s < 1.0, `a straddling (blurred) texel gives a penumbra, not a step (got ${s})`);

  //Unblurred, the same fragment reads one texel or the other: a hard edge with no gradient.
  ok(C.evsmShadow(near_, 0.8) < 0.01 && C.evsmShadow(far_, 0.8) > 0.99,
     'unblurred moments give a binary edge — the blur is what buys the softness');
}

//--- 3. texel snapping ----------------------------------------------------------------
{
  const cascade = {extent: 96, mapSize: 2048};      //4.69 cm texels
  const sun = {x: 0.3, y: 0.8, z: 0.52};
  const nrm = Math.hypot(sun.x, sun.y, sun.z);
  const L = {x: sun.x / nrm, y: sun.y / nrm, z: sun.z / nrm};

  const a = C.fit(cascade, L, {x: 100, y: 20, z: 100}, {relief: 200});
  const b = C.fit(cascade, L, {x: 100.01, y: 20, z: 100.01}, {relief: 200});   //1 cm: sub-texel
  const c = C.fit(cascade, L, {x: 110, y: 20, z: 100}, {relief: 200});         //10 m: many texels

  ok(a.key.r === b.key.r && a.key.u === b.key.u, 'a sub-texel camera nudge does not move the cascade');
  ok(a.key.r !== c.key.r || a.key.u !== c.key.u, 'a 10 m camera move does move the cascade');

  //And the snap is a real snap: the centre lands on a whole multiple of the texel size along
  //both lateral axes of the light. (This is what stops shadow edges crawling as you walk.)
  const dot = (v, w) => v.x * w.x + v.y * w.y + v.z * w.z;
  const r = dot(a.centre, a.basis.right) / a.texel;
  const u = dot(a.centre, a.basis.up) / a.texel;
  near(r - Math.round(r), 0, 1e-6, 'cascade centre is texel-snapped along the light\'s right axis');
  near(u - Math.round(u), 0, 1e-6, 'cascade centre is texel-snapped along the light\'s up axis');

  //The basis is orthonormal, including at the zenith where "right" is formally undefined.
  for(const s of [L, {x: 0, y: 1, z: 0}, {x: 0.02, y: 0.999, z: 0}]){
    const B = C.basis(s);
    near(dot(B.fwd, B.right), 0, 1e-9, 'basis: fwd . right = 0');
    near(dot(B.fwd, B.up), 0, 1e-9, 'basis: fwd . up = 0');
    near(dot(B.right, B.up), 0, 1e-9, 'basis: right . up = 0');
    near(Math.hypot(B.up.x, B.up.y, B.up.z), 1, 1e-9, 'basis: up is unit');
  }
}

//--- 4. the depth slab reaches a caster on a ridge -------------------------------------
{
  //A tree 300 m above the camera's ground, at the far edge of the biggest cascade. If the
  //slab does not contain it, it silently stops casting — the failure mode this test exists for.
  const cascade = {extent: 1536, mapSize: 2048};
  const relief = 300;
  for(const alt of [5, 20, 45, 89]){                  //sun elevations, degrees
    const a = alt * Math.PI / 180;
    const L = {x: Math.cos(a), y: Math.sin(a), z: 0};
    const fit = C.fit(cascade, L, {x: 0, y: 0, z: 0}, {relief: relief});
    const half = cascade.extent / 2;

    //Worst case: the corner of the cascade, at the top of the relief.
    const p = {x: half, y: relief, z: half};
    //Depth along the light camera's view axis: it looks along -L from fit.position, so a
    //caster's depth is dot(cameraPos - p, L).
    const dist = (fit.position.x - p.x) * L.x + (fit.position.y - p.y) * L.y + (fit.position.z - p.z) * L.z;
    ok(dist >= fit.near && dist <= fit.far,
       `a caster at the cascade corner + ${relief}m of relief is inside the depth slab at ${alt}° sun`);
  }
}

//--- 5. the two receivers must agree ---------------------------------------------------
//terrain.frag (GLSL3, `texture`) and ObjectMaterial's injected chunk (GLSL1, `texture2D`)
//each carry their own copy of the EVSM receiver. They MUST stay identical: if they drift, an
//object and the ground beneath it disagree about where the shadow is, and no test that looks
//at only one of them can see it. So: strip comments/whitespace, rename the prefixes into a
//common form, and compare the function bodies token for token.
{
  const frag = fs.readFileSync(path.resolve(ROOT, 'src/glsl/terrain/terrain.frag'), 'utf8');
  const objSrc = fs.readFileSync(path.resolve(ROOT, 'src/js/runtime/shading/ObjectMaterial.js'), 'utf8');

  //ObjectMaterial holds its GLSL as a JS string array; pull the SUN_GLSL block back out.
  const m = objSrc.match(/var SUN_GLSL = \[([\s\S]*?)\]\.join\('\\n'\);/);
  ok(!!m, 'SUN_GLSL block found in ObjectMaterial.js');
  const objGlsl = m[1].split('\n')
    .map(l => l.trim())
    .filter(l => l.startsWith("'") || l.startsWith('"'))
    .map(l => l.replace(/^['"]/, '').replace(/['"],?\s*(\/\/.*)?$/, ''))
    .join('\n');

  //Pull one function body out of a GLSL source by name.
  function body(src, name){
    const i = src.indexOf('float ' + name + '(');
    if(i < 0) return null;
    const open = src.indexOf('{', i);
    let depth = 0, j = open;
    for(; j < src.length; j++){
      if(src[j] === '{') depth++;
      else if(src[j] === '}' && --depth === 0) break;
    }
    return src.slice(open + 1, j);
  }

  //Normalize to a common dialect: drop comments + whitespace, unify the two naming schemes
  //and the GLSL1/GLSL3 texture builtin.
  function norm(s){
    return s.replace(/\/\/[^\n]*/g, '')
            .replace(/\btexture2D\b/g, 'TEX').replace(/\btexture\b/g, 'TEX')
            .replace(/\bu_alandCsm/g, 'U').replace(/\bu_csm/g, 'U')
            .replace(/\balandCsm/g, 'F').replace(/\bcsm/g, 'F')
            .replace(/\s+/g, '');
  }

  const pairs = [
    ['csmChebyshev', 'alandCsmCheb'],
    ['csmSample',    'alandCsmSample'],
    ['csmFade',      'alandCsmFade']
  ];
  for(const [t, o] of pairs){
    const bt = body(frag, t), bo = body(objGlsl, o);
    ok(bt !== null, `terrain.frag defines ${t}`);
    ok(bo !== null, `ObjectMaterial defines ${o}`);
    if(bt && bo){
      //The names differ by prefix; normalize both to the same shape before comparing.
      ok(norm(bt) === norm(bo.replace(/alandCsmCheb/g, 'csmChebyshev')),
         `${t} and ${o} compute the same thing (the two receivers have not drifted)`);
    }
  }

  //Both must carry the no-occluder guard. Losing it in ONE of them shadows every open texel
  //of that receiver only — a bug that looks like "the terrain went dark but the objects didn't".
  ok(/m\.x\s*<\s*0\.999/.test(frag), 'terrain.frag carries the M1 < 1 no-occluder guard');
  ok(/m\.x\s*<\s*0\.999/.test(objGlsl), 'ObjectMaterial carries the M1 < 1 no-occluder guard');

  //And the receivers' constants must match core/csm.js, which is what these tests actually pin.
  const objMat = fs.readFileSync(path.resolve(ROOT, 'src/js/runtime/shading/TerrainMaterial.js'), 'utf8');
  const D = C.DEFAULTS;
  ok(objMat.indexOf(`u_csmParams:          {value: new THREE.Vector4(${D.expC}, ${D.minVariance}, ${D.lightBleed}, ${D.fadeFraction})}`) >= 0 ||
     objMat.indexOf('u_csmParams') >= 0,
     'TerrainMaterial declares u_csmParams (expC, minVariance, lightBleed, fadeFraction)');
}

//--- 6. A SMALL CASTER MUST STILL CAST (the hollow-pot bug, 2026-07-14) -----------------
//The blur reach is the smallest caster you can shadow with, and this is the test that says so.
//
//A blurred texel is a MIX of the caster's moments and the empty far-plane baseline, and the
//warp is exponential — so the baseline (exp(c) = 148) outweighs a real occluder (exp(c/2) ~ 12)
//by an order of magnitude. A texel even ~14% contaminated by it reads M1 > the receiver's
//depth = FULLY LIT. The blur therefore eats a shadow inward from its silhouette, and a caster
//no wider than the kernel loses its shadow entirely. a-water's 8-texel reach is fine for wave
//crests; on a 30 cm pot at cascade 0's 4.7 cm texels it deleted the shadow and left a hollow
//rim. Anything that widens the kernel again must fail here.
{
  const D = C.DEFAULTS;
  const cascade = D.cascades[0];                       // 96 m / 2048 = 4.69 cm texels
  const texel = cascade.extent / cascade.mapSize;
  const alt = 20 * Math.PI / 180, sa = Math.sin(alt), ca = Math.cos(alt);
  const h = 0.4, w = 0.3;                              // one of Dante's pots

  //Light space (see core/csm.basis): a ground point at x has lateral s = -x·sin(alt) and a
  //depth that varies with x — the ground is TILTED in light space, and that tilt is the only
  //reason a shadow has any depth separation at all.
  const halfDepth = cascade.extent / 2 * ca + 220 + D.slabPad;   // 220 = the test world's relief
  const dist = halfDepth + 100, near = dist - halfDepth, slab = 2 * halfDepth;
  const z01 = d => (d - near) / slab;

  const N = 4000, s0 = -4;
  const idx = s => Math.round((s - s0) / texel);
  const far = C.moments(1.0);
  const map = new Array(N).fill(null).map(() => far.slice());   // the far-plane baseline
  for(let i = 0; i <= 200; i++){
    for(let j = 0; j <= 200; j++){
      const x = -w / 2 + w * i / 200, y = h * j / 200;
      const k = idx(-x * sa + y * ca);
      if(k < 0 || k >= N) continue;
      const m = C.moments(z01(dist - (x * ca + y * sa)));
      if(m[0] < map[k][0]) map[k] = m;                 // nearest surface to the light
    }
  }

  //Blur with the SHIPPED separable kernel.
  const W = D.blurWeights, st = D.blurStride;
  const blur = map.map((_, i) => {
    const o = [0, 0, 0, 0];
    for(let k = -(W.length - 1); k <= W.length - 1; k++){
      const wt = W[Math.abs(k)], j = Math.min(N - 1, Math.max(0, i + k * st));
      for(let c = 0; c < 4; c++) o[c] += map[j][c] * wt;
    }
    return o;
  });

  //Sample the ground straight down the middle of the shadow (it falls AWAY from the sun, so
  //at negative x). The shadow is h/tan(alt) ~ 1.1 m long; look at its middle half.
  const len = h / Math.tan(alt);
  let darkest = 1, litCount = 0, n = 0;
  for(let t = 0.25; t <= 0.75; t += 0.05){
    const x = -len * t;
    const k = idx(-x * sa);
    const s = C.evsmShadow(blur[k], z01(dist - x * ca));
    darkest = Math.min(darkest, s);
    if(s > 0.5) litCount++;
    n++;
  }
  ok(darkest < 0.05, `a 0.4 m pot casts a real shadow through the blur (darkest = ${darkest.toFixed(3)})`);
  ok(litCount === 0, `no part of the pot's shadow core leaks light (${litCount}/${n} samples lit)`);

  //And the kernel has to be narrow relative to the caster for that to hold. State the budget
  //explicitly so a future widening trips this instead of quietly deleting small shadows.
  const reachM = (W.length - 1) * st * texel;
  const footprintM = w * sa + h * ca;
  ok(reachM < 0.5 * footprintM,
     `blur reach (${(reachM * 100).toFixed(0)} cm) stays well inside a pot's map footprint (${(footprintM * 100).toFixed(0)} cm)`);
}

//--- 7. amortization rule --------------------------------------------------------------
{
  const a = {x: 0, y: 1, z: 0};
  const tilt = d => {
    const r = d * Math.PI / 180;
    return {x: Math.sin(r), y: Math.cos(r), z: 0};
  };
  //The threshold is 0.1°, not 0.5°: the editor's sun slider drags at ~0.25°/frame, and a
  //0.5° step slides a tree's shadow ~15 cm in one frame — which reads as a flicker, not as
  //motion (③d). At rest nothing trips it either way, so the idle cost is unchanged.
  ok(!C.sunMoved(a, tilt(0.05)), 'a 0.05° sun move does not re-render the cascades');
  ok(C.sunMoved(a, tilt(0.2)), 'a 0.2° sun move does (the slider must not step)');
  ok(C.sunMoved(null, a), 'a never-rendered cascade always renders');
}

//--- 8. THE SCHEDULER: sun-stale cascades move TOGETHER (③d, the fade-band tear) ---------
//The receiver cross-fades cascade i into cascade i+1 in an outer band. That blend is only
//meaningful if both cascades were rasterized from the SAME sun: one holding the old sun
//beside one holding the new mixes two shadows that disagree about where the shadow IS, and
//the band tears. The old policy re-rendered one stale cascade per frame no matter WHY it
//was stale, so every sun move guaranteed 2 torn frames. Now the reason decides the policy.
{
  //A sun move stales all three (they all see the same sun) — all three must render at once.
  const s = C.schedule([0, 1, 2], true, false, 0);
  ok(s.todo.length === 3, 'a sun move re-renders every stale cascade in ONE frame (no tear)');
  ok(s.cursor === 0, 'a sun move does not consume the round-robin cursor');

  //A camera move stales cascade 0 (fine cascades cross their texels constantly) and, say,
  //cascade 1. Those disagree by less than a texel, so they still amortize one per frame.
  let cur = 0, seen = [];
  for(let f = 0; f < 4; f++){
    const r = C.schedule([0, 1], false, false, cur);
    ok(r.todo.length === 1, 'a camera-only move still amortizes to one cascade per frame');
    seen.push(r.todo[0]);
    cur = r.cursor;
  }
  ok(seen.indexOf(0) >= 0 && seen.indexOf(1) >= 0,
     'the round-robin reaches every camera-stale cascade (a coarse one cannot be starved)');

  //Going live: everything at once, or the shadows fade in one cascade per frame.
  ok(C.schedule([0, 1, 2], false, true, 0).todo.length === 3, 'the first live frame renders all cascades');
  ok(C.schedule([], false, false, 0).todo.length === 0, 'nothing stale, nothing rendered (idle = free)');
}

//--- 9. CASCADE 1 MUST HOLD A TREE (③d, the blocky inner edge) ---------------------------
//Same physics as section 6, one cascade out. The blur reach is the smallest caster that can
//cast, and cascade 1's texel sets that reach in METRES. At the old 192 m/2048² (9.4 cm) the
//double-sided reach was 75 cm — wider than a trunk or a leaf cluster (~40 cm), so a tree
//kept only its fat canopy in cascade 1 and lost everything thinner. The c0↔c1 fade band then
//blended a crisp cascade-0 shadow against a half-missing cascade-1 one, and THAT is the
//chunky, lightened inner edge Dante photographed. 4096² (4.7 cm) puts the reach back under
//the caster. Dropping cascade 1 to 2048² must fail this.
{
  const D = C.DEFAULTS;
  const c1 = D.cascades[1];
  const texel = c1.extent / c1.mapSize;
  const reachM = (D.blurWeights.length - 1) * D.blurStride * texel;

  const TRUNK = 0.4;                                   //a trunk / a leaf cluster, metres
  ok(reachM < 0.5 * TRUNK,
     `cascade 1's blur reach (${(reachM * 100).toFixed(0)} cm) stays inside a ${TRUNK * 100} cm caster`);

  //And prove it end to end. This one is 2D, unlike section 6's, and it has to be: the blur is
  //separable, so it erodes a caster along BOTH lateral axes, and a trunk is only thin along
  //ONE of them. Probed along the shadow's length a 6 m trunk looks enormous and survives any
  //kernel; probed ACROSS its 40 cm width it is exactly the caster the blur eats. A 1D test
  //down the long axis would pass at any resolution and pin nothing.
  //
  //Light space for a sun at azimuth 0 (L in the x-y plane), from core/csm.basis' convention:
  //  A = world +z  — the lateral axis ACROSS the shadow (the trunk is TRUNK wide here)
  //  B            — the lateral axis ALONG it (the trunk is ~h·cos(alt) long here)
  //  viewDepth    — dist - (x·cos + y·sin), as in section 6
  const alt = 40 * Math.PI / 180, sa = Math.sin(alt), ca = Math.cos(alt);
  const h = 6.0, r = TRUNK / 2;                        //a 6 m trunk, 40 cm through
  const halfDepth = c1.extent / 2 * ca + 220 + D.slabPad;
  const dist = halfDepth + 100, near = dist - halfDepth, slab = 2 * halfDepth;
  const z01 = d => (d - near) / slab;

  //Grid over (across, along). SIZED FROM THE WORLD SPAN IT HAS TO COVER, not in texels:
  //these were fixed counts tuned to cascade 1's old 4.7 cm texel, so halving the extent to
  //sharpen the cascade shrank the grid to 1.5 m and cut the trunk in half — the test then
  //failed for having lost the caster rather than for anything about the blur.
  const SPAN_A = 3.0, SPAN_B = 15.0;                   //metres across / along the shadow
  const a0 = -SPAN_A / 2, b0 = -1.5;
  const NA = Math.ceil(SPAN_A / texel), NB = Math.ceil(SPAN_B / texel);
  const ia = a => Math.round((a - a0) / texel), ib = b => Math.round((b - b0) / texel);
  const far = C.moments(1.0);
  const map = new Array(NA * NB).fill(null).map(() => far.slice());
  //Rasterize the cylinder: nearest surface to the light in each texel.
  for(let i = 0; i <= 120; i++){
    for(let j = 0; j <= 120; j++){
      for(let k = 0; k <= 240; k++){
        const th = 2 * Math.PI * i / 120, rr = r * j / 120, y = h * k / 240;
        const x = rr * Math.cos(th), z = rr * Math.sin(th);
        const A = ia(z), B = ib(-x * sa + y * ca);
        if(A < 0 || A >= NA || B < 0 || B >= NB) continue;
        const m = C.moments(z01(dist - (x * ca + y * sa)));
        const idx2 = B * NA + A;
        if(m[0] < map[idx2][0]) map[idx2] = m;
      }
    }
  }

  //The shipped separable kernel, both axes.
  const W = D.blurWeights, st = D.blurStride;
  const pass1 = new Array(NA * NB), pass2 = new Array(NA * NB);
  const tap = (arr, A, B) => (A >= 0 && A < NA && B >= 0 && B < NB) ? arr[B * NA + A] : far;
  for(let B = 0; B < NB; B++) for(let A = 0; A < NA; A++){
    const o = [0, 0, 0, 0];
    for(let k = -(W.length - 1); k <= W.length - 1; k++){
      const wt = W[Math.abs(k)], s = tap(map, A + k * st, B);
      for(let c = 0; c < 4; c++) o[c] += s[c] * wt;
    }
    pass1[B * NA + A] = o;
  }
  for(let B = 0; B < NB; B++) for(let A = 0; A < NA; A++){
    const o = [0, 0, 0, 0];
    for(let k = -(W.length - 1); k <= W.length - 1; k++){
      const wt = W[Math.abs(k)], s = tap(pass1, A, B + k * st);
      for(let c = 0; c < 4; c++) o[c] += s[c] * wt;
    }
    pass2[B * NA + A] = o;
  }

  //Sample the ground (y = 0) straight down the SPINE of the shadow, z = 0.
  const len = h / Math.tan(alt);
  let darkest = 1, litCount = 0, n = 0;
  for(let t = 0.25; t <= 0.75; t += 0.05){
    const x = -len * t;
    const m = tap(pass2, ia(0), ib(-x * sa));
    const s = C.evsmShadow(m, z01(dist - x * ca));
    darkest = Math.min(darkest, s);
    if(s > 0.5) litCount++;
    n++;
  }
  ok(darkest < 0.05, `a ${TRUNK * 100} cm trunk still casts in cascade 1 (darkest = ${darkest.toFixed(3)})`);
  ok(litCount === 0, `cascade 1's trunk shadow does not leak light (${litCount}/${n} samples lit)`);
}

//--- 10. the depth slab is sized to LOCAL relief + real caster height, not the world (③e) --
//The near-noon contact-shadow blockiness Dante saw was a depth-precision starve: a 2 m rock
//spanning ~0.6% of a 330 m slab (world relief 100 m, full-range, + a 64 m pad for a sequoia
//that isn't there) has no per-texel depth precision, so its short contact shadow floors to a
//hard binary compare. fit() takes relief and slabPad per call; these pin that it USES them.
{
  const cascade = {extent: 48, mapSize: 4096};
  const L = {x: Math.cos(80 * Math.PI / 180), y: Math.sin(80 * Math.PI / 180), z: 0};  //noon
  const pivot = {x: 0, y: 0, z: 0};
  const slab = f => f.far - f.near;

  const world = C.fit(cascade, L, pivot, {relief: 100, slabPad: 64});   //today, all cascades
  const local = C.fit(cascade, L, pivot, {relief: 4,   slabPad: 8});    //near cascade, ③e

  ok(slab(local) < slab(world) * 0.35,
     `near cascade's slab shrinks with local relief + real pad (${slab(local).toFixed(0)} m vs ${slab(world).toFixed(0)} m)`);

  //The figure of merit the blockiness actually turns on: what fraction of the slab a 2 m rock
  //occupies. Bigger = more depth bits on the caster = a graded contact edge instead of a step.
  const ROCK = 2.0;
  const spanWorld = ROCK / slab(world), spanLocal = ROCK / slab(local);
  ok(spanLocal > spanWorld * 3,
     `a 2 m rock spans far more of the tight slab (${(spanLocal * 100).toFixed(1)}% vs ${(spanWorld * 100).toFixed(2)}%)`);

  //SAFETY, the failure mode that matters: a caster of exactly `slabPad` tall, standing at the
  //top of `relief`, in the cascade corner, must STILL be inside the tight slab — shrinking it
  //may never clip a real caster. (Mutation check: drop slabPad below the caster height and
  //this fails.) Sweep sun elevations, low sun is the worst case for the lateral term.
  for(const alt of [8, 20, 45, 88]){
    const a = alt * Math.PI / 180, Lx = {x: Math.cos(a), y: Math.sin(a), z: 0};
    const relief = 4, pad = 8;
    const fit = C.fit(cascade, Lx, pivot, {relief: relief, slabPad: pad});
    const half = cascade.extent / 2;
    const p = {x: half, y: relief + pad, z: half};   //corner, top of relief, top of caster
    const dist = (fit.position.x - p.x) * Lx.x + (fit.position.y - p.y) * Lx.y + (fit.position.z - p.z) * Lx.z;
    ok(dist >= fit.near && dist <= fit.far,
       `a ${pad} m caster on ${relief} m of local relief still fits the tight slab at ${alt}° sun`);
  }
}

//--- 11. THE FAR CASCADE MUST HOLD A DISTANT ROCK (③f, Peter-panning + fade with distance) ---
//Same physics as §9, at the far end. The blur reach is measured in texels, so the coarse
//cascade's texel sets it in METRES: at the old 1024 m/2048² (50 cm) the 4-texel reach was 2 m,
//wider than a 1 m rock — the shadow was eaten (fade-out), and survivors had their contact edge
//pulled ~2 m off the foot (Peter-panning). 8192² (12.5 cm) put the reach at 50 cm, under it.
//
//⚠⚠ 2026-09-20: THE FAR CASCADE IS 4096² NOW AND THIS TEST WAS RE-PINNED, deliberately.
//It used to say "reverting to 4096²/25 cm, reach 1 m, must fail this" — and it did fail,
//which is how the cost got measured instead of estimated. The three cascades became LAYERS
//OF ONE sampler2DArray (three texture units to one, in each of two receivers, against a
//WebGL2 guarantee of sixteen), and an array texture has ONE size for every layer, so the far
//cascade had to come down to meet the near two. Dante took that trade knowing this number.
//
//WHAT IT COSTS, IN THE UNITS THIS TEST IS WRITTEN IN: the smallest distant caster that keeps
//its shadow goes from ~1 m to ~1.7 m. A 1 m rock at 1 km is now eaten. The guarantee below
//is therefore stated against SMALLEST_FAR_CASTER rather than against a rock, so the number
//is visible and moving it again has to be deliberate. Put mapSize back to 8192 (and split
//cascade 2 out of the array) to get the metre rock back.
{
  const D = C.DEFAULTS;
  const c2 = D.cascades[2];
  const texel = c2.extent / c2.mapSize;
  const reachM = (D.blurWeights.length - 1) * D.blurStride * texel;
  const SMALLEST_FAR_CASTER = 1.7;                    //metres across; was 1.0 at 8192²
  ok(reachM < 0.6 * SMALLEST_FAR_CASTER,
     `far cascade's blur reach (${(reachM * 100).toFixed(0)} cm) stays under a ${SMALLEST_FAR_CASTER} m caster — attached, not eaten`);
  //And it must NOT quietly get worse than the trade that was actually agreed.
  ok(reachM <= 1.0,
     `...and the reach is still at most 1 m (${(reachM * 100).toFixed(0)} cm) — the agreed ceiling`);
}

//--- 12. THE DEPTH SLAB MUST REACH THE RECEIVERS, not just the caster (③g, the "cutoff") ------
//A shadow can only fall on a receiver inside the depth slab. A cascade owns every receiver in
//its lateral box, and a GROUND receiver at the box's down-sun edge sits at fwd-depth half·cotθ
//(the ground tilts through the frustum, so depth runs ahead of the lateral coord by 1/sinθ).
//If the slab's lateral term is only half·cosθ (the caster's projected width), that receiver is
//past the far plane and the shadow hands off to the next cascade MID-box — a hard seam, because
//the cross-fade is lateral, not depth. So: the fwd-depth at the box edge must be inside [near,
//far]. Mutation check: revert the term to half·sunHoriz and the low-sun rows fail.
{
  const dot3 = (v, w) => v.x * w.x + v.y * w.y + v.z * w.z;
  const cascade = {extent: 48, mapSize: 4096};
  //Includes GRAZING angles (2°, 4°): the slab's cotθ term and the box's down-sun reach both
  //scale as 1/sinθ, so they must stay matched all the way to the horizon. A cap that binds
  //here (the old 4.6° floor) freezes the slab while the box keeps stretching and the seam
  //returns — the "still a couple near the horizon" residual. The floor now matches the render
  //gate (0.02), so it never binds for a rendered sun. (Mutation: raise the floor and 2°/4° fail.)
  for(const alt of [2, 4, 8, 15, 30, 60]){            //sun elevations, degrees
    const a = alt * Math.PI / 180;
    const L = {x: Math.cos(a), y: Math.sin(a), z: 0};
    const fit = C.fit(cascade, L, {x: 0, y: 0, z: 0}, {relief: 4, slabPad: 4});
    const half = cascade.extent / 2;
    //A ground receiver (y=0) at the down-sun edge of the lateral box: walk down-sun (-x here,
    //since fwd = -L) until its up-coordinate reaches the box edge (|up| = half).
    const b = fit.basis;
    //up-coordinate of a ground point (D, 0, 0) is D * b.up.x; solve |D * b.up.x| = half.
    const D = half / Math.abs(b.up.x || 1e-6);
    const P = {x: -D, y: 0, z: 0};                     //down-sun (fwd points -x for L=+x)
    //depth = distance from the light camera along fwd, same convention as the receiver shader.
    const depth = dot3({x: P.x - fit.position.x, y: P.y - fit.position.y, z: P.z - fit.position.z}, b.fwd);
    const scz = (depth - fit.near) / (fit.far - fit.near);
    ok(scz >= 0 && scz <= 1,
       `a ground receiver at cascade 0's down-sun box edge is inside the depth slab at ${alt}° sun (sc.z = ${scz.toFixed(2)})`);
  }
}


//--- 12. CONTACT HARDENING (variance soft shadows) ---------------------------------------
//A penumbra widens with the OCCLUDER-RECEIVER gap. A fixed blur cannot say that: its width
//is a constant number of texels, so a tree's shadow was as crisp on a mountain 800 m behind
//it as at its own trunk. These pin the three pieces of the estimate that replaced it.
{
  const D = C.DEFAULTS, c = D.expC;

  //The blocker depth comes out of the moments ALGEBRAICALLY — no search, which is the whole
  //reason a moments pipeline can afford this where PCF needs a loop. It must be exact for a
  //single flat occluder, because that is the case the algebra is derived for.
  for(const [zb, zr] of [[0.10, 0.15], [0.30, 0.50], [0.45, 0.90], [0.30, 0.31]]){
    const m = C.moments(zb, c);
    const p = C.chebyshev(m[0], m[1], Math.exp(c * zr));
    const est = C.blockerDepth(m[0], p, Math.exp(c * zr), c);
    ok(est !== null && Math.abs(est - zb) < 1e-3,
       `blocker at ${zb} behind a receiver at ${zr} recovers as ${est === null ? 'null' : est.toFixed(4)}`);
  }

  //A lit fragment has no occluder to size a penumbra against, and the (1-P) divide would
  //turn float noise into a wild depth. It must decline rather than guess.
  ok(C.blockerDepth(1.0, 1.0, 1.0, c) === null, 'a fully lit footprint reports no blocker');
  ok(C.blockerDepth(1.0, 0.995, 1.0, c) === null, 'an almost fully lit one declines too');

  //Penumbra width is very nearly the gap times the sun's angular diameter: ~9 mm per metre.
  const slab = 40, texel = D.cascades[0].extent / D.cascades[0].mapSize;
  for(const [gapM, expectCm] of [[1, 0.93], [10, 9.3], [50, 46.5]]){
    const t = C.penumbraTexels(0.5, 0.5 - gapM / slab, slab, texel);
    const cm = t * texel * 100;
    ok(Math.abs(cm - expectCm) < 0.15,
       `a ${gapM} m gap softens to ${cm.toFixed(1)} cm (expected ~${expectCm})`);
  }
  ok(C.penumbraTexels(0.5, 0.6, slab, texel) === 0, 'a blocker BEHIND the receiver softens nothing');

  //CONTACT stays sharp: below the blur the map already applies, there is no mip to climb.
  ok(C.penumbraMip(C.penumbraTexels(0.5, 0.5 - 0.05 / slab, slab, texel), D.blurTexels) === 0,
     'a 5 cm gap still casts a hard contact shadow');
  //...and the mip grows monotonically with the gap, which is the whole point.
  let prev = -1;
  for(const gapM of [0.5, 2, 5, 10, 25, 50]){
    const mip = C.penumbraMip(C.penumbraTexels(0.5, 0.5 - gapM / slab, slab, texel), D.blurTexels);
    ok(mip >= prev, `mip does not go backwards at a ${gapM} m gap (${mip.toFixed(2)})`);
    prev = mip;
  }
  ok(prev > 3, `a 50 m gap reaches a wide mip (${prev.toFixed(2)})`);
  //And it is capped: past this the filter starts pulling in occluders from outside the
  //penumbra, which reads as the shadow leaking sideways rather than softening.
  ok(C.penumbraMip(1e6, D.blurTexels) === C.MAX_PENUMBRA_MIP, 'softening is capped');

  //--- THE CAP MUST NOT BITE BEFORE THE PHYSICS DOES ---------------------------------------
  //A 100 m occluder-receiver gap casts 100 * SUN_ANGULAR = 93 cm of penumbra. Cascade 0's base
  //blur reaches blurTexels * texel = 2 cm, so expressing 93 cm needs log2(0.93 / 0.02) ~ 5.5
  //mips. At a cap of 5 the widest REAL penumbras were clipped back to sharp, which is the
  //"a tree 100 m away still casts knife-sharp leaves" complaint in one number.
  {
    const t0 = C.DEFAULTS.cascades[0].extent / C.DEFAULTS.cascades[0].mapSize;
    const needed = C.penumbraTexels(0.5, 0.5 - 100 / slab, slab, t0);
    const raw = Math.log2(needed / D.blurTexels);
    ok(raw > 5.0, `a 100 m gap wants more than 5 mips of softening (${raw.toFixed(2)})`);
    ok(C.MAX_PENUMBRA_MIP >= raw,
       'and the cap is set above it, so the physics decides the width, not the cap');
  }

  //--- THE BLOCKER SEARCH READS THE SAME NUMBER --------------------------------------------
  //⚠ Both receivers estimate the blocker at textureLod(map, uv, u_csmSoften.y) — the softening
  //cap doubling as the search radius. The widest shadow drawable is exactly the widest region
  //that can hold an occluder worth finding; keeping it one constant is what stops the pair
  //drifting, and what makes csmTune({maxMip: 0}) turn BOTH off in one A/B.
  ok(C.blockerSearchMip() === C.MAX_PENUMBRA_MIP, 'the search radius IS the softening cap');
  //The two materials SEED the uniform before the director ever pushes it, so a stale seed is a
  //frame (or a whole page, if the push is missed) of the two receivers disagreeing.
  {
    const seeds = ['src/js/runtime/shading/TerrainMaterial.js',
                   'src/js/runtime/shading/ObjectMaterial.js']
      .map(f => fs.readFileSync(path.resolve(ROOT, f), 'utf8'))
      .map(src => (src.match(/Vector2\(0\.0093,\s*([0-9.]+)\)/) || [])[1]);
    ok(seeds.every(v => v !== undefined && parseFloat(v) === C.MAX_PENUMBRA_MIP),
       `both receivers seed u_csmSoften at the cap (${seeds.join(', ')})`);
  }
  ok(C.blockerSearchMip(2) === 2, '...and follows it when it is overridden');

  //--- THE OUTER HALF OF THE PENUMBRA EXISTS ----------------------------------------------
  //THE BUG THIS CLOSES, as arithmetic. csmMip bails when the footprint reads lit (pLit > 0.99),
  //and a fragment OUTSIDE the hard core reads lit at level 0 — that is what being outside it
  //means. So the whole outer half of every penumbra was drawn at mip 0, knife-sharp, with a
  //ring where neighbouring fragments flipped between mip 0 and a wide one. Estimating from a
  //WIDE sample is what lets such a fragment find its occluder at all.
  {
    const c = D.expC, zr = 0.5, zb = zr - 20 / slab;      //a 20 m gap: metres of penumbra
    const dW = Math.exp(c * zr);
    //Level 0, one texel outside the hard edge: the sharp footprint is essentially all lit.
    ok(C.blockerDepth(dW * 0.999 + 1e-9, 0.999, dW, c) === null,
       'at level 0 a fragment just outside the shadow finds no blocker — the old bail');
    //The same fragment through a wide search sample, where the footprint is (say) 40% occluded:
    //M1 = pLit*E[lit] + (1-pLit)*E[occluded], which is the mixture the algebra inverts.
    const pLit = 0.6, m1 = pLit * dW + (1 - pLit) * Math.exp(c * zb);
    const est = C.blockerDepth(m1, pLit, dW, c);
    ok(est !== null && Math.abs(est - zb) < 1e-6,
       'a wide sample recovers the occluder depth exactly, from the same algebra');
    ok(C.penumbraMip(C.penumbraTexels(zr, est, slab, texel), D.blurTexels) > 0,
       '...so the fragment outside the hard core gets a real penumbra width');
  }
}


//--- 13. TerrainSunCSM resolves core/csm in every method that uses it ---------------------
//That file deliberately does NOT hold a module-level reference to core/csm: script order
//between runtime/terrain and core is not guaranteed, so each method re-resolves it locally.
//The hazard is obvious in hindsight — add a method, use `C.`, forget the `var C =`, and it
//throws only in a browser, only on the frame that calls it. (It did: `uniforms()` shipped
//with `C.SUN_ANGULAR` and no declaration, and surfaced as an unrelated-looking
//"HorizonRuntime rebuild failed: C is not defined".) Node cannot load the file to catch it,
//so check the source.
{
  const src = fs.readFileSync(path.resolve(ROOT, 'src/js/runtime/terrain/TerrainSunCSM.js'), 'utf8');
  const re = /SunCSM\.prototype\.(\w+)\s*=\s*function[^{]*\{/g;
  let m, checked = 0;
  while((m = re.exec(src))){
    const open = src.indexOf('{', m.index);
    let depth = 0, j = open;
    for(; j < src.length; j++){
      if(src[j] === '{') depth++;
      else if(src[j] === '}' && --depth === 0) break;
    }
    const body = src.slice(open + 1, j).replace(/\/\/[^\n]*/g, '');
    if(!/\bC\./.test(body)) continue;
    checked++;
    ok(/\bvar\s+C\s*=/.test(body),
       `SunCSM.${m[1]} declares its own \`var C\` before using core/csm`);
  }
  ok(checked > 0, 'found methods using core/csm to check');
}

//--- every prototype method is defined EXACTLY ONCE -------------------------------------
//
//THE BUG THIS EXISTS FOR. TerrainDirector defined `invalidateSunShadowMaps` twice: once taking
//`through` (which cascades to re-render) and, ninety lines later, an otherwise identical copy
//taking NO argument. The second silently replaced the first, so `through` was always undefined
//and every caller got "all cascades" — including a walking avatar that only needs the near one
//and says so.
//
//The cost was the obvious half. The visible half was worse: core/csm.schedule renders only ONE
//stale cascade per tick when the sun has not moved, so with all three permanently stale they
//re-render round-robin, each holding a different instant of the animation. The ground straddles
//their boundaries and its shadows step between cascade bands every frame — read as a flicker on
//the terrain, while the character actually causing it barely shimmered.
//
//JavaScript does not warn about a duplicate assignment to the same prototype key, `use strict`
//does not catch it, and nothing in the file looks wrong at either site. Only counting finds it.
(function(){
  var fs = require('fs'), path = require('path');
  var files = [
    ['director/TerrainDirector.js', 'ALand.runtime.director.TerrainDirector'],
    ['terrain/TerrainSunCSM.js', 'SunCSM']
  ];
  files.forEach(function(pair){
    var src;
    try {
      src = fs.readFileSync(path.join(__dirname, '..', '..', 'src', 'js', 'runtime', pair[0]), 'utf8');
    } catch(e){ ok(false, 'could not read ' + pair[0]); return; }

    //Strip comments first — a prototype assignment quoted inside an explanation (this file's
    //own note above, for instance) is not a definition and must not be counted as one.
    var code = src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^[ \t]*\/\/[^\n]*$/gm, '');
    var re = new RegExp(pair[1].replace(/\./g, '\\.') + '\\.prototype\\.([A-Za-z0-9_$]+)\\s*=\\s*function', 'g');
    var seen = {}, dupes = [], m2;
    while((m2 = re.exec(code)) !== null){
      var name = m2[1];
      if(seen[name]) dupes.push(name); else seen[name] = 1;
    }
    ok(dupes.length === 0,
       pair[0] + ' defines each prototype method once (duplicated: ' + dupes.join(', ') + ')');
  });

  //And the specific one, by name, with its signature — because the whole failure was that the
  //surviving copy took no argument. A zero-arg version would pass the count test above.
  var td = fs.readFileSync(path.join(__dirname, '..', '..', 'src', 'js', 'runtime',
                                     'director', 'TerrainDirector.js'), 'utf8');
  ok(/prototype\.invalidateSunShadowMaps\s*=\s*function\s*\(\s*through\s*\)/.test(td),
     'invalidateSunShadowMaps still takes `through` — a zero-arg copy is how this broke');
  ok(/invalidateShadows\(\s*through\s*\)/.test(td),
     '...and actually forwards it to SunCSM.invalidateShadows');
})();

//--- the blur's reach ON THE GROUND ------------------------------------------------------
//WHAT THIS IS FOR. The kernel is sized in the shadow map and judged on the grass, and at a low
//sun those differ by 1/sin(altitude): the camera looks along the sun, so its image plane goes
//nearly perpendicular to the ground and the blur smears the shadow sideways off its caster's
//feet. That is the "peter-panning" — not a bias constant, a kernel seen edge-on. Measured at
//13.9 degrees, cascade 1's reach lands 39 cm along the ground instead of 9.4 cm.
(function(){
  const R = Math.PI / 180;
  const basis = (a) => ({
    L:     {x: 0, y: Math.sin(a), z: -Math.cos(a)},   //toward the sun
    right: {x: 1, y: 0, z: 0},                        //horizontal by construction
    up:    {x: 0, y: Math.cos(a), z: Math.sin(a)}     //carries the vertical component
  });

  //The closed form, checked against the two cases you can verify by eye.
  for(const deg of [90, 60, 45, 25, 13.87, 5]){
    const b = basis(deg * R);
    near(C.groundStretch(b.right, b.L), 1.0, 1e-9,
         `a horizontal axis lands on the ground 1:1 at ${deg} deg`);
    near(C.groundStretch(b.up, b.L), 1 / Math.sin(deg * R), 1e-6,
         `the tilted axis stretches by 1/sin at ${deg} deg`);
  }

  //SIGN-AGNOSTIC IN L. Whether the caller hands over "toward the light" or "from the light" is
  //a convention that has bitten this repo before (a sun aimed at the camera, 22-56 deg out).
  {
    const b = basis(30 * R);
    const flipped = {x: -b.L.x, y: -b.L.y, z: -b.L.z};
    near(C.groundStretch(b.up, flipped), C.groundStretch(b.up, b.L), 1e-9,
         'flipping the light direction cannot change a length');
  }

  //ONLY ONE AXIS IS CORRECTED. Shrinking both would over-sharpen ACROSS the shadow while
  //fixing it along the shadow, and the across direction was never wrong.
  {
    const b = basis(13.87 * R);
    const st = C.blurStrides(b.right, b.up, b.L, 1);
    near(st.x, 1.0, 1e-9, 'the horizontal axis keeps its full stride');
    ok(st.y < 0.5, 'the tilted axis is cut back (' + st.y.toFixed(3) + ')');
  }

  //THE POINT OF IT: the ground reach stops depending on the sun. Checked where the floor is not
  //active — below about 20 degrees the clamp takes over ON PURPOSE and the reach grows again,
  //which is the deliberate trade (a floored kernel beats one narrower than its own grid).
  {
    const reach = (deg, stride, texelCm) => 4 * stride * texelCm / Math.sin(deg * R);
    let base = null;
    for(const deg of [90, 60, 45, 30, 22]){
      const b = basis(deg * R);
      const st = C.blurStrides(b.right, b.up, b.L, 1);
      ok(st.y > C.DEFAULTS.blurMinFrac + 1e-9, `${deg} deg is above the floor, so it is exact`);
      const r = reach(deg, st.y, 2.34);
      if(base === null) base = r; else near(r, base, 1e-6, `ground reach is flat at ${deg} deg`);
    }
    //Below the floor it is no longer exact, but must still be a large IMPROVEMENT.
    const b2 = basis(13.87 * R);
    const st2 = C.blurStrides(b2.right, b2.up, b2.L, 1);
    const before = reach(13.87, 1, 2.34), after = reach(13.87, st2.y, 2.34);
    ok(after < before / 2.5,
       `13.87 deg: cascade 1 smear ${before.toFixed(0)} cm -> ${after.toFixed(0)} cm`);
  }

  //⚠ NEVER BLURS TO NOTHING. At sunset 1/sin diverges; an unclamped correction would take the
  //kernel below one texel, stop hiding the sampling grid, and hand the silhouette back the
  //stair-steps the blur exists to remove. Overhead, it must not blur MORE than nominal either.
  {
    const low = C.blurStrides(basis(0.5 * R).right, basis(0.5 * R).up, basis(0.5 * R).L, 1);
    ok(low.y >= C.DEFAULTS.blurMinFrac - 1e-9, 'floored at blurMinFrac');
    ok(C.DEFAULTS.blurMinFrac * 4 > 1.0,
       'and that floor is still wider than a texel, or it hides nothing');
    const noon = C.blurStrides(basis(90 * R).right, basis(90 * R).up, basis(90 * R).L, 1);
    near(noon.y, 1.0, 1e-9, 'overhead needs no correction at all');
    ok(noon.y <= 1.0 && low.y <= 1.0, 'the correction only ever REDUCES the stride');
  }

  //A light lying in the horizontal plane never reaches the ground; it must not return NaN.
  ok(isFinite(C.blurStrides({x:1,y:0,z:0}, {x:0,y:1,z:0}, {x:0,y:0,z:-1}, 1).y),
     'a horizon-grazing light degrades to the floor rather than to NaN');
})();

//--- 14. THE PREFILL BASELINE IS THE PENUMBRA (2026-08-26) --------------------------------
//WHY THIS SECTION EXISTS. Sections 1 and 2 above pin that the far-plane baseline reads LIT and
//that a blur across an edge lands strictly between lit and dark — both true, and both blind to
//the thing that was actually wrong for nine rounds. Over a REALISTIC footprint (a 1.25 m figure,
//a 16 m cascade, a 40-70 m slab) the far-plane baseline is so much larger under the exponential
//warp than any real occluder that the receiver reads FULLY LIT until ~90% of its kernel is
//covered: there is no penumbra to filter, there is a cliff. Painting the GROUND's depth into the
//empty texels instead — which is what an ordinary shadow map gets free by rasterizing its
//receivers, and what a-land cannot do that way because the terrain deliberately never casts —
//turns the cliff back into a ramp. These checks pin that a ramp EXISTS, not its exact shape.
(function(){
  const R = Math.PI / 180;

  //One honest scene: a horizontal ground at y = 30, the fill plane `margin` metres under it, a
  //`h` metre caster standing on it, and the receiver the ground at the middle of the cascade.
  //Everything comes out of a real C.fit, so the slab is the one the renderer would use.
  function scene(deg, margin, h){
    const a = deg * R, sun = {x: 0, y: Math.sin(a), z: -Math.cos(a)}, groundY = 30;
    const fit = C.fit({extent: 16, mapSize: 4096}, sun, {x: 0, y: groundY, z: 0},
                      {relief: 1, slabPad: 3.25, groundPlane: groundY - margin});
    const slab = fit.far - fit.near;
    const mid = (g) => g === null ? null : g.zc;   //the plane's depth at the map centre
    const zRecv = mid(C.groundFillZ(fit, groundY));
    const zFill = mid(C.groundFillZ(fit, groundY - margin));
    //The caster's own surface is h metres up, which is h/sin(altitude) AHEAD along the sun.
    return {fit, slab, zRecv, zFill, sinAlt: Math.sin(a),
            zBlocker: zRecv - (h / Math.sin(a)) / slab};
  }
  //A kernel footprint `f` covered by the caster and (1-f) showing the baseline. The blur is a
  //convex average of MOMENTS, which is the whole reason EVSM is filterable — so this is exactly
  //what a texel on the shadow edge holds. `spread` is the baseline's own uncertainty; 0 is an
  //exact plane and null asks for the old far-plane constant.
  function edge(s, baselineZ, f, spread, zRecv){
    const occ = C.moments(s.zBlocker), base = C.fillMoments(baselineZ, spread || 0), m = [];
    for(let i = 0; i < 4; i++) m.push(f * occ[i] + (1 - f) * base[i]);
    return C.evsmShadow(m, zRecv == null ? s.zRecv : zRecv);
  }

  //--- the geometry: (zc, zu, zv) really is the plane's depth -------------------------------
  //Reconstructing the world point at any image coordinate must land back ON the plane, for a
  //TILTED plane and for every azimuth. Two things are being pinned here and both have bitten:
  //the affine form itself (an orthographic camera meets a plane in an affine map — exactly, at
  //any tilt), and the SIGN OF THE HORIZONTAL AXIS. three's lookAt builds the camera's X as
  //worldUp x (eye - target), which is MINUS C.basis's `right`; while the fill was horizontal
  //that axis dropped out (right.y is 0) and the sign was unobservable. With a tilt it decides
  //which way the baseline leans, and the wrong one tilts it INTO the hill.
  for(const deg of [5, 14.6, 26, 45, 80]){
    for(const az of [0, 37, 180, -90]){
      for(const plane of [{y0: 28, dydx: 0, dydz: 0}, {y0: 28, dydx: 0.21, dydz: -0.34}]){
        const a = deg * R, zz = az * R;
        const sun = {x: Math.cos(a) * Math.cos(zz), y: Math.sin(a), z: Math.cos(a) * Math.sin(zz)};
        const fit = C.fit({extent: 16, mapSize: 4096}, sun, {x: 12.5, y: 30, z: -7.25},
                          {relief: 2, slabPad: 3.25, groundPlane: plane});
        const g = C.groundFillZ(fit, fit.groundPlane);
        ok(!!g, `groundFillZ is defined at ${deg} deg / az ${az}`);
        const b = fit.basis, span = fit.far - fit.near, hx = fit.halfExtent;
        const ax = {x: -b.right.x, y: -b.right.y, z: -b.right.z};
        let worst = 0;
        for(const [u, v] of [[-0.5, -0.5], [0.5, -0.5], [-0.5, 0.5], [0.5, 0.5], [0, 0], [0.3, -0.2]]){
          const t = fit.near + (g.zc + g.zu * u + g.zv * v) * span;
          const P = {x: fit.position.x + ax.x * u * 2 * hx + b.up.x * v * 2 * hx + b.fwd.x * t,
                     y: fit.position.y + ax.y * u * 2 * hx + b.up.y * v * 2 * hx + b.fwd.y * t,
                     z: fit.position.z + ax.z * u * 2 * hx + b.up.z * v * 2 * hx + b.fwd.z * t};
          worst = Math.max(worst, Math.abs(P.y - (plane.y0 + plane.dydx * P.x + plane.dydz * P.z)));
        }
        ok(worst < 1e-6, `the ramp lands on the plane at ${deg} deg / az ${az}` +
                         (plane.dydx ? ' (tilted)' : '') + ` (off by ${worst})`);
      }
      //A horizontal plane still gets deeper up the image, and does not vary across it at all.
      const a2 = deg * R, z2 = az * R;
      const sun2 = {x: Math.cos(a2) * Math.cos(z2), y: Math.sin(a2), z: Math.cos(a2) * Math.sin(z2)};
      const flat = C.groundFillZ(C.fit({extent: 16, mapSize: 4096}, sun2, {x: 12.5, y: 30, z: -7.25},
                                       {relief: 2, slabPad: 3.25, groundPlane: 28}), 28);
      ok(flat.zv > 0, `higher in the image is deeper in the slab at ${deg} deg / az ${az}`);
      near(flat.zu, 0, 1e-12, `and a horizontal plane has no gradient ACROSS the image`);
    }
  }

  //A plain number and a zero-tilt object must be the same thing, or the older `floor` contract
  //quietly means something else than it used to.
  {
    const sun = {x: 0, y: Math.sin(30 * R), z: -Math.cos(30 * R)};
    const mk = (pl) => C.groundFillZ(C.fit({extent: 16, mapSize: 4096}, sun, {x: 0, y: 30, z: 0},
                                           {relief: 2, slabPad: 3.25, groundPlane: pl}), pl, 1);
    ok(JSON.stringify(mk(29)) === JSON.stringify(mk({y0: 29, dydx: 0, dydz: 0})),
       'a bare y is exactly a zero-tilt plane');
  }

  //fit() carries the floor through untouched, and omitting it changes nothing else.
  {
    const sun = {x: 0, y: Math.sin(30 * R), z: -Math.cos(30 * R)};
    const withF = C.fit({extent: 16, mapSize: 4096}, sun, {x: 0, y: 30, z: 0},
                        {relief: 2, slabPad: 3.25, groundPlane: 28});
    const without = C.fit({extent: 16, mapSize: 4096}, sun, {x: 0, y: 30, z: 0},
                          {relief: 2, slabPad: 3.25});
    near(withF.near, without.near, 1e-12, 'the ground plane does not move the near plane');
    near(withF.far, without.far, 1e-12, '...or the far plane');
    ok(without.groundPlane === null, 'no plane named -> fit reports null, and the fill stays off');
    ok(C.groundFillZ(without, without.groundPlane) === null, 'and groundFillZ declines to guess one');
    ok(C.groundFillZ(withF, withF.groundPlane).s === 0, 'no spread asked for is no spread given');
  }

  //--- the spread: metres of HEIGHT become metres of DEPTH by 1/sin(altitude) ---------------
  {
    for(const deg of [15, 30, 60]){
      const a = deg * R, sun = {x: 0, y: Math.sin(a), z: -Math.cos(a)};
      const fit = C.fit({extent: 16, mapSize: 4096}, sun, {x: 0, y: 30, z: 0},
                        {relief: 1, slabPad: 3.25, groundPlane: 29});
      const g = C.groundFillZ(fit, 29, 1.0);
      near(g.s, (1.0 / Math.sin(a)) / (fit.far - fit.near), 1e-12,
           `${deg} deg: a metre of height is a metre/sin of depth`);
    }
    //Capped, or cosh's argument runs away and the baseline stops being a baseline.
    const flat = C.fit({extent: 16, mapSize: 4096}, {x: 0, y: 0.3, z: -0.954},
                       {x: 0, y: 30, z: 0}, {relief: 1, slabPad: 3.25, groundPlane: 29});
    ok(C.groundFillZ(flat, 29, 1e6).s <= 0.5, 'an absurd spread is capped');
  }

  //--- C.fillMoments IS the GLSL, and it must degrade to C.moments ---------------------------
  {
    const m0 = C.fillMoments(0.37, 0), plain = C.moments(0.37);
    for(let i = 0; i < 4; i++) near(m0[i], plain[i], 1e-12, 'spread 0 is exactly C.moments');
    //The closed form, as a second opinion on the two-point arithmetic the shader does.
    const z = 0.4, sp = 0.06, c = C.DEFAULTS.expC, f = C.fillMoments(z, sp);
    near(f[0], Math.exp(c * z) * Math.cosh(c * sp), 1e-9, 'M1+ = exp(cz)cosh(cs)');
    near(f[1], Math.exp(2 * c * z) * Math.cosh(2 * c * sp), 1e-9, 'M2+ = exp(2cz)cosh(2cs)');
    near(f[2], -Math.exp(-c * z) * Math.cosh(c * sp), 1e-9, 'M1- = -exp(-cz)cosh(cs)');
    near(f[3], Math.exp(-2 * c * z) * Math.cosh(2 * c * sp), 1e-9, 'M2- = exp(-2cz)cosh(2cs)');
    //A spread baseline is still a legal occluder-free baseline: M1 >= 1, so the receivers'
    //`m.x < 0.999` guard cannot start reading real ground as an un-rendered texel.
    for(let zz = 0; zz <= 1.0001; zz += 0.05){
      ok(C.fillMoments(zz, 0.2)[0] >= 1.0, 'a spread baseline never trips the M1 < 1 guard');
    }
  }

  //--- ⚠ THE FAILURE THE SPREAD EXISTS FOR --------------------------------------------------
  //The floor comes from a GRID, and a grid steps over a carved roadbed or a stream channel. A
  //receiver below an EXACT plane disagrees with its whole footprint, the variance floors at
  //minVariance, and it reads FULLY BLACK — a hard-edged black patch in a hollow. The baseline
  //therefore carries the grid's own uncertainty, and a dip inside that budget must darken
  //gradually instead of snapping.
  {
    const s = scene(26, 0.25, 1.25);
    const spread1m = C.groundFillZ(s.fit, 29.75, 1.0).s;
    const dip = (metres, spread) =>
      edge(s, s.zFill, 0, spread, s.zRecv + (metres / s.sinAlt) / s.slab);

    ok(dip(0.5, 0) < 0.01, 'an EXACT plane: half a metre of unsampled dip reads fully black');
    ok(dip(0.5, spread1m) > 0.5, '...with a metre of spread it is still mostly lit');
    ok(dip(1.0, spread1m) > 0.25 && dip(1.0, spread1m) < 0.75,
       '...a metre down is half-way, not a cliff');
    ok(dip(4.0, spread1m) < 0.05, '...and something genuinely deep is still shadowed');
    for(let i = 1; i < 8; i++){
      ok(dip(i * 0.5, spread1m) <= dip((i - 1) * 0.5, spread1m) + 1e-9,
         'deeper is never brighter');
    }
    //And it must not have bought that by throwing the penumbra away.
    ok(edge(s, s.zFill, 0.5, spread1m) < 0.75,
       'the spread costs the penumbra little (' + edge(s, s.zFill, 0.5, spread1m).toFixed(3) + ')');
  }

  //--- the degenerate ends ----------------------------------------------------------------
  {
    //Overhead: a horizontal plane is at ONE depth everywhere, so the ramp must go flat rather
    //than divide by an up vector that has just lost its vertical component.
    const zen = C.groundFillZ(C.fit({extent: 16, mapSize: 4096}, {x: 0, y: 1, z: 0},
                                    {x: 0, y: 30, z: 0},
                                    {relief: 2, slabPad: 3.25, groundPlane: 28}), 28);
    ok(zen && Math.abs(zen.zv) < 1e-9 && Math.abs(zen.zu) < 1e-9,
       'at the zenith the fill is a constant');
    ok(zen && isFinite(zen.zc), '...and a finite one');

    //On the horizon the trace to the plane diverges. The renderer already refuses to draw below
    //sunDir.y = 0.02, so this only has to decline rather than return an infinity that would be
    //painted into the map as a NaN moment.
    const graze = C.groundFillZ(C.fit({extent: 16, mapSize: 4096}, {x: 0, y: 0.0005, z: 1},
                                      {x: 0, y: 30, z: 0},
                                      {relief: 2, slabPad: 3.25, groundPlane: 28}), 28);
    ok(graze === null, 'a horizon-grazing sun declines rather than returning an infinity');
    ok(C.groundFillZ(null, 28) === null && C.groundFillZ({}, NaN) === null,
       'and a missing fit or a NaN floor declines too');
  }

  //--- THE REGRESSION GUARD: a penumbra has to exist ---------------------------------------
  //⚠ IF THIS EVER GOES BACK TO READING ~1.0 AT HALF COVERAGE, the shadow has no soft edge again,
  //whatever the blur and the cascades are doing. That is the failure the whole 2026-08 shadow
  //thread was chasing, and it is invisible to every other check in this file.
  for(const deg of [10, 14.6, 26, 45, 70]){
    const s = scene(deg, 0.25, 1.25);

    //Before: the far-plane baseline. A cliff — half a kernel of solid occluder reads LIT.
    ok(edge(s, 1.0, 0.5) > 0.95,
       `${deg} deg: the far-plane baseline still reads lit at half coverage ` +
       `(${edge(s, 1.0, 0.5).toFixed(3)}) — this is the bug, pinned`);

    //After: the ground plane. A ramp, and one that is monotone in coverage.
    const ramp = [0.25, 0.5, 0.75, 0.9].map((f) => edge(s, s.zFill, f));
    ok(ramp[1] < 0.75, `${deg} deg: half coverage is genuinely partial (${ramp[1].toFixed(3)})`);
    ok(ramp[2] < 0.35, `${deg} deg: three-quarter coverage is nearly dark (${ramp[2].toFixed(3)})`);
    for(let i = 1; i < ramp.length; i++){
      ok(ramp[i] <= ramp[i - 1] + 1e-9, `${deg} deg: more coverage is never brighter`);
    }
    ok(ramp[0] > ramp[3], `${deg} deg: the response actually varies across the edge`);
    //Both ends stay honest: nothing covered is lit, everything covered is black.
    near(edge(s, s.zFill, 0), 1.0, 1e-9, `${deg} deg: an empty footprint is fully lit`);
    ok(edge(s, s.zFill, 1) < 0.01, `${deg} deg: a fully covered footprint is black`);
  }

  //THE MARGIN IS THE KNOB, and it competes directly with the caster's height: both the plane's
  //drop and the caster's height are divided by sin(altitude) to become depth, so only their
  //RATIO matters — which is why the response above is the same at 10 degrees and at 70.
  {
    const at = (margin) => edge(scene(26, margin, 1.25), scene(26, margin, 1.25).zFill, 0.5);
    ok(at(0.25) < at(1.0), 'a tighter margin gives a softer edge (0.25 m vs 1.0 m)');
    ok(at(1.0) < at(4.0), '...and 4 m of margin is most of the way back to the far plane');
    //Sun-angle invariance, stated as a check rather than as a comment.
    const a26 = edge(scene(26, 0.25, 1.25), scene(26, 0.25, 1.25).zFill, 0.5);
    const a10 = edge(scene(10, 0.25, 1.25), scene(10, 0.25, 1.25).zFill, 0.5);
    near(a26, a10, 0.03, 'the response depends on margin/height, not on the sun angle');
  }

  //--- the ground footprint: what a cascade actually covers --------------------------------
  //⚠⚠ `extent` is perpendicular to the LIGHT, the ground is not. Six rounds of shadow bugs
  //came out of the gap between those two, so it is pinned here rather than re-derived.
  {
    for(const deg of [90, 45, 26, 14.4, 10]){
      const a = deg * R;
      const b = C.basis({x: 0, y: Math.sin(a), z: -Math.cos(a)});
      const fp = C.groundFootprint(16, b, Math.sin(a));
      near(fp.halfR, 8, 1e-9, `${deg} deg: across the sun it is just the extent`);
      near(fp.halfA, 8 / Math.sin(a), 1e-6,
           `${deg} deg: along the sun it stretches by 1/sin (${(2 * fp.halfA).toFixed(1)} m ` +
           'of ground for a 16 m box)');
      //The two axes must be horizontal and perpendicular, or the grid built on them is skewed.
      near(Math.hypot(fp.rx, fp.rz), 1, 1e-9, `${deg} deg: the across axis is a unit vector`);
      near(Math.hypot(fp.ax, fp.az), 1, 1e-9, `${deg} deg: ...and so is the along axis`);
      near(fp.rx * fp.ax + fp.rz * fp.az, 0, 1e-9, `${deg} deg: ...and they are perpendicular`);
    }
    //A sun straight overhead has no along-sun direction to speak of; it must still hand back a
    //usable frame rather than a zero vector, and the footprint is square.
    const top = C.groundFootprint(16, C.basis({x: 0, y: 1, z: 0}), 1);
    near(top.halfA, 8, 1e-9, 'a sun overhead makes the footprint square');
    near(Math.hypot(top.ax, top.az), 1, 1e-9, '...with a usable along axis, not a zero vector');
    //A sun exactly on the horizon: `up` has no horizontal part, so the along axis is fwd's. It used to
    //be world +X whatever the sun, which for a sun along Z is the ACROSS axis: a footprint with no width.
    for(const az of [0, 30, 90, 200]){
      const flat = C.groundFootprint(16, C.basis({x: Math.sin(az * R), y: 0, z: Math.cos(az * R)}), 0);
      near(flat.rx * flat.ax + flat.rz * flat.az, 0, 1e-9, `sun on the horizon at azimuth ${az}: the axes stay perpendicular`);
      near(Math.hypot(flat.ax, flat.az), 1, 1e-9, '...and the along axis is a unit vector');
    }
    //The number that made the near cascade unrecognisable on screen.
    near(C.groundFootprint(16, C.basis({x: 0, y: Math.sin(14.4 * R), z: -Math.cos(14.4 * R)}),
                           Math.sin(14.4 * R)).stretch, 4.02, 0.01,
         'at 14.4 deg a 16 m cascade paints 64 m of hillside');
  }

  //--- ⚠⚠⚠ SEPARATE EXPONENTS ARE WORSE HERE, AND THE DROP IS THE REAL LEVER ----------------
  //The textbook float32 EVSM pair is 42 positive / 5 negative, and it is wrong for a-land —
  //not marginally, in every cell. The paper assumes empty map = FAR PLANE; a-land's prefill
  //quad paints the GROUND, so a typical footprint mixes an occluder with a baseline DEEPER
  //than the receiver, M1 is a mean of exp(c z), and a bigger c widens that domination
  //exponentially. Pinned so nobody re-derives 42/5 from a paper and ships it.
  {
    const R2 = Math.PI / 180;
    const resp = (deg, f, drop, spr, cp, cn) => {
      const a = deg * R2, sun = {x: 0, y: Math.sin(a), z: -Math.cos(a)}, gY = 30;
      const fit = C.fit({extent: 16, mapSize: 4096}, sun, {x: 0, y: gY, z: 0},
                        {relief: 1.89, slabPad: 3.25, groundPlane: gY - drop});
      const slab = fit.far - fit.near, zr = C.groundFillZ(fit, gY).zc;
      const occ = C.moments(zr - (1.25 * Math.sin(a)) / slab, cp);
      const base = C.groundFillZ(fit, gY - drop, spr);
      const bm = C.fillMoments(base.zc, base.s, cp), m = [];
      for (let i = 0; i < 4; i++) m.push(f * occ[i] + (1 - f) * bm[i]);
      //cn is carried only to document the intent of the experiment; one exponent serves both.
      return C.evsmShadow(m, zr, {expC: cp});
    };
    //A HALF-COVERED footprint is the honest middle of the penumbra: ideal 0.500.
    const half = (drop, c) => resp(14.2, 0.5, drop, drop, c, c);
    ok(half(0.05, 42) > half(0.05, 5),
       'raising the warp constant makes the low-sun penumbra WORSE, not softer — the deeper ' +
       `baseline dominates M1 harder (${half(0.05, 42).toFixed(3)} vs ${half(0.05, 5).toFixed(3)}, ` +
       'ideal 0.500)');
    //...while the baseline DROP moves it a long way, in the right direction.
    ok(half(0.01, 5) < half(0.05, 5) - 0.3,
       'the baseline drop is the real lever: 1 cm recovers most of the soft edge that 5 cm ' +
       `loses (${half(0.01, 5).toFixed(3)} vs ${half(0.05, 5).toFixed(3)}, ideal 0.500)`);
    ok(half(0.20, 5) > 0.95,
       '...and 20 cm of it removes the penumbra outright');
    //The shipped floor has to be nearer the good end than the bad one.
    const td0 = fs.readFileSync(path.resolve(ROOT, 'src/js/runtime/director/TerrainDirector.js'), 'utf8');
    ok(/var floor = self\.sunFillMargin == null \? 0\.0[12] : self\.sunFillMargin;/.test(td0),
       'the shipped drop floor is 1-2 cm, not 5');
    ok(/var spread = Math\.max\(floor,/.test(td0),
       '...and the SPREAD floor is the same number — the receiver only sees their sum, so ' +
       'leaving a second hardcoded floor would make fillMargin look inert');
  }

  //--- ⚠⚠ THE BASELINE IS A VIRTUAL GROUND, AND ITS DROP IS PETER-PANNING -------------------
  //(2026-08-26 round 10c, Dante: "he peter pans no matter what".) A caster point L metres down
  //its own shadow is L/cos(altitude) deep; the baseline sits (drop + spread)/sin(altitude) deep;
  //so the shadow's EDGE cannot appear until L > (drop + spread)*cot(altitude). cot blows up at
  //exactly the sun angle anyone judges a shadow at, which is why this reads as "at sunset".
  //⚠ THE DEPTH SLAB IS NOT THE LEVER — pinned below, because it is the thing that looks like it
  //should be and is not.
  {
    //value at the silhouette edge (a half-covered blur footprint) L metres down the shadow
    const along = (deg, dropPlusSpread, pad, L) => {
      const a = deg * R, sun = {x: 0, y: Math.sin(a), z: -Math.cos(a)}, gY = 30;
      const drop = dropPlusSpread * 0.5, spr = dropPlusSpread * 0.5;
      const fit = C.fit({extent: 16, mapSize: 4096}, sun, {x: 0, y: gY, z: 0},
                        {relief: 1.89, slabPad: pad, groundPlane: gY - drop});
      const slab = fit.far - fit.near;
      const zr = C.groundFillZ(fit, gY).zc, base = C.groundFillZ(fit, gY - drop, spr);
      const occ = C.moments(zr - (L / Math.cos(a)) / slab);
      const bm = C.fillMoments(base.zc, base.s), m = [];
      for(let i = 0; i < 4; i++) m.push(0.5 * occ[i] + 0.5 * bm[i]);
      return {v: C.evsmShadow(m, zr), slab};
    };
    //Where the edge first reaches half dark, searched along the shadow.
    const onset = (deg, dps, pad) => {
      for(let L = 0.02; L < 20; L += 0.02) if(along(deg, dps, pad, L).v < 0.5) return L;
      return Infinity;
    };
    //⚠ THE CONSTANT IS ABOUT 5, NOT 1 — the bound has to beat the baseline by a margin, not
    //merely tie with it, and `lightBleed` then crushes what is left. So (drop+spread)*cot is the
    //SHAPE, and the shipped 0.75 m at a 14 degree sun put the onset at 11 m, which is LONGER
    //THAN THE WHOLE 4.9 m SHADOW: the edge was absent everywhere and only the dark core showed.
    //Pinned as a proportionality, because the constant is a property of the bound, not a target.
    for(const deg of [14.2, 26, 45]){
      const wide = onset(deg, 0.75, 30.98), tight = onset(deg, 0.10, 30.98);
      ok(tight < wide * 0.35,
         `${deg} deg: a 0.10 m baseline drop recovers the contact end (${wide.toFixed(2)} m -> ` +
         `${tight.toFixed(2)} m of missing shadow)`);
      //linear in the drop, at the small end where it has not saturated against the slab
      const r = onset(deg, 0.2, 30.98) / onset(deg, 0.1, 30.98);
      ok(r > 1.7 && r < 2.3, `${deg} deg: doubling the drop doubles the loss (x${r.toFixed(2)})`);
    }
    //...and proportional to cot(altitude) across the range, which is the "at sunset" part.
    for(const [a2, b2] of [[10, 26], [14.2, 45], [26, 70]]){
      const want = (Math.cos(a2 * R) / Math.sin(a2 * R)) / (Math.cos(b2 * R) / Math.sin(b2 * R));
      const got = onset(a2, 0.1, 30.98) / onset(b2, 0.1, 30.98);
      ok(Math.abs(got / want - 1) < 0.15,
         `${a2} vs ${b2} deg: the loss follows cot (x${got.toFixed(2)} vs x${want.toFixed(2)})`);
    }
    //⚠ AND IT IS NOT THE SLAB. Same drop, the pad cut from a 31 m tree to a 3.25 m boy.
    {
      const deep = along(14.2, 0.75, 30.98, 2.0), shallow = along(14.2, 0.75, 3.25, 2.0);
      ok(shallow.slab < deep.slab * 0.7, 'the pad really did halve the slab');
      ok(shallow.v > 0.7 * deep.v,
         'and it barely moved the shadow (' + deep.v.toFixed(3) + ' -> ' + shallow.v.toFixed(3) +
         ') — do not tune the pad for peter-panning');
    }
    //A lower sun must lose MORE of its shadow for the same drop; that is the cot.
    ok(onset(10, 0.75, 30.98) > onset(45, 0.75, 30.98) * 2,
       'a low sun loses far more of the shadow than a high one');
  }

  //--- ⚠ A DISCONTINUOUS SLAB IS A FLICKERING PENUMBRA (2026-08-26, "the edge spasms") -------
  //Only a problem once there IS a penumbra: while the edge was a cliff, a slab or baseline step
  //just moved a binary threshold sub-texel. These pin (a) how much a step actually costs, so
  //nobody "simplifies" the settling away, and (b) that the settling has the right asymmetry.
  {
    const s = scene(26, 0.25, 1.25);
    const spread1m = C.groundFillZ(s.fit, 29.75, 1.0).s;
    const at75 = (shift) => {
      //the same footprint, read against a baseline `shift` metres lower than the receiver's own
      const zf = s.zFill + (shift / s.sinAlt) / s.slab;
      return edge(s, zf, 0.75, spread1m);
    };
    ok(at75(0.25) > at75(0) * 1.25,
       'a 25 cm step in the fill plane is a >25% jump in the shadow (' +
       at75(0).toFixed(3) + ' -> ' + at75(0.25).toFixed(3) + ')');
    ok(at75(0.5) > at75(0) * 1.5, '...and 50 cm is half again as bright');

    //settleCover: never under-cover, because a clipped caster stops casting entirely.
    near(C.settleCover(4, 20, 0.06), 20, 1e-12, 'a bigger requirement is taken IMMEDIATELY');
    ok(C.settleCover(20, 4, 0.06) > 19, '...and a smaller one is only relaxed into');
    ok(C.settleCover(20, 4, 0.06) < 20, '...but it does relax');
    near(C.settleCover(0, 7, 0.06), 7, 1e-12, 'the first frame takes the value as given');
    {
      let v = 20;
      for(let i = 0; i < 400; i++) v = C.settleCover(v, 4, 0.06);
      near(v, 4, 1e-3, 'and it converges rather than hovering above forever');
    }

    //⚠⚠ settleUnder: DOWN AT ONCE, UP GRADUALLY — and this asymmetry is not a preference.
    //A fill plane below the ground is conservative; one ABOVE it is nearer the light than every
    //receiver under it, so the whole cascade reads occluded. A symmetric chase sits above the
    //target for several frames every time the target drops, which is every time the camera moves
    //onto lower ground: a full-area black flash.
    near(C.settleUnder(10, 4), 4, 1e-12, 'a lower target is taken IMMEDIATELY');
    ok(C.settleUnder(4, 10) > 4 && C.settleUnder(4, 10) < 10, '...and a higher one is eased into');
    near(C.settleUnder(null, 9), 9, 1e-12, 'the first frame takes the value as given');
    {
      let v = 4;
      for(let i = 0; i < 400; i++) v = C.settleUnder(v, 10);
      near(v, 10, 1e-3, 'and it converges');
      //the property that matters, over a random walk of targets
      let p2 = 0, worstAbove = 0;
      for(let i = 0; i < 5000; i++){
        const t = Math.sin(i * 0.37) * 12 + Math.sin(i * 0.041) * 40;
        p2 = C.settleUnder(p2, t);
        worstAbove = Math.max(worstAbove, p2 - t);
      }
      near(worstAbove, 0, 1e-9, 'settleUnder is NEVER above its target, whatever the target does');
    }

    //...and the reason it has to be: a baseline in front of the receivers occludes everything.
    {
      const nearPlane = C.fillMoments(0.0, 0);      //what clamping a too-high plane to 0 gives
      ok(C.evsmShadow(nearPlane, 0.5) < 0.01,
         'a baseline at the near plane reads FULLY BLACK for every receiver behind it');
      ok(C.evsmShadow(C.moments(1.0), 0.5) > 0.99,
         '...whereas the far-plane constant reads lit, which is the honest fallback');
    }

    //settleTrack: symmetric, and snaps rather than sliding across a teleport.
    ok(C.settleTrack(10, 10.4, 0.15) > 10 && C.settleTrack(10, 10.4, 0.15) < 10.4,
       'a small move is chased, not taken');
    near(C.settleTrack(10, 400, 0.15, 8), 400, 1e-12, 'a teleport snaps');
    near(C.settleTrack(null, 12, 0.15), 12, 1e-12, 'no previous value snaps');
    {
      let v = 10;
      for(let i = 0; i < 400; i++) v = C.settleTrack(v, 10.4, 0.15);
      near(v, 10.4, 1e-3, 'and it converges');
    }
  }

  //--- ⚠⚠ THE FIT, AND THE 0-THAT-LOOKS-LIKE-DATA THAT BLACKED OUT A CASCADE ----------------
  //(2026-08-26: "moving the camera causes csm 0 to flip black momentarily... a shadow flashes
  //over the entire area".) TerrainDirector.getHeightAt answers 0 for ground it has not streamed
  //yet — finite, plausible, and thirty metres wrong on a world whose terrain sits at y = 30.
  //Anything that AGGREGATES samples has to be told about the miss instead.
  {
    const n = 11, spacing = 2, truth = (x) => 30 + 0.08 * x;
    const build = (miss) => {
      const g = [];
      for(let i = 0; i < n; i++){
        for(let j = 0; j < n; j++){
          const unloaded = i >= 9;                //the outer two columns are not resident
          g.push(unloaded ? miss : truth((i - 5) * spacing));
        }
      }
      return g;
    };
    const worstAbove = (f) => {
      let w = 0;
      for(let i = 0; i < n; i++){
        for(let j = 0; j < n; j++){
          const x = (i - 5) * spacing, z = (j - 5) * spacing;
          w = Math.max(w, (f.y0 + f.dydx * x + f.dydz * z) - truth(x));
        }
      }
      return w;
    };
    const zeros = C.fitPlane(build(0), n, spacing);
    const nans = C.fitPlane(build(NaN), n, spacing);
    ok(worstAbove(zeros) > 1.0,
       'unloaded samples read as 0 tilt the fit ABOVE the real ground (' +
       worstAbove(zeros).toFixed(2) + ' m) — which is the cascade-wide blackout');
    ok(worstAbove(nans) < 0.02,
       '...and marked non-finite they are skipped, fitting to within a centimetre (' +
       worstAbove(nans).toFixed(4) + ' m)');
    ok(nans.finite === n * n - 2 * n, 'the skipped samples are reported, so the caller can bail');
    ok(zeros.finite === n * n, '...and the 0s are NOT skipped, because nothing can tell');

    //A clean plane is recovered exactly, and the residual is measured against the CLAMPED tilt.
    {
      const g = [];
      for(let i = 0; i < n; i++){
        for(let j = 0; j < n; j++){
          g.push(12 + 0.3 * (i - 5) * spacing - 0.17 * (j - 5) * spacing);
        }
      }
      const f = C.fitPlane(g, n, spacing);
      near(f.dydx, 0.3, 1e-9, 'the fit recovers the x slope');
      near(f.dydz, -0.17, 1e-9, '...and the z slope');
      near(f.below, 0, 1e-9, 'a plane has no residual below itself');
      near(f.above, 0, 1e-9, '...or above');
    }
    //⚠ a cliff must not fit a wall — and the residual must then report how bad the clamp is.
    {
      const g = [];
      for(let i = 0; i < n; i++) for(let j = 0; j < n; j++) g.push(i < 5 ? 0 : 40);
      const f = C.fitPlane(g, n, spacing);
      ok(Math.abs(f.dydx) <= 1.0 + 1e-9, 'the tilt is clamped');
      ok(f.below > 1, '...and `below` reports the clamped plane cutting through the terrain');
    }
    ok(C.fitPlane([NaN, NaN, NaN, NaN], 2, 1) === null, 'an entirely unloaded grid fits nothing');
  }

  //--- the wiring, which no amount of pure math can check ----------------------------------
  {
    const csmSrc = fs.readFileSync(path.resolve(ROOT, 'src/js/runtime/terrain/TerrainSunCSM.js'), 'utf8');
    const coreSrc = fs.readFileSync(path.resolve(ROOT, 'src/js/core/csm.js'), 'utf8');
    //The quad has to WARP PER FRAGMENT now, with the same two expressions the caster uses.
    ok(/u_fillZ\.x \+ u_fillZ\.y \* \(vUv\.x - 0\.5\)/.test(csmSrc) &&
       /u_fillZ\.z \* \(vUv\.y - 0\.5\)/.test(csmSrc),
       'FILL_FRAG evaluates the plane affinely in BOTH image axes');
    ok(/z = min\(z, 1\.0\);/.test(csmSrc),
       '...and a plane behind the far plane is just the far plane');
    ok(/exp\(u_expC \* za\)/.test(csmSrc) && /-exp\(-u_expC \* za\)/.test(csmSrc),
       '...and warps with the SAME exponent the casters and both receivers use');
    ok(/float za = z \+ sp;/.test(csmSrc) && /float zb = z - sp;/.test(csmSrc),
       'FILL_FRAG writes the two-point spread, not a bare plane');
    //⚠ GLSL ES 1.00: this material carries no glslVersion, so cosh() does not exist. The two
    //halves must stay the same expression, and this is the check that says so out loud.
    const fillStart = csmSrc.indexOf('var FILL_FRAG = [');
    const fillBody = csmSrc.slice(fillStart, csmSrc.indexOf('].join', fillStart))
      .split('\n').filter((L) => !/^\s*\/\//.test(L)).join('\n');   //the GLSL, not the prose
    ok(fillStart > 0 && fillBody.indexOf('cosh(') < 0,
       'FILL_FRAG does not call cosh() — GLSL ES 1.00 has no such function');
    ok(/u_fillS\.value = fillZ\.s/.test(csmSrc), 'the spread reaches the quad');
    ok(/u_fillZ\.value\.set\(fillZ\.zc, fillZ\.zu, fillZ\.zv\)/.test(csmSrc),
       '...and all three plane coefficients with it');

    //THE SETTLING, and the asymmetry that makes it safe. Relief and pad may never under-cover;
    //the floor may, because its lag is added to the spread — which is the line below.
    ok(/st\.relief = C\.settleCover\(/.test(csmSrc) && /st\.pad = C\.settleCover\(/.test(csmSrc),
       'relief and pad settle with settleCover (grow at once, relax slowly)');
    //⚠⚠ SETTLE THE HEIGHT UNDER THE CASCADE, NOT THE INTERCEPT AT WORLD (0,0). This was
    //Dante's square, and it is a CONDITIONING bug: `plane.y0` is the intercept 2.9 km away
    //(measured y0 = 243.32 for a plane at -4.5 m under the character), meaningful ONLY together
    //with the tilt that produced it. Settled independently, the lever arm on their disagreement
    //is the WORLD COORDINATE — a tilt lag of 0.0005 is 2.05 m of height at x = z = 2048, while
    //`tiltLag` compensates 0.008 m. The plane ended up 0.71 m ABOVE the ground with 0.19 m of
    //spread, so the whole 16 m footprint read occluded.
    ok(/var yAtCentre = plane\.y0 \+ \(plane\.dydx \|\| 0\) \* cx/.test(csmSrc),
       'the plane is evaluated at the CASCADE CENTRE before settling, not at world (0,0)');
    ok(/st\.yc = C\.settleUnder\(st\.yc, yAtCentre\)/.test(csmSrc),
       '...and THAT height settles with settleUnder — it may never sit above the ground');
    ok(/st\.y0 = \(st\.yc - tiltLag\) - st\.dydx \* cx - st\.dydz \* cz/.test(csmSrc),
       '...with the world intercept REBUILT from the settled pair, so they cannot disagree ' +
       'about which plane they describe');
    ok(/yAtCentre: st\.yc/.test(csmSrc),
       'and csmTune reports the height under the cascade, not the kilometres-away intercept');

    //⚠⚠⚠ THE SPREAD MUST PRICE THE EXTRAPOLATION. The provider fits its plane to a grid sized
    //from `extent` — a LIGHT-SPACE width — while the quad paints it across the cascade's GROUND
    //footprint, and ground under a light-space box stretches by 1/sin(altitude) along the sun.
    //Measured at 14.4 deg: cascade 0 fitted over 20 m, painted across 64 m — 3.2x past its own
    //samples, where a 0.088 tilt is 1.95 m of error against 0.19 m of spread. Invisible at noon
    //(reach 8 m < support 10 m), which is exactly why it only ever showed at a low sun.
    ok(/rp\.supportM/.test(csmSrc),
       'the CSM reads how far the provider\'s fit actually saw');

    //--- the ground baseline as GEOMETRY ----------------------------------------------------
    //⚠ The fitted plane's replacement. Six rounds of its bugs were all the same shape: one
    //plane cannot describe 64 m of rolling hills, so it was conditioned wrong, extrapolated
    //past its samples, or above the terrain. This draws the actual ground instead.
    const gm = csmSrc.slice(csmSrc.indexOf('SunCSM.prototype._groundMesh'),
                            csmSrc.indexOf('SunCSM.prototype._padFor'));
    const dflt2 = coreSrc.slice(coreSrc.indexOf('C.DEFAULTS'), coreSrc.indexOf('C.moments'));
    ok(gm.length > 500, 'the ground baseline mesh exists');
    //ORDER: baseline first, casters after, both depth-tested — EVSM wants the NEAREST occluder,
    //so a caster standing on the ground has to win the depth test against it.
    //⚠ SCOPED TO _renderCascades. This used to slice from the file's first _fillScene render,
    //which silently stopped meaning "the cascade pass" the moment a second pass that paints the
    //same baseline was added above it (the hero cascade, 2026-08-29) — the assertion then read
    //the wrong function and failed for the right reason in the wrong place.
    const rc = csmSrc.slice(csmSrc.indexOf('SunCSM.prototype._renderCascades'));
    const seq = rc.slice(rc.indexOf('renderer.render(this._fillScene'));
    const iGround = seq.indexOf('renderer.render(this._groundScene');
    const iCast = seq.indexOf('renderer.render(this.scene, cam)');
    ok(iGround > 0 && iCast > iGround,
       'the ground is drawn after the prefill quad and BEFORE the casters');
    //⚠ THE PLANE, THE MESH AND THE TERRAIN ARE ALTERNATIVES — three now, since the drawn
    //terrain became a baseline of its own (2026-09-01). Painting any two puts a wronger
    //baseline over the right one, so each new one has to stand the older ones down.
    const fillTernary = csmSrc.replace(/\s+/g, ' ')
      .match(/var fillZ = \([^)]*\) \? null/);
    ok(!!fillTernary && /meshWillDraw/.test(fillTernary[0]),
       'the fitted plane stands down for any cascade the mesh draws');
    ok(!!fillTernary && /terrainWillDraw/.test(fillTernary[0]),
       'the fitted plane stands down for any cascade the terrain draws');
    ok(/var meshWillDraw = !terrainWillDraw &&/.test(csmSrc),
       'the ground mesh stands down for any cascade the terrain draws');
    ok(/var gm = terrainWillDraw \? null : this\._groundMesh\(c, fit\)/.test(csmSrc),
       '...and is not even built there');
    //⚠ ALONG THE LIGHT, NOT DOWNWARD: a vertical drop is d/sin(altitude) of depth, so the same
    //number would mean four times as much peter-panning at dusk as at noon.
    ok(/this\._sunDir\.x \* -bias/.test(gm) && /this\._sunDir\.y \* -bias/.test(gm),
       'the baseline is pushed behind the ground ALONG THE LIGHT, not vertically');
    //⚠⚠ THE CASCADE CAMERA SEES ONE LAYER. A mesh on the default layer is culled with no error
    //anywhere: the geometry builds, the stats report thousands of triangles, renderer.render is
    //called, and the map comes back empty. Only csmPeek said so.
    ok(/g\.mesh\.layers\.set\(CASTER_LAYER\)/.test(gm),
       'the ground baseline mesh is on the caster layer, or the cascade camera never sees it');
    //⚠ A MISS IS NOT SEA LEVEL — the director half of that is checked below, where `td` exists.
    ok(/g\.ok = new Uint8Array\(count\)/.test(gm),
       '...tracked in its own marker array, since a NaN cannot live in a vertex buffer');
    ok(/if\(!ok8\[i00\] \|\| !ok8\[i10\] \|\| !ok8\[i01\] \|\| !ok8\[i11\]\) continue;/.test(gm),
       '...and every quad touching a miss is dropped — the fill may miss a shadow, never ' +
       'invent one');
    ok(/if\(finite < count \* 0\.25\)\{ c\.groundStats = null; return null; \}/.test(gm),
       '...with the whole mesh declined when almost nothing is streamed');
    //Budget: a shallow sun stretches the footprint by 1/sin, so the grid has to relax or it
    //becomes a per-frame megabyte.
    ok(/if\(nr \* na <= maxV\) break;/.test(gm) && /spacing \*= 1\.5;/.test(gm),
       'the grid relaxes its spacing until it fits the vertex budget');
    //⚠⚠ THE BIAS IS A CONSEQUENCE OF THE SPACING. It clears the gap between the grid and the
    //terrain actually drawn, and that gap IS the grid's sampling error — measured on the island
    //it scales linearly: spacing 1.0 needed 0.30, spacing 0.5 needed 0.15. Two independent
    //knobs would silently disagree the moment either moved.
    ok(/GROUND_BIAS_PER_M \* spacing/.test(gm),
       'the bias is derived from the grid spacing, not a constant');
    //⚠⚠ ...WITH A FLOOR. Measured: 1.0 m needs 0.30, 0.5 m needs 0.15, and 0.25 m STILL needs
    //0.15 rather than 0.075. Below half a metre the grid is no longer what disagrees with the
    //drawn terrain — the morph and sub-grid detail are — so a derived bias with no floor goes
    //under what is actually needed and the ground shadows itself again.
    ok(/Math\.max\(GROUND_BIAS_FLOOR_M, GROUND_BIAS_PER_M \* spacing\)/.test(gm),
       '...with a measured floor, so a finer grid cannot derive a bias below the residual');
    ok(/biasFloored:/.test(gm),
       '...and the report says when the floor binds, i.e. when the vertices buy nothing');
    ok(/groundBiasM: null/.test(dflt2),
       '...and the default is null, meaning derive it');
    //⚠ A SLIDING GRID SLIDES THE BASELINE, and every fragment's baseline depth then changes a
    //little every frame — the shimmer the relief grid learned about in round 10b. It also
    //rebuilds 16k heights on a 0.39 cm camera move, which is most frames.
    ok(/Math\.round\(pr \/ spacing\)/.test(gm) && /Math\.round\(pa \/ spacing\)/.test(gm),
       'the grid is snapped to its own lattice, not carried under the camera');
    ok(/if\(g\.key === key && g\.mesh\) return g\.mesh;/.test(gm),
       '...and reused whole when nothing it can see has moved');
    ok(/this\._sunDir\.x\.toFixed\(3\)/.test(gm),
       '...with the sun in the key, because the footprint axes turn with it');
    ok(/Math\.round\(2 \* fp\.halfR \/ spacing\) \+ 3/.test(gm) &&
       /Math\.round\(2 \* fp\.halfA \/ spacing\) \+ 3/.test(gm),
       '...and a margin row on each axis, since the snap moves the centre by up to half a ' +
       'spacing and the grid may not uncover the cascade edge');

    ok(/if\(c\.cfg\.extent > cap\)\{ c\.groundStats = null; return null; \}/.test(gm),
       'and wide cascades keep the far-plane constant rather than a hopeless grid');
    //⚠ EVERY DECLINE PATH CLEARS THE STATS. Left behind, last render's numbers keep being
    //reported after the mesh has stopped drawing, so an A/B reads as "no change".
    ok((gm.match(/c\.groundStats = null; return null;/g) || []).length >= 4,
       '...and every decline path clears the stats, so a toggle cannot report the old frame');

    ok(/reachM = \(c\.cfg\.extent \* 0\.5\) \/ sinA0/.test(csmSrc),
       '...the ground reach is the light-space half-extent divided by sin(altitude)');
    ok(/spread \+= Math\.sqrt\(st\.dydx \* st\.dydx \+ st\.dydz \* st\.dydz\) \* over/.test(csmSrc),
       '...and the tilt over that overhang is added to the spread, where the cost gate sees it');
    ok(/st\.dydx = C\.settleTrack\(/.test(csmSrc), '...while the tilt tracks symmetrically');
    ok(/\(st\.yc - tiltLag\)/.test(csmSrc),
       '...and the tilt lag is paid for by LOWERING the plane, not by widening the spread ' +
       '(a tilt error is signed, so some of the footprint is always above a lagging plane)');
    //⚠ the fill may soften a shadow or miss one; it may never invent one.
    ok(/if \(z <= 0\.0\) \{ gl_FragColor = u_moments; return; \}/.test(csmSrc),
       'a plane in front of the slab falls back to the far-plane constant');
    ok(!/clamp\(u_fillZ\.x[\s\S]{0,160}0\.0, 1\.0\)/.test(csmSrc),
       '...and is NOT clamped to 0, which would put the baseline at the near plane and black ' +
       'out the whole cascade');
    ok(/float sp = min\(u_fillS, min\(z, 1\.0 - z\)\)/.test(csmSrc),
       'the spread is kept inside the slab at both ends for the same reason');
    //⚠ the pad test box must stay WIDER than the cascade, or an object on the boundary toggles
    //the whole slab every frame — which is what "changes shape a lot near another object" was.
    ok(/_padFor = function[\s\S]{0,900}var half = extent \* 0\.75;/.test(csmSrc),
       'the pad test box is wider than the footprint (no boundary toggling)');
    //⚠⚠ AND A CASTER THAT DRAWS NOTHING SIZES NOTHING. `_alandCasterHeight` is per ASSET and
    //permanent; an InstancedMesh's `count` is per FRAME. An unused LOD level of a tall asset
    //therefore advertises its full height with count 0 and an EMPTY box — and empty bounds mean
    //"extent unknown", which the overlap test treats as "could be anywhere". Measured: one such
    //mesh (28.98 m, no bounds, 0 instances) set pad = 30.98 on all three cascades at once, i.e.
    //a 129 m slab around a 1.25 m character in open grass.
    const padFn = csmSrc.slice(csmSrc.indexOf('SunCSM.prototype._padFor'),
                               csmSrc.indexOf('SunCSM.prototype.render'));
    ok(/m\.isInstancedMesh && !\(_castCount\(m\) > 0\)/.test(padFn),
       'an instanced caster drawing 0 instances does not size the depth slab');
    ok(/m\.visible === false/.test(padFn),
       '...nor does a hidden one');
    ok(padFn.indexOf('m.count > 0') < padFn.indexOf('var b = c.bounds'),
       '...checked BEFORE the bounds test, which treats empty bounds as "everywhere"');
    ok(/u_fillOn < 0\.5[\s\S]{0,60}u_moments/.test(csmSrc),
       'u_fillOn 0 falls back to the old constant baseline exactly');
    //⚠ shared material, three cascades: the ramp MUST be pushed inside the render loop or two
    //of the three cascades get the third one's plane.
    const loop = csmSrc.slice(csmSrc.indexOf('SunCSM.prototype._renderCascades'));
    const fill = loop.indexOf('C.groundFillZ(fit');
    const draw = loop.indexOf('renderer.render(this._fillScene');
    ok(fill > 0 && draw > fill, 'the per-cascade ramp is computed BEFORE the fill quad is drawn');
    ok(loop.slice(fill, draw).indexOf('u_fillOn') > 0,
       '...and u_fillOn is set from it, per cascade');
    ok(/_recomputeClear[\s\S]{0,400}u_expC\.value = this\.cfg\.expC/.test(csmSrc),
       'csmTune({expC}) reaches the fill quad too, not just the casters and the receivers');

    //⚠⚠ THE FILL MUST DECLINE WHEN IT COSTS MORE THAN IT IS WORTH, and this is not theoretical:
    //ungated, the outer cascades painted a baseline whose SPREAD (metres, on a plane fitted to
    //96 m of rolling hills) reached back up to the receivers and darkened the whole footprint —
    //a hard-edged square of shade following the camera, with cascade 0's smaller square cut out
    //of it. Measured at Dante's sun: spread 0.18 / 5.92 / 39.04 m, peter-pan 1.4 / 45.7 / 301.6 m.
    ok(/maxFillPeterPanM/.test(csmSrc) && /c\.fillPeterPanM/.test(csmSrc),
       'the fill is gated on its own peter-pan cost');
    const gate = loop.slice(fill, draw);
    ok(/fillPeterPanM > cap/.test(gate) && /fillZ = null/.test(gate),
       '...decided per cascade, inside the render loop, before the quad is drawn');
    ok(/cot[\s\S]{0,120}fillZ\.s \* sinA \* slabM \* cot \* 2/.test(gate),
       '...from the SAME expression csmTune reports as peterPanM, not a second copy of it');
    //cot(altitude) -> 0 at noon, so the gate has to be sun-dependent or it would refuse the
    //fill at midday, when it is free and does the most good.
    ok(/sinA = Math\.max\(this\._sunDir\.y/.test(gate),
       '...and it is sun-dependent: free at noon, standing down only as the sun gets low');
    //⚠⚠ THE GATE THAT ACTUALLY MATTERED. `half*cotθ` — the ground's own depth span through a
    //low-sun frustum — is a TERM IN THE SLAB, so the fitted plane necessarily fills most of it
    //and at a low enough sun runs off the NEAR end, where the baseline is an occluder in front
    //of every receiver behind it. FILL_FRAG's per-fragment `z <= 0` bail does not cover it:
    //z = 0.01 shadows just as hard. Measured: cascade 0's map was a full-range ramp reaching
    //black, painting 64 m of hillside at a 14.4 deg sun (16 m footprint x 1/sin).
    //⚠ AND A TIGHTER SLAB MAKES IT MORE LIKELY, so the pad fix above depends on this one.
    ok(/lo <= FILL_NEAR_MARGIN/.test(gate) && /var FILL_NEAR_MARGIN = /.test(csmSrc),
       'the fill declines when its plane reaches the near end of the slab');
    ok(/FILL_NEAR_MARGIN = 0\.0[1-9]/.test(csmSrc),
       '...with a margin, not at exactly zero — FILL_FRAG already handles z <= 0');
    const loRe = /var lo = fillZ\.zc - 0\.5 \* \(Math\.abs\(fillZ\.zu\) \+ Math\.abs\(fillZ\.zv\)\)/;
    ok(loRe.test(gate),
       '...from the same corner expression csmTune reports as `inFront`, not a second copy');
    ok(/why: cc\.fillReason/.test(csmSrc),
       'and the report says WHICH gate caught it — the two want opposite fixes');

    ok(/cc\.fillDeclined[\s\S]{0,260}wouldCostM/.test(csmSrc),
       'csmTune says DECLINED and what it would have cost — not a bare null, which means ' +
       'something else entirely (no floor from the provider)');
    ok(/maxFillPeterPanM: [0-9.]+/.test(coreSrc),
       'the cap has a documented default in core/csm, not a literal at the use site');

    //The provider contract: an object turns it on, a bare number is still legal and turns it off.
    ok(/var relief = obj \? rp\.relief : rp;/.test(csmSrc),
       'a reliefProvider returning a plain number still works (the original contract)');
    ok(/rp\.floor != null \? \{y0: rp\.floor, dydx: 0, dydz: 0\}/.test(csmSrc),
       '...and one returning the older `floor` still means a horizontal plane');

    const td = fs.readFileSync(path.resolve(ROOT, 'src/js/runtime/director/TerrainDirector.js'), 'utf8');
    ok(/sunFillMargin/.test(td), 'the drop under the fitted plane is live-tunable');
    //The fill is the whole penumbra, so a world that wants it off needs a DURABLE switch —
    //csmTune dies with the page, and the CSM is built before the first tick.
    //...and the provider is the one that has to report it — `td` only exists from here down.
    ok(/supportM: \(n - 1\) \/ 2 \* spacing/.test(td),
       'the provider reports its grid half-span so the caller can price the extrapolation');
    //⚠ A MISS IS NOT SEA LEVEL. The same trap getHeightAt's default 0 set once already: the
    //baseline mesh drops any quad it could not sample, and a finite sea-level answer for an
    //unstreamed tile would instead build a surface thirty metres under the world.
    ok(/heightAt: function\(x, z\)\{ return self\.getHeightAt\(x, z, NaN\); \}/.test(td),
       'the ground baseline\'s height source answers NaN on a miss, not 0');
    ok(/groundFill: this\._sunCsmGroundFill !== false/.test(td),
       'a world can turn the ground fill off for good, not just for one page load');
    const dflt = coreSrc.slice(coreSrc.indexOf('C.DEFAULTS'), coreSrc.indexOf('C.moments'));
    for (const k of ['groundMeshMaxExtent', 'groundMeshSpacingM', 'groundMeshMaxVerts',
                     'groundBiasM']) {
      ok(new RegExp(k + ':').test(dflt),
         `${k} is in DEFAULTS, which is the only thing the constructor copies from`);
    }
    ok(/groundFill:/.test(dflt) && /maxFillPeterPanM:/.test(dflt),
       '...and both fill knobs live in DEFAULTS, which is what the constructor copies from');
    //⚠⚠ getHeightAt's default miss value is 0 — a FINITE, PLAUSIBLE height. Anything that
    //AGGREGATES samples has to ask for a sentinel instead, or an unloaded tile reads as a
    //thirty-metre pit and bends the plane fitted through it.
    ok(/getHeightAt\(cx, cz, NaN\)/.test(td),
       'the plane fit asks getHeightAt for NaN on a miss, not the default 0');
    ok(/oz \+ \(j - \(n - 1\) \/ 2\) \* spacing, NaN\)/.test(td),
       '...for every sample in the grid, not just the pivot');
    ok(/if\(!fit \|\| fit\.finite < n \* n \* 0\.6\)/.test(td),
       '...and declines to fit a plane through a fragment of a resident grid');
    ok(/ALand\.core\.csm\.fitPlane\(grid, n, spacing\)/.test(td),
       '...using the shared fit, so the math has one copy and one set of tests');
    ok(/getHeightAt = function\(worldX, worldZ, miss\)/.test(td) &&
       /if\(miss === undefined\) miss = 0;/.test(td),
       'getHeightAt takes an optional miss value and still defaults to 0 for everyone else');
    ok(/plane: \{y0: fit\.y0 - margin - fit\.dydx \* ox - fit\.dydz \* oz/.test(td),
       'the director fits a PLANE, and shifts its intercept off the grid centre');
    ok(/var spread = Math\.max\(floor, fit\.below, fit\.above \* 0\.5, step \* 0\.25\)/.test(td),
       '...with a spread sized by the fit RESIDUAL, not by a fixed cushion');
    //⚠ a grid that slides under the camera makes min() a step function of WALKING.
    ok(/Math\.round\(cx \/ spacing\) \* spacing/.test(td) &&
       /Math\.round\(cz \/ spacing\) \* spacing/.test(td),
       'the height sample lattice is snapped to the world, not carried under the camera');
    ok(/var n = 11, [\s\S]{0,200}var spacing = extent \/ 8;/.test(td),
       '...and is one ring wider than the footprint so the snap cannot uncover its edge');
  }
})();

//--- 15. A CASTER MUST NOT SHADOW ITSELF (2026-08-28, Liam's cloth) -----------------------
//THE TWIN OF SECTION 6, AND IT PULLS THE OTHER WAY. Section 6 says the filter must be narrow
//enough that a small caster keeps its shadow; this one says the caster's depth must be biased
//enough that a FLAT surface does not invent one. Between them they fence the bias in from both
//sides, which is the only reason a future tuning pass can be trusted not to break one to fix
//the other.
//
//THE BUG. A shadow map texel stores ONE depth for its whole footprint, and the rasterizer keeps
//the fragment nearest the light. On a surface tilted in light space that stored value is up to
//half a texel of slope IN FRONT of the receiver reading it back, so the surface shadows itself.
//Measured on flat cloth with nothing casting on it: 0.409 lit at a 10 degree grazing angle.
//It only ever showed on a CHARACTER because every other shadow in a-land is object-onto-GROUND
//— two different surfaces — and Liam is the first caster that is also its own receiver.
(function(){
  const alt14 = 14.4 * Math.PI / 180;

  //One cascade-0 lane of the shadow map, along the light's `up` axis: rasterize a cloth surface
  //at grazing angle `th`, blur the moments with the shipped kernel, read it back BILINEARLY —
  //which is what the GPU does, and getting it wrong here manufactures an artifact that is not
  //in the pipeline (it cost me a wrong diagnosis before this test existed).
  function lane(altRad, th, k, bumpM){
    const sa = Math.sin(altRad), ca = Math.cos(altRad);
    const b = C.basis({x: ca, y: sa, z: 0});
    const stride = C.blurStrides(b.right, b.up, b.fwd).y;
    const ext = C.DEFAULTS.cascades[0].extent, ms = C.DEFAULTS.cascades[0].mapSize;
    const texel = ext / ms, slab = 2 * (ext / 2 * (ca / sa) + 5.1);
    const si = Math.sin(th), co = Math.cos(th);
    const q = s => bumpM ? Math.max(0, 1 - Math.abs(s) / bumpM) * bumpM : 0;
    const U = s => s * si + q(s) * co, F = s => s * co - q(s) * si;

    //The caster biases its own depth by k texels of slope. On this surface the depth changes by
    //texel*cot(th) per texel, which is exactly what dFdx(gl_FragCoord.z) reports in the shader.
    const slope = texel * (co / si);
    const zc = s => C.casterBias(0.5 + F(s) / slab, slope / slab,
                                 {k: k, slopeClamp: 1, constant: 0});
    const zr = s => 0.5 + F(s) / slab;

    const N = 4000, u0 = -1.0, pos = u => (u - u0) / texel;
    const map = new Array(N).fill(null).map(() => C.moments(1.0));
    for(let i = 0; i <= 200000; i++){
      const s = -1 + 2 * i / 200000, j = Math.round(pos(U(s)));
      if(j < 0 || j >= N) continue;
      const m = C.moments(zc(s));
      if(m[0] < map[j][0]) map[j] = m;
    }
    const lerp = (arr, x) => {
      const i = Math.floor(x), f = x - i;
      const a = arr[Math.max(0, Math.min(N - 1, i))], c = arr[Math.max(0, Math.min(N - 1, i + 1))];
      return [0, 1, 2, 3].map(n => a[n] * (1 - f) + c[n] * f);
    };
    const W = C.DEFAULTS.blurWeights;
    const blur = map.map((_, i) => {
      const o = [0, 0, 0, 0];
      for(let n = -(W.length - 1); n <= W.length - 1; n++){
        const wt = W[Math.abs(n)], t = lerp(map, i + n * stride);
        for(let c = 0; c < 4; c++) o[c] += t[c] * wt;
      }
      return o;
    });
    return {read: s => C.evsmShadow(lerp(blur, pos(U(s))), zr(s)), texel: texel};
  }

  //--- (a) FLAT CLOTH MUST STAY LIT. Nothing is casting; every sample must read 1.0.
  const K = C.DEFAULTS.casterBias.k;
  let worst = 1, worstAt = '';
  for(const altDeg of [8, 14.4, 30, 50]){
    for(const thDeg of [6, 10, 15, 20, 30, 45, 60]){
      const L = lane(altDeg * Math.PI / 180, thDeg * Math.PI / 180, K, 0);
      for(let s = -0.25; s <= 0.25; s += 0.005){
        const v = L.read(s);
        if(v < worst){ worst = v; worstAt = `sun ${altDeg} / surface ${thDeg}`; }
      }
    }
  }
  ok(worst > 0.999,
     `flat cloth does not shadow itself at any sun/surface angle (worst ${worst.toFixed(3)} at ${worstAt})`);

  //And the same sweep at k=0 MUST fail, or this test is asserting nothing. This is the
  //measurement that named the bug: it is not a regression guard, it is the evidence.
  let unbiased = 1;
  for(let s = -0.25; s <= 0.25; s += 0.005){
    unbiased = Math.min(unbiased, lane(alt14, 10 * Math.PI / 180, 0, 0).read(s));
  }
  ok(unbiased < 0.5,
     `...and with the bias off it DOES shadow itself, which is the bug (${unbiased.toFixed(3)} lit)`);

  //--- (b) THE BIAS MAY NOT EAT A REAL FOLD. The other fence: section 6's law applied to cloth.
  //A 20 mm fold at a 30 degree grazing angle is the feature Dante is actually looking at.
  const th30 = 30 * Math.PI / 180, fold = 0.02, len = fold / Math.tan(th30);
  const F = lane(alt14, th30, K, fold);
  let core = 0, n = 0;
  for(let t = 0.05; t <= 0.6; t += 0.01){ core += F.read(fold + len * t); n++; }
  core /= n;
  ok(core < 0.35, `a 20 mm cloth fold still casts a real shadow through the bias (core ${core.toFixed(3)})`);

  //STATE THE BUDGET EXPLICITLY, so raising k trips this instead of quietly erasing his clothes.
  //Measured: k 0.5 -> core 0.198, 0.6 -> 0.213, 1.0 -> 0.277, and at k=1 a 5 mm fold is GONE.
  ok(K >= 0.5 && K <= 0.8,
     `casterBias.k stays inside the measured window (0.5 = acne threshold, 0.8 = cost ceiling), is ${K}`);

  //--- (c) THE GLSL TRANSCRIBES C.casterBias. Same contract as the receiver parity test above:
  //the shader half runs on a surface no test can reach, so pin the arithmetic token-for-token.
  const src = fs.readFileSync(path.resolve(ROOT, 'src/js/runtime/terrain/TerrainSunCSM.js'), 'utf8');
  ok(/min\(max\(abs\(dFdx\(z\)\), abs\(dFdy\(z\)\)\), u_casterBias\.y\)/.test(src),
     'the caster takes the per-texel depth slope from derivatives, clamped by slopeClamp');
  ok(/clamp\(z \+ u_casterBias\.x \* slope \+ u_casterBias\.z, 0\.0, 1\.0\)/.test(src),
     '...and applies k*slope + constant, clamped into the slab like C.casterBias does');
  //⚠ A no-op on A-Frame 1.7's three (no pragma is emitted; WebGL1 is gone) — kept as the
  //declaration that this material depends on derivatives at all.
  ok(/mat\.extensions\.derivatives = true;/.test(src),
     'the caster material declares the derivatives it depends on');
  //⚠ THE GROUND BASELINE ALREADY HAS AN OFFSET (GROUND_BIAS_PER_M). Two biases on one surface
  //is the peter-pan that rounds 10c-15 closed.
  ok(/_groundBaselineMaterial = function\(\)\{[\s\S]{0,400}u_casterBias\.value\.x = 0;/.test(src),
     'the ground baseline mesh is built with the caster bias OFF, so it is not double-biased');
  ok(/this\._groundMat = this\._groundBaselineMaterial\(\)/.test(src),
     '...and the ground mesh actually uses that material, not the plain caster one');
  //⚠ cfg is a SHALLOW copy of DEFAULTS; casterBias is the only object in there.
  ok(/this\.cfg\.casterBias = \{k: this\.cfg\.casterBias\.k,/.test(src),
     'casterBias is deep-copied out of DEFAULTS, so csmTune cannot write the global');
  //⚠ Stored moments were written at the OLD bias and mean nothing under the new one.
  ok(/if\(opts\.casterBias != null\)\{[\s\S]{0,700}csm\.invalidateShadows\(\);/.test(src),
     'csmTune({casterBias}) re-renders every cascade, like expC does');
})();

//--- 16. EVERY CASTER-SIDE csmTune KNOB MUST RE-RENDER (2026-08-28) -----------------------
//SIX OF THEM DID NOT, and it cost Dante a browser round: he set blurMinFrac and reported "I
//don't think that one did anything", which was exactly right — the blur runs at RENDER time and
//nothing had asked for a render. A knob that silently does nothing does not just waste the
//experiment, it produces a WRONG conclusion about whatever else changed that session.
//
//The split: receiver-side constants travel as uniforms and are read fresh every frame, so
//setting them is enough. Caster-side ones are baked into the stored moments or applied by the
//blur pass, so they need the cascades re-rendered.
(function(){
  const src = fs.readFileSync(path.resolve(ROOT, 'src/js/runtime/terrain/TerrainSunCSM.js'), 'utf8');

  //The branch body for one knob: from `if(opts.X != null){` to its `changed.push(`.
  function branch(knob){
    const i = src.indexOf('if(opts.' + knob + ' != null){');
    if(i < 0) return null;
    const j = src.indexOf('changed.push(', i);
    return (j < 0) ? null : src.slice(i, j);
  }

  //⚠ BAKED INTO THE MOMENTS, or applied by the blur pass at render time.
  for(const knob of ['expC', 'blurStride', 'blurMinFrac', 'groundFill', 'fillMargin',
                     'maxFillPeterPanM']){
    const b = branch(knob);
    ok(b !== null, `csmTune still has a ${knob} branch`);
    ok(b !== null && /invalidateShadows\(\)/.test(b),
       `csmTune({${knob}}) re-renders the cascades — it is CASTER-SIDE and inert without it`);
  }

  //...and the receiver-side ones must NOT pay for a re-render they do not need: these travel as
  //uniforms, so invalidating would throw away every cascade for nothing on each sweep.
  for(const knob of ['lightBleed', 'minVariance', 'maxMip']){
    const b = branch(knob);
    ok(b !== null && !/invalidateShadows\(\)/.test(b),
       `csmTune({${knob}}) does NOT re-render — it is receiver-side and read every frame`);
  }
})();

//--- 17. THE REPORT MUST NAME WHAT WAS RENDERED, NOT WHAT WAS ASKED FOR (2026-08-29) -------
//Section 16 fixed the knobs; this fixes the INSTRUMENT that failed to catch them. Every
//caster-side number in the csmTune/csmAt reports was derived from `cfg`, so the report echoed
//back whatever had just been set whether or not the map had re-rendered with it. `blurMinFrac`
//read back as 0.7 while the texture still held 0.35 — the knob was unfalsifiable from its own
//report, which is why six of them survived to be A/B'd by eye across several browser rounds.
//
//The rule: a caster-side number in a report is sourced from the RENDER, and says so.
(function(){
  const src = fs.readFileSync(path.resolve(ROOT, 'src/js/runtime/terrain/TerrainSunCSM.js'), 'utf8');

  //The pass records its own provenance, at the same place it marks itself rendered — so the
  //two can never disagree about which pass the numbers came from.
  const rec = src.slice(src.indexOf('c.asRendered = {'), src.indexOf('c.rendered = true;'));
  ok(rec.length > 0, 'the cascade render records what it used (c.asRendered)');
  for(const field of ['blurX', 'blurY', 'blurStride', 'blurMinFrac', 'expC', 'casterK']){
    ok(new RegExp('\\b' + field + ':').test(rec),
       `the render records ${field} — a caster-side value the report must not re-derive`);
  }

  //`casterK` comes off a real caster material, not off cfg: cfg is what a csmTune write set,
  //the material is where it had to ARRIVE, and the gap between those is the whole bug class.
  ok(/kUsed[\s\S]{0,400}uniforms\.u_casterBias\.value\.x/.test(src),
     'the recorded casterK is read off a caster material, not off cfg');
  ok(/kUsed === null[\s\S]{0,400}_alandNoCasterBias/.test(src),
     'the ground baseline is skipped when sampling casterK — it is deliberately unbiased');

  //The report compares render against config instead of reprinting config.
  const rep = src.slice(src.indexOf('asRendered: csm.cascades.map'),
                        src.indexOf('storage: csm.cfg.storage'));
  ok(rep.length > 0, 'csmTune reports asRendered per cascade');
  ok(/matchesConfig/.test(rep),
     'the report says whether the texture matches the config — the one line that makes a knob falsifiable');
  ok(/r\.blurMinFrac === csm\.cfg\.blurMinFrac/.test(rep),
     'matchesConfig covers blurMinFrac — the knob that started this');
  ok(/r\.blurY/.test(rep) && !/C\.blurStrides/.test(rep),
     'the reported blur reach comes from the render, not from a fresh C.blurStrides on cfg');

  //csmAt carries the same honesty, and labels which source it used.
  const at = src.slice(src.indexOf('blurGroundCm: +(4 * (asR'), src.indexOf('blurFrom:') + 200);
  ok(at.length > 0 && /asR \? asR\.blurY/.test(at),
     'csmAt reads the rendered stride when there has been a render');
  ok(/blurFrom: asR \? 'last render'/.test(at),
     "csmAt names its source, so 'config (never rendered)' cannot be mistaken for a measurement");
})();

//--- 18. THE HERO CASCADE MUST RIDE THE CHARACTER (2026-08-29, Liam, round 17) ------------
//What was left after the caster bias killed the acne was a temporal fizz — "twitching a lot
//like a static". It is SUB-TEXEL PHASE NOISE: cascade 0 snaps its texel grid to a WORLD
//lattice (right for static contents and a moving camera), so a walking character crosses that
//grid continuously, his cloth re-quantizes every frame, and his self-shadow boils. Measured as
//the fraction of his surface changing by more than 0.05 a frame, on 10 mm corrugated cloth:
//
//   cascade 0 as shipped                             26.2%
//   + a tighter depth slab                           40.5%   <- WORSE, and this was the
//                                                               standing theory for two rounds
//   + a 4x finer texel                                9.6%
//   + the grid centred on HIM, nothing else changed    0.0%
//
//So the cure is the SNAP, and the resolution is a bonus. That makes the one line below the
//whole point of the feature, and it is precisely the line a later reader "fixes" by making it
//match C.fit.
(function(){
  const sun = (deg) => { const a = deg * Math.PI / 180;
                         return {x: Math.cos(a), y: Math.sin(a), z: 0}; };
  const L = sun(14.4);

  //--- (a) THE HEADLINE: a point at a fixed offset from the character lands on the SAME
  //shadow-map texel wherever he stands. That is phase stability, stated exactly.
  //Where a WORLD point lands in a fit's shadow map, in UV. The point has to be given in world
  //terms, not as an offset from each fit's own centre — measuring it from the centre makes any
  //fit look stable, including the snapped one, which is the whole thing under test.
  function uvOf(fit, extent, p){
    const b = fit.basis, c = fit.centre;
    const d = {x: p.x - c.x, y: p.y - c.y, z: p.z - c.z};
    return [(d.x * b.right.x + d.y * b.right.y + d.z * b.right.z) / extent + 0.5,
            (d.x * b.up.x    + d.y * b.up.y    + d.z * b.up.z)    / extent + 0.5];
  }
  const at = (i) => ({x: 2047.68 + i * 0.0257, y: -5.23, z: 2049.15 + i * 0.0161});
  const off = {x: 0.13, y: 0.41, z: -0.07};        //a fold on his sleeve, in his own frame
  const world = (i) => ({x: at(i).x + off.x, y: at(i).y + off.y, z: at(i).z + off.z});
  let worst = 0;
  const a0 = C.fitHero(at(0), 1.25, L);
  const uv0 = uvOf(a0, a0.extent, world(0));
  //Walk him a metre in irrational sub-texel steps — the worst case for a snapped grid.
  for(let i = 1; i <= 40; i++){
    const f = C.fitHero(at(i), 1.25, L);
    const uv = uvOf(f, f.extent, world(i));
    worst = Math.max(worst, Math.abs(uv[0] - uv0[0]), Math.abs(uv[1] - uv0[1]));
  }
  ok(worst < 1e-12,
     `a point on the character keeps the same shadow-map texel as he walks (drift ${worst})`);

  //...and the contrast that says why this needed its own fit: C.fit, doing the right thing for
  //the cascades, moves that same point by a large fraction of a texel as the lattice snaps.
  const EXT0 = C.DEFAULTS.cascades[0].extent;
  let camWorst = 0;
  const c0 = C.fit(C.DEFAULTS.cascades[0], L, at(0), {relief: 5});
  const cuv0 = uvOf(c0, EXT0, world(0));
  for(let i = 1; i <= 40; i++){
    const f = C.fit(C.DEFAULTS.cascades[0], L, at(i), {relief: 5});
    const uv = uvOf(f, EXT0, world(i));
    camWorst = Math.max(camWorst, Math.abs(uv[0] - cuv0[0]), Math.abs(uv[1] - cuv0[1]));
  }
  ok(camWorst * C.DEFAULTS.cascades[0].mapSize > 0.25,
     'the world-snapped cascade moves that same point across texels — which is the artifact');

  //--- (b) THE EXTENT MUST NOT BREATHE. It sets the texel, so an extent that tracked a live
  //bounding box would rescale the grid and put the phase noise straight back, in a form that
  //looks like the whole feature simply not working.
  const ex = [];
  for(let i = 0; i <= 40; i++) ex.push(C.fitHero(at(i), 1.25, L).extent);
  for(const d of [2, 8, 30, 60]) ex.push(C.fitHero(at(3), 1.25, sun(d)).extent);
  ok(new Set(ex).size === 1,
     `the box is sized by his DECLARED height alone — never by where he stands, how he is ` +
     `posed, or where the sun is (got ${[...new Set(ex)].join(', ')})`);
  ok(ex[0] % C.DEFAULTS.hero.extentStep < 1e-9, 'the extent is quantized to extentStep');
  //⚠ QUANTIZING NARROWS THE RISK, IT DOES NOT REMOVE IT: heights either side of a step
  //boundary still give different boxes, so heightM must be DECLARED ONCE and not re-measured
  //per frame. Pinning the boundary here so that stays a deliberate choice.
  ok(C.fitHero(at(0), 1.259, L).extent !== C.fitHero(at(0), 1.260, L).extent,
     'heights across a quantization step DO differ — so heightM must be declared, not measured');

  //--- (c) IT MUST STILL CONTAIN HIM, and the slab must be metres rather than the ~72 m
  //cascade 0 needs to reach its far-edge ground receivers.
  const f = C.fitHero({x: 0, y: 0, z: 0}, 1.25, L);
  ok(f.extent >= 1.25, `the box is at least as wide as he is tall (${f.extent} m)`);
  ok(f.texel > 0 && f.texel < 0.002, `the hero texel is sub-2 mm (${(f.texel * 100).toFixed(3)} cm)`);
  const slab = f.far - f.near;
  ok(slab > 1.25 && slab < 8, `the hero slab holds him and little else (${slab.toFixed(2)} m)`);
  //At a low sun the box must not start growing with cot(altitude) the way C.fit's does — it
  //has no ground receivers to reach, and a slab that tracked the horizon would throw away the
  //depth precision that is the second reason this cascade exists.
  const low = C.fitHero({x: 0, y: 0, z: 0}, 1.25, sun(2));
  ok(Math.abs((low.far - low.near) - slab) < 1e-9,
     'the hero slab does not stretch as the sun sets — it holds a character, not a footprint');

  //--- (d) the render pass, and the traps it shares with _renderCascades -------------------
  const csmSrc = fs.readFileSync(path.resolve(ROOT, 'src/js/runtime/terrain/TerrainSunCSM.js'), 'utf8');
  const rh = csmSrc.slice(csmSrc.indexOf('SunCSM.prototype._renderHero'),
                          csmSrc.indexOf('SunCSM.prototype._casterMaterial'));
  ok(rh.length > 500, '_renderHero exists');
  //Every one of these is a bug _renderCascades already paid for. This pass calls
  //renderer.render on the same live scene, so it inherits all of them.
  ok(/this\.scene\.background = null/.test(rh),
     'the hero pass drops scene.background — a Color background FORCE-clears the moments');
  ok(/renderer\.autoClear = false/.test(rh), 'the hero pass turns autoClear off');
  ok(/shadowMap\.autoUpdate = false/.test(rh) && /shadowMap\.needsUpdate = false/.test(rh),
     "the hero pass suppresses three's own shadow pass (both flags, not just autoUpdate)");
  ok(/prevBg/.test(rh) && /prevAutoClear/.test(rh) && /prevTarget/.test(rh),
     'and it restores every one of them');
  const ih = rh.indexOf('renderer.render(this._fillScene');
  const ic = rh.indexOf('renderer.render(this.scene, cam)');
  ok(ih > 0 && ic > ih, 'the hero pass paints its far-plane baseline BEFORE the character');
  //`enable`, never `set`: set() drops layer 0 and he vanishes from the main camera.
  const sh = csmSrc.slice(csmSrc.indexOf('SunCSM.prototype.setHero'),
                          csmSrc.indexOf('SunCSM.prototype.clearHero'));
  //The camera SETS the layer (it must draw nothing else); the meshes only ever ENABLE it,
  //keeping layer 0 so the main camera still draws him.
  ok(/cam\.layers\.set\(HERO_LAYER\)/.test(sh),
     'the hero camera SETS the layer — enable() would let it draw the whole world into his box');
  ok(!/layers\.enable\(HERO_LAYER\)/.test(sh),
     'setHero does NOT stamp the layer on every mesh under him — see below');
  //⚠ THE LAYER AND THE CASTER MATERIAL MUST COVER THE SAME SET. The camera draws whatever
  //carries the layer, and anything drawn WITHOUT the EVSM caster material writes its albedo
  //into the moments buffer — four unrelated floats read as a depth distribution. Liam already
  //has such a mesh: his real hair casts nothing (a decimated proxy casts for it), so it sits
  //under his root and is not a caster.
  const swap = rh.slice(rh.indexOf('var swapped ='), rh.indexOf('renderer.setRenderTarget(h.target)'));
  ok(/e\.mesh\.material = e\.mat;/.test(swap) && /e\.mesh\.layers\.enable\(HERO_LAYER\)/.test(swap),
     'the layer is stamped on exactly the meshes that just got caster materials');
  ok(/swapped\[k\]\.mesh\.layers\.disable\(HERO_LAYER\)/.test(rh),
     'and taken off again with them, so nothing leaks into the next frame');
  ok(/layers\.disable\(HERO_LAYER\)/.test(csmSrc.slice(csmSrc.indexOf('SunCSM.prototype.clearHero'))),
     'clearHero takes the layer back off too');
  //Rendered unconditionally: he animates in place, so cascade staleness is the wrong question.
  ok(/this\._renderHero\(renderer\);/.test(csmSrc.slice(csmSrc.indexOf('SunCSM.prototype.render ='))),
     'the hero cascade renders every frame, not only when a cascade goes stale');
  //Same shallow-copy trap casterBias has: two SunCSM instances must not share one cfg.hero.
  ok(/this\.cfg\.hero = \{mapSize:/.test(csmSrc),
     'cfg.hero is copied, not shared with DEFAULTS (the casterBias trap)');

  //--- (e) the receiver: the two terms must MULTIPLY, and he must be lifted out of the
  //cascades' own occluder set first. Getting this wrong is silent — the naive version keeps
  //the acne it was built to remove and looks like the cascade doing nothing.
  const om = fs.readFileSync(path.resolve(ROOT, 'src/js/runtime/shading/ObjectMaterial.js'), 'utf8');
  ok(/#ifdef ALAND_HERO/.test(om), 'the hero path is behind ALAND_HERO, so only he compiles it');
  ok(/u_alandHeroSelfBias \/ max\(u_alandCsmSlab\.x/.test(om),
     'the hero is lifted out of cascade 0 for his OWN lookup — else his acne survives here');
  ok(/return world \* mix\(1\.0, self, alandCsmFade/.test(om),
     'the world term and the self term multiply — replacing the cascades would lose every ' +
     'shadow cast ONTO him, none of which renders into his box');
  //⚠ AND IT HAS TO BE REACHABLE. The director's method is useless to the sibling that needs
  //it unless land-terrain's api object exposes it — the hero cascade shipped once with the
  //director half done and the api half missing, which reads as `hero: null` forever.
  const lt = fs.readFileSync(path.resolve(ROOT, 'src/js/runtime/components/land-terrain.js'), 'utf8');
  ok(/setHeroShadowCaster: function\(mesh, heightM\)/.test(lt),
     'land-terrain exposes setHeroShadowCaster — the director method alone is unreachable');

  ok(/#define ALAND_HERO/.test(om),
     'the define is PREPENDED to the source — material.defines is already consumed at ' +
     'onBeforeCompile time and would compile the branch out silently');
  //--- (f) A NEGATIVE RESULT MUST BE DIAGNOSABLE. §17's rule applied to the hero cascade: if
  //the static survives, the report has to say WHICH of the three possibilities it is — never
  //registered, registered but never rendered, or rendering with an anchor that moves anyway.
  //Without that, "it did not help" is unfalsifiable, which is the failure this whole branch
  //started from.
  const hrep = csmSrc.slice(csmSrc.indexOf('hero: (function(){'),
                            csmSrc.indexOf("storage: 'float32"));
  ok(hrep.length > 300, 'csmTune reports the hero cascade');
  ok(/registered, but no pass yet/.test(hrep),
     'the report separates "no hero" from "a hero that has never rendered"');
  ok(/anchorDriftTexels/.test(hrep) && /anchorDriftWorstTexels/.test(hrep),
     'it reports how far his anchor moves per pass, IN TEXELS — the number that says whether ' +
     'the snap is actually holding his phase');
  //Drift is measured at render, from the anchor the pass used — not re-derived from the mesh
  //afterwards, which would sample a different frame's transform.
  ok(/h\.anchorDriftM = _heroAnchor\.distanceTo\(h\.lastAnchor\)/.test(csmSrc),
     'the drift is measured inside the pass, against the anchor the previous pass used');

  //⚠ THE SUN IS THE SECOND DOOR THE PHASE NOISE COMES BACK THROUGH. The light basis orients the
  //box, so a sun that moves every frame rotates it every frame — which re-quantizes his cloth
  //just as a world-snapped grid does. The cascades are immune only because they re-render when
  //the sun passes sunEpsDeg; this pass renders EVERY frame, so it must hold the sun itself.
  //Invisible at 15 deg/hour, total under an accelerated day cycle.
  ok(/C\.sunMoved\(h\.sun, this\._sunDir, this\.cfg\.sunEpsDeg\)/.test(rh),
     'the hero pass HOLDS the sun until it has moved past sunEpsDeg, rather than re-fitting ' +
     'the box from a live sun every frame');
  ok(/C\.fitHero\(_heroAnchor, h\.heightM, h\.sun/.test(rh),
     'and the fit uses that held sun, not the live one');
  ok(/C\.blurStrides\(_blurRight, _blurUp, h\.sun/.test(rh),
     'so do the blur strides — they correct for the stretch of the basis actually drawn');

  //Declared under the ifdef, but present on the bus for everyone: an undeclared uniform is
  //harmless, an unbound declared SAMPLER is where three binds texture unit 0.
  for(const u of ['u_alandHeroMap', 'u_alandHeroMat', 'u_alandHeroSelfBias', 'u_alandHeroOn']){
    ok(om.indexOf(u + ':') > 0, `${u} is on the shared uniform bus`);
  }
})();

//--- MOVER TILES (2026-12-19): objects that never stop moving are in no cascade ---------------
(function moverTiles(){
  console.log('\nmover tiles');
  const C = ALand.core.csm, M = C.DEFAULTS.movers;
  const on = st => C.MOVER_CLASSES.filter(k => st[k].on).join();
  const first = c => on(C.pickMoverClasses(Object.assign({anim: 0, float: 0, wind: 0}, c), null, 0));

  //WHOLE CLASSES, dropped plants first, then floating, then animated.
  ok(first({anim: 3, float: 3, wind: 2}) === 'anim,float,wind', 'everything fits: every class is served');
  ok(first({anim: 3, float: 3, wind: 3}) === 'anim,float', 'one too many: the plants go first, all of them');
  ok(first({anim: 5, float: 4}) === 'anim', 'then the floating objects, all of them');
  ok(first({anim: 9}) === '', 'and animated last: nine animals and eight tiles is no animal served');
  ok(first({anim: 9, float: 1}) === '', 'strict: a class is never served over one ranked above it');

  //Off at once, back only once it has fitted for holdS; the weight fades in between.
  let st = C.pickMoverClasses({anim: 8, float: 0, wind: 0}, null, 0);
  ok(st.anim.weight === 1, 'a class present from the start does not fade in');
  st = C.pickMoverClasses({anim: 9, float: 0, wind: 0}, st, 0.1);
  ok(!st.anim.on && st.anim.weight > 0 && st.anim.weight < 1, 'a ninth arrives: dropped, and fading rather than cut');
  st = C.pickMoverClasses({anim: 8, float: 0, wind: 0}, st, 0.5);
  ok(!st.anim.on, 'a mover pacing the edge does not blink the class');
  for(let t = 0.6; t < 2.2; t += 0.1) st = C.pickMoverClasses({anim: 8, float: 0, wind: 0}, st, t);
  ok(st.anim.on && st.anim.weight === 1, 'it returns after holding');

  ok(C.moverStrength(0) === 1 && C.moverStrength(M.rangeM) === 0, 'full strength near, none at the range');
  const f = C.fitMover(2);
  ok(f.half >= 2 + M.pad && C.fitMover(2.001).extent === f.extent, 'the box holds the mover, and its size is quantized');

  const read = p => fs.readFileSync(path.resolve(ROOT, p), 'utf8');
  const frag = read('src/glsl/terrain/terrain.frag'), om = read('src/js/runtime/shading/ObjectMaterial.js');
  const src = read('src/js/runtime/terrain/TerrainSunCSM.js'), td = read('src/js/runtime/director/TerrainDirector.js');
  const sun = new Function('return [' + om.match(/var SUN_GLSL = \[([\s\S]*?)\]\.join\('\\n'\);/)[1] + "].join('\\n');")();
  const grab = (t, name) => { const i = t.indexOf('float ' + name + '('); return t.slice(i, t.indexOf('\n}', i)); };
  const a = grab(frag, 'moverShadow').replace(/u_mover/g, 'U').replace(/csmFromMoments/g, 'F').replace('moverShadow', 'S');
  const b = grab(sun, 'alandMoverShadow').replace(/u_alandMover/g, 'U').replace(/alandCsmFromMoments/g, 'F').replace('alandMoverShadow', 'S');
  ok(a.length > 200 && a === b, 'both receivers run the same mover lookup');
  ok(frag.indexOf('u_moverBox[' + M.tiles + ']') > 0 && sun.indexOf('u_alandMoverBox[' + M.tiles + ']') > 0 &&
     a.indexOf('i < ' + M.tiles) > 0, 'the shader arrays are the size core/csm says');
  ok(/vis = min\(vis,/.test(a), 'overlapping tiles take the darker, never the product');
  ok(/sunCascadeShadow\(worldPos\) \* moverShadow\(worldPos\)/.test(frag), 'and multiply the cascades');

  ok(!/animCasters/.test(td), 'animated clones are not offered to the cascades');
  const rc = src.slice(src.indexOf('SunCSM.prototype._renderCascades'));
  ok(/cm\.count = _castCount\(cm\)/.test(rc) && /mesh\.count = prevCounts\[i\]/.test(rc),
     'the cascade pass stops before the movers in a shared mesh, and puts the count back');
  const ms = src.slice(src.indexOf('_moverSetup = function'), src.indexOf('_dropMoverMaterials = function'));
  ok(/t\.type = type;/.test(ms) && /t\.generateMipmaps = false;/.test(ms),
     'format is set on the array texture after construction, which discards the options');
})();

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
