//terrain-caster — the terrain is its own shadow baseline, and the twin is the drawn terrain.
//
//WHAT THIS PROTECTS. Before 2026-09-01 the EVSM baseline under a cascade was a MODEL of the
//ground: a least-squares plane (d014868), then a CPU grid of getHeightAt samples (3882ffb).
//Both were approximations of what terrain.vert actually draws, and the residual disagreement
//— ~15 cm, from the CDLOD morph and per-material displacement — had to be paid for with 0.15 m
//of bias and 1.4 m of a 4.9 m shadow. The fix is to stop modelling it: swap each drawn patch to
//a caster twin of its own material and rasterize the real thing.
//
//⚠ THE INVARIANT THE WHOLE CHANGE RESTS ON is that the twin shares the patch's UNIFORMS OBJECT
//BY IDENTITY. The morph reads u_cameraPos, the displacement reads two parent heightmaps and
//both morph bands; clone any of it — and UniformsUtils.merge() deep-copies, which is exactly
//how the u_env* sharing was silently lost once already — and the caster displaces to a surface
//that is not the one being drawn. That is a bug with no error message: it looks like bias.
//
//Run: node tests/test-lighting/terrain-caster.test.js   (exit 0 = all pass)

const fs = require('fs');
const path = require('path');
const ROOT = path.resolve(__dirname, '../..');

let passed = 0, failed = 0;
function ok(cond, msg){ if(cond){ passed++; } else { failed++; console.log('FAIL: ' + msg); } }

//--- core/csm, for the footprint cull ---------------------------------------------------
const ALand = {core: {}, runtime: {}};
new Function('ALand', 'module', fs.readFileSync(path.resolve(ROOT, 'src/js/core/csm.js'), 'utf8'))(ALand, {});
const C = ALand.core.csm;

//--- (a) THE CULL. It IS the cull: patch meshes are frustumCulled = false, because their
//geometry is a flat unit grid displaced in the vertex shader and the bounding sphere three
//would test describes a surface that does not exist.
const noon = C.groundFootprint(16, C.basis({x: 0, y: 1, z: 0}), 1.0);
ok(C.footprintHitsRect(noon, 0, 0, -1, -1, 1, 1), 'a patch under the centre is kept');
ok(!C.footprintHitsRect(noon, 0, 0, 100, 100, 132, 132), 'a patch far away is culled');
ok(C.footprintHitsRect(noon, 0, 0, 7, 7, 39, 39),
   'a patch overlapping only its corner is kept');
ok(!C.footprintHitsRect(noon, 0, 0, 8.1, 8.1, 40, 40),
   '...and one just past the corner is not');

//⚠⚠ THE FOOTPRINT IS NOT THE EXTENT, and this is the assertion that catches the mistake that
//cost d014868: `extent` is measured PERPENDICULAR TO THE LIGHT, so the ground under a cascade
//is `extent` across the sun by `extent / sin(altitude)` ALONG it. At 14.4 degrees that is 16 m
//x 64 m. Cull by the extent and every patch up-sun of the player is dropped — the shadow then
//stops a few metres ahead and the cut-off walks with the camera, which is the bug this whole
//path was written to fix.
const alt = 14.4 * Math.PI / 180;
const low = C.groundFootprint(16, C.basis({x: 0, y: Math.sin(alt), z: Math.cos(alt)}), Math.sin(alt));
ok(low.halfA > 30 && low.halfA < 34, 'a 14.4 deg sun stretches the footprint to ~64 m along');
ok(C.footprintHitsRect(low, 0, 0, -2, 24, 2, 28),
   'a patch 26 m up-sun of the camera IS in the low-sun footprint');
ok(!C.footprintHitsRect(low, 0, 0, 24, -2, 28, 2),
   '...and one 26 m ACROSS the sun is not — the box is long, not square');

//A degenerate call must refuse rather than keep everything: a null footprint that answered
//`true` would rasterize every patch in the world into every cascade.
ok(C.footprintHitsRect(null, 0, 0, 0, 0, 1, 1) === false, 'no footprint keeps no patch');

//--- (b) THE TWIN, BUILT FOR REAL ------------------------------------------------------
//TerrainMaterial is a browser module: it reaches for THREE at load. The stub is only as deep
//as the constructor needs, and deliberately does NOT clone in merge() — the real
//UniformsUtils.merge does, which is the trap being tested for, so the stub reproduces it.
const V = n => class { constructor(){ this.value = new Array(n).fill(0); }
                       set(){ return this; } };
let mergeCloned = 0;
const THREE = {
  Vector2: V(2), Vector3: class { constructor(x, y, z){ this.x = x||0; this.y = y||0; this.z = z||0; }
                                  set(x, y, z){ this.x = x; this.y = y; this.z = z; return this; } },
  Vector4: class { constructor(){} set(){ return this; } },
  Matrix3: class { constructor(){} }, Matrix4: class { constructor(){} },
  Color: class { constructor(){} },
  Texture: class {}, DataTexture: class {}, DataArrayTexture: class {},
  ShaderMaterial: class { constructor(o){ Object.assign(this, o); this.userData = {}; }
                          dispose(){ this.disposed = true; } },
  //Reproduces the real merge's DEEP COPY of every entry — the behaviour TerrainMaterial's
  //env block documents as having silently destroyed its own uniform sharing once.
  UniformsUtils: { merge: function(list){
    const out = {};
    list.forEach(function(src){
      for(const k in src) if(src.hasOwnProperty(k)){ out[k] = {value: src[k].value}; mergeCloned++; }
    });
    return out;
  }},
  UniformsLib: {fog: {fogColor: {value: null}}, lights: {ambientLightColor: {value: null}}},
  ShaderChunk: {fog_pars_fragment: ''},
  GLSL3: '300 es', FrontSide: 0, DoubleSide: 2
};
const win = {ALand: {runtime: {PATCH_RESOLUTION: 128, shaders: {
  terrainVert: 'void main(){ gl_Position = vec4(0.0); }',
  terrainFrag: 'void main(){}'
}}, core: {}}};
global.THREE = THREE; global.window = win; global.ALand = win.ALand;
new Function('THREE', 'window', 'ALand', 'module',
  fs.readFileSync(path.resolve(ROOT, 'src/js/runtime/shading/TerrainMaterial.js'), 'utf8')
)(THREE, win, win.ALand, {});
const TM = win.ALand.runtime.TerrainMaterial;
ok(typeof TM === 'function', 'TerrainMaterial loads headless');

const tm = new TM({});
ok(!!tm.casterMaterial, 'a terrain material builds a caster twin');
//⚠ WITHOUT THIS THE SHARING TESTS BELOW ARE VACUOUS. The stub's merge must deep-copy exactly
//as the real UniformsUtils.merge does, or "these two patches share u_expC" would pass for the
//trivial reason that nothing was ever copied.
ok(mergeCloned > 0, 'the stub merge deep-copies, like the real one');

//⚠⚠ THE ONE THAT MATTERS. Identity, not deep equality: a copy passes every value check on the
//frame it is made and drifts the moment the director writes u_cameraPos to one of them.
ok(tm.casterMaterial.uniforms === tm.material.uniforms,
   'the twin shares the lit material uniforms object BY IDENTITY');
tm.material.uniforms.u_patchSize.value = 512;
ok(tm.casterMaterial.uniforms.u_patchSize.value === 512,
   '...so a per-patch write reaches the caster with no copying');

//The vertex stage must be the SAME SOURCE. A caster that rasterizes a different vertex program
//is the generic-caster-material bug 3882ffb records: it draws the undisplaced grid, i.e. a flat
//plane at the patch's base height.
ok(tm.casterMaterial.vertexShader === tm.material.vertexShader,
   'the twin rasterizes the same vertex shader as the drawn patch');
ok(tm.casterMaterial.fragmentShader !== tm.material.fragmentShader,
   '...and only the fragment stage differs');
ok(tm.casterMaterial.glslVersion === THREE.GLSL3, 'the twin is GLSL3, like terrain.vert');
//⚠ three r173 emits the pc_fragColor / #define gl_FragColor shim ONLY for non-GLSL3 materials,
//so a GLSL3 fragment that writes gl_FragColor does not link. This is why TerrainSunCSM's
//CASTER_FRAG cannot simply be reused here.
ok(/layout\(location = 0\) out vec4/.test(tm.casterMaterial.fragmentShader),
   'the GLSL3 caster declares its own output');
ok(!/gl_FragColor/.test(tm.casterMaterial.fragmentShader),
   '...and never writes gl_FragColor, which GLSL3 does not define for it');
//DoubleSide: the cascade camera looks along the sun, so every slope facing away from it is
//back-facing. Culled, those texels keep the far-plane prefill and the blur averages real ground
//against exp(c*1) — the depth cliff, redrawn along every ridge line.
ok(tm.casterMaterial.side === THREE.DoubleSide,
   'the twin is DoubleSide, so slopes facing away from the sun still write depth');
ok(tm.casterMaterial.lights === true && tm.casterMaterial.fog === true,
   'lights/fog stay on: terrain.vert includes shadowmap_pars_vertex and fog_vertex');
ok(tm.material.userData.alandCasterMaterial === tm.casterMaterial,
   'the twin hangs off userData — the only way back, since the patch keeps no wrapper');

//--- (c) THE GLSL TRANSCRIBES C.casterBias -------------------------------------------------
//Same contract as the object caster's: the shader half runs on a surface no test can reach, so
//pin the arithmetic token for token against the reference in core/csm.
const cf = tm.casterMaterial.fragmentShader.replace(/\s+/g, ' ');
ok(/float slope = min\(max\(abs\(dFdx\(z\)\), abs\(dFdy\(z\)\)\), u_casterBias\.y\);/.test(cf),
   'slope is the larger derivative of gl_FragCoord.z, clamped by slopeClamp');
ok(/z = clamp\(z \+ u_casterBias\.x \* slope \+ u_casterBias\.z, 0\.0, 1\.0\);/.test(cf),
   'bias is k*slope + constant, clamped into the slab');
ok(/float pos = exp\(u_expC \* z\); float neg = -exp\(-u_expC \* z\);/.test(cf),
   'the four EVSM moments use the same warp constant as the receivers');
ok(/vec4\(pos, pos \* pos, neg, neg \* neg\)/.test(cf), '...written as (M1+, M2+, M1-, M2-)');

//--- (d) THE SHARED PARAMS ----------------------------------------------------------------
//expC and the bias are shared by reference across every patch, so TerrainSunCSM writes them
//once per pass rather than once per patch. ⚠ expC must reach the caster, the prefill quad and
//both receivers together or every shadow reads fully lit or fully black.
const tm2 = new TM({});
ok(tm2.material.uniforms.u_expC === tm.material.uniforms.u_expC,
   'u_expC is shared by reference across patch materials');
ok(tm2.material.uniforms.u_casterBias === tm.material.uniforms.u_casterBias,
   '...and so is u_casterBias');
ok(TM.setCasterParams(7.5, {k: 0.4, slopeClamp: 0.02, constant: 0}) === true,
   'setCasterParams accepts a warp constant and a bias');
ok(tm2.material.uniforms.u_expC.value === 7.5 &&
   tm.material.uniforms.u_casterBias.value.x === 0.4,
   'one write reaches every patch that already existed');
ok(TM.casterParams().expC === 7.5 && TM.casterParams().k === 0.4,
   'and the report says what the twins will actually rasterize with');
//A knob must be falsifiable from its own report: a refused write must not read back as applied.
ok(TM.setCasterParams(null, null) === false, 'a degenerate write is refused, not silently taken');

//--- (e) THE SWAP ITSELF, RUN --------------------------------------------------------------
//Source regexes below say the call is in the right place; this says the call WORKS. Every
//`new THREE.*` in TerrainSunCSM lives in its constructor, so the prototype loads under a
//trivial stub and the method can be driven against hand-built patches.
win.ALand.runtime.terrain = win.ALand.runtime.terrain || {};
win.ALand.core.csm = C;
new Function('THREE', 'window', 'ALand', 'module',
  fs.readFileSync(path.resolve(ROOT, 'src/js/runtime/terrain/TerrainSunCSM.js'), 'utf8')
)(THREE, win, win.ALand, {});
const SunCSM = win.ALand.runtime.terrain.TerrainSunCSM;
ok(typeof SunCSM === 'function', 'TerrainSunCSM loads headless');
ok(SunCSM.CASTER_LAYER === 7, 'the caster layer is 7');

//A patch stub with the two things the cull reads (the NODE rect) and the one thing the swap
//needs (a twin on userData).
function patch(ox, oz, size, withTwin){
  const twin = {isTwin: true};
  const mat = {uniforms: {u_patchOrigin: {value: {x: ox, y: oz}}, u_patchSize: {value: size},
                          u_skirtDepth: {value: 1.5}},
               userData: withTwin === false ? {} : {alandCasterMaterial: twin}};
  const layers = {mask: 1, enable(n){ this.mask |= (1 << n); }, disable(n){ this.mask &= ~(1 << n); }};
  return {material: mat, twin: twin,
          mesh: {visible: true, material: mat, layers: layers}};
}

const near = patch(-8, -8, 16);          //under the camera
const far = patch(900, 900, 16);         //nowhere near
const naked = patch(-8, 8, 16, false);   //in range, but its material has no twin
const hidden = patch(-8, -24, 16); hidden.mesh.visible = false;
const all = [near, far, naked, hidden];

const csm = Object.create(SunCSM.prototype);
csm.cfg = {terrainCaster: true, terrainCasterMaxExtent: 128, terrainCasterBias: null,
           casterBias: {k: 0.6, slopeClamp: 0.01, constant: 0}, expC: 5.0};
csm.patchProvider = function(){ return all; };
csm._sunDir = {x: 0, y: 1, z: 0};
const cascade0 = {cfg: {extent: 16, mapSize: 4096}};
const fit = {basis: C.basis({x: 0, y: 1, z: 0}), centre: {x: 0, y: 0, z: 0}};

const drawn = csm._beginTerrainCasters(cascade0, fit);
ok(drawn === 1, 'exactly the one patch in the footprint with a twin is swapped in');
ok(near.mesh.material === near.twin, 'the patch under the camera wears its caster twin');
ok((near.mesh.layers.mask & (1 << 7)) !== 0, '...and joins the caster layer');
ok(far.mesh.material === far.material && (far.mesh.layers.mask & (1 << 7)) === 0,
   'the distant patch is untouched');
ok(naked.mesh.material === naked.material,
   'a patch whose material carries no twin casts nothing, rather than throwing');
ok(hidden.mesh.material === hidden.material, 'an invisible (pooled) patch is skipped');
ok(!!cascade0.terrainStats && cascade0.terrainStats.patches === 1,
   'the pass reports what it actually rasterized');
ok(cascade0.terrainStats.casterK === 0.6, '...including the bias it used');
//⚠ WHAT THE BIAS COSTS, IN METRES — the only form in which "is it too big" is answerable, and
//not derivable from `casterK`, which is a texel count in a slab that breathes with the sun.
//This fixture's sun is at the ZENITH, where flat ground has no depth gradient across the map
//at all, so the honest answer is exactly zero: cot(90 deg) = 0. Section (i) does the arithmetic
//at a real sun elevation.
ok(cascade0.terrainStats.lostM === 0 && isFinite(cascade0.terrainStats.capM),
   'the pass reports what the bias costs in metres, and a zenith sun costs nothing');
ok(cascade0.terrainStats.biasFrom === 'casterBias.k (object bias)',
   '...and says WHICH bias it used — this fixture pins the null fallback');

//⚠⚠ THE SKIRT IS THE ONE PART OF A DRAWN PATCH THAT IS NOT THE DRAWN SURFACE, and it must not
//cast. terrain.vert hangs a 1.5 m vertical wall off every patch edge to plug hairline cracks
//between lods and pins its SHADING to the edge above, so the wall is invisible in the lit
//image — but a light camera sees it: it projects to a strip ~1.5*cos(altitude) wide, sits
//behind the edge in depth, and wherever the ground falls away down-sun faster than the light
//descends it beats real terrain to the depth test and shadows a band metres wide along the
//boundary. Patch boundaries are rings around the camera, so it reads as dark bands at mid
//distance — worst from a high camera, whose patches are the biggest.
ok(near.material.uniforms.u_skirtDepth.value === 0,
   'the skirt wall is collapsed for the caster pass, so it rasterizes nothing');
ok(cascade0.terrainStats.skirts === false,
   '...and the report says so, rather than leaving it to be inferred');
ok(far.material.uniforms.u_skirtDepth.value === 1.5,
   'a patch that was not swapped in keeps its skirt');

csm._endTerrainCasters();
ok(near.material.uniforms.u_skirtDepth.value === 1.5,
   'and the restore puts the skirt back, or the patch draws cracked for the rest of the frame');
ok(near.mesh.material === near.material, 'the restore puts the lit material back');
//⚠ A patch left on layer 7 with a moments shader renders the SCENE as EVSM garbage.
ok((near.mesh.layers.mask & (1 << 7)) === 0, '...and takes it back off the caster layer');
ok(near.mesh.layers.mask === 1, 'leaving the layer mask exactly as it was found');

//THE SAME PASS UNDER THE SHIPPED BIAS. `terrainCasterBias: null` above is the 19f5940
//behaviour — the terrain twins borrowing the OBJECT bias — and it is exactly the thing section
//(i) says is the wrong quantity. Driven, so the fallback and the default are both real paths.
{
  csm.cfg.terrainCasterBias = C.DEFAULTS.terrainCasterBias;
  const c1 = {cfg: {extent: 16, mapSize: 4096}};
  csm._beginTerrainCasters(c1, fit);
  ok(c1.terrainStats.casterK === C.DEFAULTS.terrainCasterBias,
     'the shipped bias reaches the twins');
  ok(c1.terrainStats.biasFrom === 'terrainCasterBias', '...and the report names it');
  //And it is the SAME shader constant the object casters use, just a different value: nothing
  //here forks the arithmetic, only the number fed to it.
  ok(TM.setCasterParams && win.ALand.runtime.TerrainMaterial === TM,
     'and it still travels through the one shared setCasterParams writer');
  csm._endTerrainCasters();
  csm.cfg.terrainCasterBias = null;
}

//The gates, driven rather than read.
csm.cfg.terrainCaster = false;
ok(csm._beginTerrainCasters(cascade0, fit) === 0, 'terrainCaster:false draws no terrain');
csm.cfg.terrainCaster = true;
ok(csm._beginTerrainCasters({cfg: {extent: 1024}}, fit) === 0,
   'a cascade wider than terrainCasterMaxExtent keeps the far-plane baseline');
ok(csm._terrainCasterCovers({cfg: {extent: 96}}) === true &&
   csm._terrainCasterCovers({cfg: {extent: 1024}}) === false,
   'and _terrainCasterCovers agrees, so the baselines it stands down agree too');
csm._endTerrainCasters();
const noProvider = Object.create(SunCSM.prototype);
noProvider.cfg = csm.cfg; noProvider.patchProvider = null;
ok(noProvider._terrainCasterCovers(cascade0) === false,
   'an embedder that wired no patchProvider gets the old baselines, not a crash');

//⚠ THE LOW-SUN CASE, END TO END: the same cascade at 14.4 degrees must reach a patch 26 m
//up-sun that the noon fit does not. This is the bug in miniature — the ridge shadow that
//stopped a few metres ahead of the player.
const upSun = patch(-8, 20, 16);
const lowAll = [upSun];
csm.patchProvider = function(){ return lowAll; };
csm._sunDir = {x: 0, y: Math.sin(alt), z: Math.cos(alt)};
const lowFit = {basis: C.basis(csm._sunDir), centre: {x: 0, y: 0, z: 0}};
ok(csm._beginTerrainCasters(cascade0, lowFit) === 1,
   'at a low sun the footprint reaches a patch 20-36 m up-sun');
csm._endTerrainCasters();
csm._sunDir = {x: 0, y: 1, z: 0};
ok(csm._beginTerrainCasters(cascade0, fit) === 0,
   '...which the same cascade at noon correctly leaves out');
csm._endTerrainCasters();

//--- (f) STREAMING INVALIDATION ------------------------------------------------------------
//A cascade re-renders when the sun turns or the camera crosses one of its texels. Neither
//happens when a TILE lands while the camera stands still — and now that the terrain is a
//caster, the map would keep holding ground that is no longer the ground being drawn.
{
  const inv = Object.create(SunCSM.prototype);
  inv.cfg = {terrainCaster: true, terrainCasterMaxExtent: 128};
  inv.patchProvider = function(){ return []; };
  inv.cascades = [{cfg: {extent: 16}, key: {r: 1, u: 2}, rendered: true},
                  {cfg: {extent: 96}, key: {r: 3, u: 4}, rendered: true},
                  {cfg: {extent: 1024}, key: {r: 5, u: 6}, rendered: true}];
  inv.invalidateTerrain();
  ok(inv.cascades[0].key === null && inv.cascades[1].key === null,
     'the cascades that draw terrain go content-stale when a patch is reassigned');
  ok(inv.cascades[2].key !== null,
     '...and the one that does not draw terrain is left alone');
  //⚠ THE DISTINCTION THAT MATTERS. `rendered = false` reads as a SUN move in tick(), and a sun
  //move tells C.schedule to render every stale cascade in the SAME frame. Terrain streaming
  //arrives in bursts, so borrowing that escalation would re-render the 8192 cascade on every
  //frame a tile lands. A null key is stale the ordinary way: one cascade per frame.
  ok(inv.cascades.every(c => c.rendered === true),
     'and none of them is marked unrendered, which would escalate to all-at-once');
  ok(C.schedule([0, 1], false, false, 0).todo.length === 1,
     'so the scheduler still amortizes one cascade per frame');
  ok(C.schedule([0, 1], true, false, 0).todo.length === 2,
     '...which is exactly what a sun move would NOT do');
}
const dirSrc = fs.readFileSync(path.resolve(ROOT, 'src/js/runtime/director/TerrainDirector.js'), 'utf8');
ok(/self\.invalidateTerrainShadows\(\);\s*\n\s*patch\.setTile\(/.test(dirSrc),
   'the director invalidates before handing a patch its new node');
ok((dirSrc.match(/prototype\.invalidateTerrainShadows =/g) || []).length === 1,
   'and defines that method exactly once');

//--- (g) THE WIRING, IN SOURCE ------------------------------------------------------------
const csmSrc = fs.readFileSync(path.resolve(ROOT, 'src/js/runtime/terrain/TerrainSunCSM.js'), 'utf8');
//⚠ THE REPORT MUST NOT CARRY ITS OWN COPY OF THE GATE. A hardcoded fallback beside a changed
//default is a report that contradicts the thing it reports on, which is how six knobs once
//survived inert for a week.
ok(!/\?\s*128\s*:\s*csm\.cfg\.terrainCasterMaxExtent/.test(csmSrc) &&
   /C\.DEFAULTS\.terrainCasterMaxExtent : csm\.cfg\.terrainCasterMaxExtent/.test(csmSrc),
   'csmTune reads the cap default by reference, not as a copied number');
const rc = csmSrc.slice(csmSrc.indexOf('SunCSM.prototype._renderCascades'));
const iBegin = rc.indexOf('this._beginTerrainCasters(c, fit)');
const iScene = rc.indexOf('renderer.render(this.scene, cam)');
const iEnd = rc.indexOf('this._endTerrainCasters()');
ok(iBegin > 0 && iScene > iBegin && iEnd > iScene,
   'the patches are swapped in BEFORE the scene render and restored after it');
//⚠ ONE renderer.render, not two: the patches join the object casters on layer 7 for that call,
//so a caster standing on the ground wins the depth test against it.
ok(rc.slice(iBegin, iEnd).split('renderer.render(this.scene, cam)').length === 2,
   'the terrain and the object casters share ONE scene render');
ok(/sw\[i\]\.material = sw\[i \+ 1\];/.test(csmSrc) && /layers\.disable\(CASTER_LAYER\)/.test(csmSrc),
   'the restore puts back both the material and the layer');
//A patch left on layer 7 with a moments shader on it renders the SCENE as EVSM garbage, so the
//restore also runs unconditionally at the end of the pass.
ok(/this\._endTerrainCasters\(\);\s*\n\s*this\.scene\.background = prevBg;/.test(csmSrc),
   '...and again on the way out, in case a pass left early');
ok(/patchProvider: function\(\)\{ return self\.patches; \}/
   .test(fs.readFileSync(path.resolve(ROOT, 'src/js/runtime/director/TerrainDirector.js'), 'utf8')),
   'the director hands the live patch list to the cascade pass');

//THE DEFAULT COVERS EVERY CASCADE. Cascade 2 was held out of the first version on cost and
//the cost did not materialize when it was walked (2026-09-01), so terrain shadows terrain out
//to the last cascade's kilometre rather than stopping at tree distance.
ok(C.DEFAULTS.terrainCaster === true, 'the terrain caster is on by default');
ok(C.DEFAULTS.cascades.every(c => c.extent <= C.DEFAULTS.terrainCasterMaxExtent),
   'and reaches every cascade, checked against their extents rather than by eye');
//⚠ THE CAP IS STILL A REAL GATE, not a formality — it is the first thing to back off if a
//weaker card struggles, and _terrainCasterCovers has to keep honouring it.
ok(C.DEFAULTS.terrainCasterMaxExtent < Infinity &&
   C.DEFAULTS.terrainCasterMaxExtent >= C.DEFAULTS.cascades[2].extent,
   '...by a cap that is still a number, so csmTune can lower it');

//--- (i) THE TERRAIN BIAS IS SIZED TO THE BLUR KERNEL, NOT TO THE TEXEL --------------------
//⚠⚠ THE THIRD FAULT, and the one that survives a perfectly fresh shadow map. casterBias.k = 0.6
//is HALF A TEXEL plus 20% — the depth QUANTIZATION, which is the right bound when the two
//depths being compared come from the same texel (an object onto ground, a character across his
//own fold). Terrain-on-terrain is not that comparison: the receiver is tested against the
//BLURRED moments of its own neighbourhood, the kernel reaches `blurTexels`, and EVSM's negative
//moment is concave — so the mean over a sloped surface's spread falls below the fragment's own
//value and a continuous heightfield shadows itself everywhere it is not flat. No amount of
//re-rendering touches that one: the caster and receiver agree exactly, and the BLUR disagrees.
ok(C.DEFAULTS.terrainCasterBias !== null,
   'the terrain twins do NOT borrow the object bias — that is the wrong quantity for them');
//Pinned against the kernel it has to cover, so the two can never drift apart: shrink the blur
//and this must shrink with it.
ok(Math.abs(C.DEFAULTS.terrainCasterBias -
            (C.DEFAULTS.blurTexels + C.DEFAULTS.casterBias.k)) < 1e-9,
   'and it is blurTexels + the quantization term, derived rather than dialled');
ok(C.DEFAULTS.blurTexels === (C.DEFAULTS.blurWeights.length - 1) + 1.0,
   '...where blurTexels is the kernel reach plus a texel of slack, from the taps themselves');
ok(C.DEFAULTS.terrainCasterBias > C.DEFAULTS.casterBias.k * 5,
   'the two biases differ by nearly an order of magnitude, which is the whole point');
//⚠ THE COST IS REAL AND MUST STAY REPORTABLE. A caster pushed down-sun by k*slope fails to
//shadow anything within that distance of itself, so a ridge's shadow starts late.
{
  const k = C.DEFAULTS.terrainCasterBias, cs = C.DEFAULTS.cascades;
  const lift = Math.cos(14 * Math.PI / 180) / Math.sin(14 * Math.PI / 180);
  const lost = cs.map(c => k * c.extent * lift / c.mapSize);
  ok(lost[0] < 0.15, 'at a 14 deg sun the near cascade loses under 15 cm to the bias');
  //⚠ 2026-09-20: 4.0 -> 6.0. The far cascade went 8192² -> 4096² so the three cascades could
  //be LAYERS OF ONE sampler2DArray (an array has one size for every layer), and this bias is
  //measured in TEXELS — so halving the resolution doubles what it costs on the ground, 2.8 m
  //-> 5.6 m of ridge shadow that starts late at a 14 deg sun. The bound is re-pinned to the
  //trade that was agreed, not removed: 6.0 still fails if the far cascade halves again.
  ok(lost[2] < 6.0 && lost[2] > lost[1] && lost[1] > lost[0],
     '...and the cost grows with the cascade, landing where the shadow is coarse anyway');
}

//⚠ AND THE SKIRT KNOB MUST LIVE IN DEFAULTS, because the constructor only copies keys it finds
//there — a knob added to the config and not to this object is silently ignored.
ok('terrainCasterSkirts' in C.DEFAULTS && C.DEFAULTS.terrainCasterSkirts === false,
   'skirt walls are off as casters by default, and the key exists for the constructor to copy');


//--- (h) THE MORPH IS PART OF THE MAP'S INPUT ---------------------------------------------
//⚠⚠ THE SECOND HALF OF THE IDENTITY INVARIANT, and the one 19f5940 shipped without. Sharing
//the uniforms makes the caster the drawn terrain AT THE MOMENT IT RASTERIZES — which also
//means the map goes wrong the moment the drawn terrain morphs underneath it. morphT is a
//function of u_cameraPos (including its ALTITUDE, through max(camY - u_reliefTop, 0)) and of
//u_morphFloor, and neither of the staleness signals that existed can see either one: the
//pivot key is ground-anchored, so a camera flying straight up does not move it, and the
//patch-set invalidation fires on ASSIGNMENT while the spawn-collapse floor decays for another
//~350 ms afterwards. A cascade holding the old morph is terrain shadowing its own stale self,
//which is banded acne — and it is invisible at ground level only because a 0.39 cm pivot texel
//re-renders everything every frame down there.
{
  new Function('THREE', 'window', 'ALand', 'module',
    fs.readFileSync(path.resolve(ROOT, 'src/js/runtime/geometry/CDLODPatch.js'), 'utf8')
  )(THREE, win, win.ALand, {});
  const Patch = win.ALand.runtime.CDLODPatch;
  ok(typeof Patch === 'function', 'CDLODPatch loads headless');

  //A patch is only its uniforms as far as this gate is concerned; the mesh needs a real THREE.
  function patchAt(ox, oz, size, bands){
    const p = Object.create(Patch.prototype);
    p.material = {uniforms: {
      u_patchOrigin: {value: {x: ox, y: oz}},
      u_patchSize:   {value: size},
      u_morphStart:  {value: bands[0]}, u_morphEnd:  {value: bands[1]},
      u_morphStart2: {value: bands[2]}, u_morphEnd2: {value: bands[3]},
      u_morphFloor:  {value: 0}
    }};
    p._morphFloorT0 = -1;
    return p;
  }
  //Off = the director's 1e9 sentinel for "this stage does not run".
  const OFF = [1e9, 1e9 + 1, 1e9, 1e9 + 1];

  //A patch sitting far inside its own band cannot morph at all: morphT is pinned at 0 and no
  //amount of camera movement changes what it draws. This is the common case, and the reason
  //the gate costs nothing on a world that is not morphing.
  ok(patchAt(0, 0, 16, [100, 120, ...OFF.slice(2)]).morphSensitivity({x: 0, y: 0, z: 0}, 0) === 0,
     'a patch pinned outside its morph band reports no sensitivity');
  ok(patchAt(0, 0, 16, OFF).morphSensitivity({x: 0, y: 0, z: 0}, 0) === 0,
     'and a top-lod patch with no parent to collapse into reports none either');

  //Inside the band, morphT = (d - start)/(end - start), so a metre of camera movement is
  //1/(end - start) of morphT. The default bands are 20 % of each ring, i.e. 4 m at the finest.
  const live = patchAt(10, 0, 16, [16, 20, ...OFF.slice(2)]);   //10 m to 30.5 m away
  ok(Math.abs(live.morphSensitivity({x: 0, y: 0, z: 0}, 0) - 0.25) < 1e-9,
     'a patch straddling a 4 m band moves 0.25 of morphT per metre of camera movement');

  //⚠ THE ALTITUDE TERM IS THE WHOLE POINT. Same camera XZ, same patch, camera 400 m up: the
  //patch is now 400 m away in the morph metric and a completely different band is live. A gate
  //that read only the horizontal distance would report exactly what the pivot key already knew.
  ok(patchAt(100, 0, 16, [16, 20, ...OFF.slice(2)])
       .morphSensitivity({x: 0, y: 0, z: 0}, 400) === 0,
     'altitude moves a patch out of its band...');
  ok(patchAt(100, 0, 16, [380, 420, ...OFF.slice(2)])
       .morphSensitivity({x: 0, y: 0, z: 0}, 400) > 0,
     '...and into the coarse one a high camera actually draws');
  //And it is GENTLER up there, which is why this does not cost a re-render per frame in the
  //editor: the bands a high camera draws are the wide ones.
  ok(patchAt(100, 0, 16, [380, 420, ...OFF.slice(2)])
       .morphSensitivity({x: 0, y: 0, z: 0}, 400) <
     live.morphSensitivity({x: 0, y: 0, z: 0}, 0),
     'a coarse band tolerates more movement per re-render than a fine one');

  //⚠ THE RECT, NOT THE CENTRE. A patch whose centre is saturated while half its vertices are
  //mid-band is exactly the one whose drift shows, and a centre sample reports 0 for it.
  const straddle = patchAt(0, 0, 64, [10, 14, ...OFF.slice(2)]);   //centre 45 m away, near edge 0
  ok(straddle.morphSensitivity({x: 0, y: 0, z: 0}, 0) > 0,
     'a patch whose rect crosses the band is live even when its centre is not');

  //Stage 2 is tested too: an over-refined child morphs on the PARENT's band with stage 1 long
  //since pinned at 1, and that geometry is just as much a caster.
  ok(patchAt(100, 0, 16, [1, 2, 90, 130]).morphSensitivity({x: 0, y: 0, z: 0}, 0) > 0,
     'the grandparent morph band counts as well');

  //THE FLOOR SIGNAL. updateMorphFloor is the only thing that knows a spawn-collapse floor is
  //still decaying, so it reports the frames it wrote — including the LAST one, or the settled
  //geometry would be the single state the shadow map never sees.
  const spawn = patchAt(0, 0, 16, OFF);
  spawn._morphFloorT0 = 1000;
  ok(spawn.updateMorphFloor(1100, 350) === true, 'a decaying morph floor reports itself');
  ok(spawn.material.uniforms.u_morphFloor.value < 1, '...and actually moved');
  ok(spawn.updateMorphFloor(1400, 350) === true, 'the final write reports itself too');
  ok(spawn.material.uniforms.u_morphFloor.value === 0 && spawn._morphFloorT0 === -1,
     '...and settles the floor at 0');
  ok(spawn.updateMorphFloor(1500, 350) === false,
     'and a settled patch reports nothing, so the gate stops firing');

  //THE GATE ITSELF, in the director: it must read both signals and it must invalidate, not
  //re-fit. Content-stale is a null key (one cascade per frame); `rendered = false` would
  //escalate to all-at-once, which is what the sun move is for.
  const gate = dirSrc.slice(dirSrc.indexOf('var floorMoving = false'),
                            dirSrc.indexOf('this._tickSunShadows();'));
  ok(gate.length > 0 && /morphSensitivity\(/.test(gate),
     'the director asks every drawn patch how fast its morph moves');
  ok(/updateMorphFloor\(time, this\.morphCatchupMs\)\)\s*floorMoving = true/.test(gate),
     '...and treats a decaying spawn floor as a reason on its own');
  ok(/reliefTop/.test(gate) && /camDy/.test(gate),
     'the drift metric carries the ALTITUDE term, which is the case the pivot key cannot see');
  ok(/this\.invalidateTerrainShadows\(ci\)/.test(gate) && !/invalidateShadows\(/.test(gate),
     'and it goes content-stale, not sun-stale');
  ok(/this\.shadowMorphEps/.test(gate) && /shadowMorphEps = \(opts\.shadowMorphEps/.test(dirSrc),
     'the tolerance is a named, overridable knob rather than a literal in the gate');
  //A gate that never resets its reference would fire once and go quiet; one that resets it
  //every frame would never accumulate. It resets exactly when it fires.
  ok(/mref\.x = this\._tmpCamPos\.x/.test(gate) &&
     gate.indexOf('mref.x = this._tmpCamPos.x') > gate.indexOf('this.invalidateTerrainShadows(ci)'),
     'the reference camera is re-pinned only on the frames it re-renders');
  //PER CASCADE, IN TEXELS. One gate for all three re-rendered the 1 km cascade (25 cm texel) for
  //a millimetre of morph beside the camera, every frame of motion. Each cascade keeps its own
  //reference camera and compares the geometry's displacement (drift x vertex spacing, over the
  //patches in its box) with its own texel.
  ok(/_shadowMorphCams/.test(gate) && /extent \/ csmC\[ci\]\.cfg\.mapSize/.test(gate) &&
     /psz \/ res/.test(gate) && /cfg\.extent \* 0\.75/.test(gate),
     'the morph gate is per cascade: own reference camera, displacement in metres, against its own texel');
  //And the knob is reachable from the console with the rest of them, with a report to falsify
  //it by — the rule that six inert knobs bought (2026-08-28).
  ok(/if\(opts\.shadowMorphEps != null\)\{[\s\S]{0,400}invalidateTerrainShadows\(\)/.test(csmSrc),
     'csmTune({shadowMorphEps}) exists and re-renders the terrain cascades');
  ok(/terrainMorph:/.test(csmSrc) && /sensPerM/.test(csmSrc) && /movePerRenderM/.test(csmSrc),
     '...and csmTune() reports what the gate is seeing, so it can be falsified');
}

console.log((failed ? '' : '') + passed + ' passed, ' + failed + ' failed');
process.exit(failed ? 1 : 0);
