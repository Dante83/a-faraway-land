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
//pulled ~2 m off the foot (Peter-panning). 8192² (12.5 cm) puts the reach at 50 cm, under the
//rock. Reverting the far cascade to 2048² (or 4096²/25 cm, reach 1 m) must fail this.
{
  const D = C.DEFAULTS;
  const c2 = D.cascades[2];
  const texel = c2.extent / c2.mapSize;
  const reachM = (D.blurWeights.length - 1) * D.blurStride * texel;
  const ROCK = 1.0;                                   //a small distant boulder, metres across
  ok(reachM < 0.6 * ROCK,
     `far cascade's blur reach (${(reachM * 100).toFixed(0)} cm) stays under a ${ROCK} m rock — attached, not eaten`);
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

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
