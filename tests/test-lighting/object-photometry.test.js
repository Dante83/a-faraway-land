//object-photometry.test.js — the NARROW patch ObjectMaterial offers materials it does not adopt.
//
//WHAT THIS GUARDS. `adopt()` is the full pipeline and is only for materials a-land owns. A
//third-party lit material — peaceful-island's character today, a-loveable-avatar tomorrow —
//instead calls ensurePhotometry/applyPhotometry, which gives it the two things it cannot work
//out for itself:
//
//  1. the SUN'S MAGNITUDE, because a-land drives renderer.toneMappingExposure globally and a
//     material lit on the pre-SI scale is ~15 stops under (black by day, bright at night);
//  2. optionally the SUN'S SHADOW, because a-land does NOT use three's shadow map for its sun,
//     so `receiveShadow = true` is INERT and a character walks through a hill's shadow at full
//     brightness while the ground around it goes dark.
//
//Both halves are splices into a string, so every failure mode here is either a compile error in
//somebody else's browser or a silent wrong-looking pixel. That is what makes them worth a test.
//
//Run: node tests/test-lighting/object-photometry.test.js   (exit 0 = all pass)

const fs = require('fs');
const path = require('path');
const ROOT = path.resolve(__dirname, '../..');

let pass = 0, fail = 0;
function ok(cond, msg){ if(cond){ pass++; } else { fail++; console.error('FAIL: ' + msg); } }

//--- loading it headless ---------------------------------------------------------------
//ObjectMaterial is a browser module: it reaches for THREE at load and hangs itself off ALand.
//Stubbing is cheaper than it looks — the load path only CONSTRUCTS the uniform bus, so the
//classes need to exist and hold values, not to do any maths.
function V(n){
  const keys = ['x', 'y', 'z', 'w'].slice(0, n);
  return class {
    constructor(...a){ this.set(...a); }
    set(...a){ keys.forEach((k, i) => { this[k] = a[i] || 0; }); return this; }
    copy(o){ keys.forEach(k => { this[k] = o[k]; }); return this; }
  };
}
//A reduced stand-in for r173's chunk: what matters is the ANCHOR and the unrolled loop around
//it, which is the shape applyPhotometry reads out of THREE.ShaderChunk rather than the shader.
const CHUNK = [
  'vec3 irradiance = vec3(0.0);',
  'IncidentLight directLight;',
  '#pragma unroll_loop_start',
  'for ( int i = 0; i < NUM_DIR_LIGHTS; i ++ ) {',
  'getDirectionalLightInfo( directionalLight, directLight );',
  'RE_Direct( directLight, geometryPosition, geometryNormal, geometryViewDir, material, reflectedLight );',
  '}',
  '#pragma unroll_loop_end'
].join('\n');

const THREE = {
  Vector2: V(2), Vector3: V(3), Vector4: V(4),
  Matrix4: class { constructor(){ this.elements = new Array(16).fill(0); } copy(){ return this; } },
  DataTexture: class { constructor(){ this.needsUpdate = false; } },
  Texture: class {}, DataUtils: { toHalfFloat: x => x }, MeshStandardMaterial: class {},
  ShaderChunk: { lights_fragment_begin: CHUNK },
  RGBAFormat: 1, HalfFloatType: 2, LinearFilter: 3, ClampToEdgeWrapping: 4,
  LinearMipmapLinearFilter: 5, NoColorSpace: 6, SRGBColorSpace: 7, FrontSide: 0, DoubleSide: 2
};
const win = { ALand: { runtime: {}, core: {} } };
global.THREE = THREE; global.window = win; global.ALand = win.ALand;
new Function('THREE', 'window', 'ALand', 'module',
  fs.readFileSync(path.resolve(ROOT, 'src/js/runtime/shading/ObjectMaterial.js'), 'utf8')
)(THREE, win, win.ALand, {});
const OM = win.ALand.runtime.ObjectMaterial;
ok(!!OM && typeof OM.applyPhotometry === 'function', 'ObjectMaterial exposes applyPhotometry');

//A shader stub with BOTH stages, because the sunShadow path adds a world-position varying and
//therefore edits the vertex source too. An earlier version of this helper had no vertexShader
//and every sunShadow test here was quietly exercising a path the browser never takes.
function shader(){
  return {
    vertexShader: ['#include <common>', 'void main() {', '  #include <skinning_vertex>',
                   '  #include <project_vertex>', '}'].join('\n'),
    fragmentShader: '#include <lights_fragment_begin>\n#include <lights_fragment_maps>\n',
    uniforms: {}
  };
}

//--- 1. the default is unchanged --------------------------------------------------------
//The magnitude-only patch is what every unadopted material in the scene already runs on, so
//adding an option must not move it.
{
  const s = shader();
  ok(OM.applyPhotometry(s) === true, 'default call still patches');
  const f = s.fragmentShader;
  ok(/uniform vec3 u_alandSunLuxRGB;/.test(f), 'default declares the lux uniforms itself');
  ok(!/alandObjectSunShadow/.test(f), 'default does NOT pull in the shadow');
  ok(!/uniform sampler2DArray u_alandCsmArray;/.test(f), '...nor the cascade array');
  ok(f.indexOf('directLight.color = u_alandSunLuxRGB') !== -1, 'default substitutes the sun');
  ok(!!s.uniforms.u_alandSunLuxRGB && !s.uniforms.u_alandCsmArray,
     'default binds the three magnitude uniforms and no more');
}

//--- 2. sunShadow pulls in SUN_GLSL, and EXACTLY ONCE ------------------------------------
//SUN_GLSL is self-declaring: it carries all 23 uniforms including the three the magnitude-only
//path emits by hand. Emitting both is a DUPLICATE UNIFORM, which is a compile error in the
//browser and nowhere else — precisely the failure this suite exists to catch early.
{
  const s = shader();
  ok(OM.applyPhotometry(s, {sunShadow: true, worldPos: 'vLiamWorldPos'}) === true,
     'sunShadow call patches');
  const f = s.fragmentShader;
  const dup = (f.match(/uniform vec3 u_alandSunLuxRGB;/g) || []).length;
  ok(dup === 1, `u_alandSunLuxRGB declared exactly once (got ${dup} — >1 will not compile)`);
  ok((f.match(/uniform vec3 u_alandEnvScale;/g) || []).length === 1, 'u_alandEnvScale once');
  ok(/float alandObjectSunShadow\(vec3 wpos\)/.test(f), 'the cascade function is defined');
  ok(/float alandHorizonShadow\(vec2 worldXZ, vec3 L\)/.test(f), 'the horizon function is defined');
}

//--- 3. the caller's varying is what gets sampled ----------------------------------------
//SUN_GLSL references no varyings at all — it takes the world position as an argument — which is
//the whole reason a third party can pass its OWN. Both lookups are world-space, so both need it.
{
  const s = shader();
  OM.applyPhotometry(s, {sunShadow: true, worldPos: 'vLiamWorldPos'});
  const f = s.fragmentShader;
  ok(/alandHorizonShadow\(vLiamWorldPos\.xz, alandL\)/.test(f), 'horizon reads the caller varying');
  ok(/alandObjectSunShadow\(vLiamWorldPos\)/.test(f), 'cascades read the caller varying');
  ok(!/vAlandWorldPos/.test(f), 'no leftover reference to adopt()\'s own varying');

  const d = shader();
  OM.applyPhotometry(d, {sunShadow: true});
  ok(/alandObjectSunShadow\(vAlandWorldPos\)/.test(d.fragmentShader),
     'omitting worldPos falls back to adopt()\'s varying');
}

//--- 4. THE ORDERING THAT STILL COMPILES -------------------------------------------------
//alandVis is a visibility FRACTION and has to scale what the light is worth, so the lux
//assignment must land BEFORE the multiply. The other order compiles perfectly and silently
//throws the shadow away — the object is correctly bright and never darkens.
{
  const s = shader();
  OM.applyPhotometry(s, {sunShadow: true, worldPos: 'vW'});
  const f = s.fragmentShader;
  const lux = f.indexOf('directLight.color = u_alandSunLuxRGB');
  const mul = f.indexOf('directLight.color *= alandVis');
  ok(lux !== -1 && mul !== -1, 'both the substitution and the visibility multiply are present');
  ok(lux < mul, 'the lux substitution comes BEFORE the visibility multiply');

  //A hill occludes EVERY celestial light, so the horizon term sits outside the index guard;
  //the cascades are rendered from the sun alone, so they sit inside it. A moon handed the
  //sun's cascades is the bug this shape prevents.
  const guard = f.indexOf('#if UNROLLED_LOOP_INDEX == 0');
  const horizon = f.indexOf('float alandVis = alandHorizonShadow');
  const casc = f.indexOf('alandVis *= alandObjectSunShadow');
  ok(horizon < guard, 'the horizon term applies to every directional light');
  ok(casc > guard, 'the cascades apply to light 0 only');
}

//--- 5. parity with adopt() --------------------------------------------------------------
//An object lit through the narrow patch and the ground lit through adopt()/terrain.frag have to
//agree, or the character reads as cut out of the scene. Same functions, same order.
{
  const src = fs.readFileSync(path.resolve(ROOT, 'src/js/runtime/shading/ObjectMaterial.js'), 'utf8');
  const s = shader();
  OM.applyPhotometry(s, {sunShadow: true, worldPos: 'vAlandWorldPos'});
  for(const line of ['float alandVis = alandHorizonShadow(vAlandWorldPos.xz, alandL);',
                     'alandVis *= alandObjectSunShadow(vAlandWorldPos);',
                     'directLight.color *= alandVis;']){
    ok(s.fragmentShader.indexOf(line) !== -1 && src.indexOf(line) !== -1,
       'narrow patch and _sunLitChunk agree on: ' + line);
  }
}

//--- 6. idempotence and the program cache key --------------------------------------------
{
  const s = shader();
  OM.applyPhotometry(s, {sunShadow: true});
  ok(OM.applyPhotometry(s, {sunShadow: true}) === false,
     'a second call declines rather than re-declaring every uniform');

  //three shares one compiled program between materials with matching keys, and a shadowed and
  //an unshadowed patch are DIFFERENT programs — one carries SUN_GLSL and three samplers.
  const mk = o => {
    const m = {isMeshStandardMaterial: true, name: 'm', type: 'MeshStandardMaterial'};
    OM.ensurePhotometry(m, o);
    return m.customProgramCacheKey();
  };
  ok(mk({sunShadow: true}) !== mk(), 'the cache key distinguishes the shadowed variant');
}

//--- 7. the sweep must not guess a varying ------------------------------------------------
//sweepPhotometry walks strangers' materials. It cannot know how any of them spell their world
//position, so it must never request the shadow on their behalf — a guessed name would not
//compile. A third party asks for itself, first, and idempotence makes the later sweep a no-op.
{
  const m = {isMeshStandardMaterial: true, name: 'liam', type: 'MeshStandardMaterial'};
  ok(OM.ensurePhotometry(m, {sunShadow: true, worldPos: 'vLiamWorldPos'}) === true,
     'the owner patches first, with its own varying');
  ok(OM.ensurePhotometry(m) === false, 'a later sweep is a no-op and cannot downgrade it');
}

//--- 8. the sharesBus diagnostic must ask the SHADER, not the material -------------------
//A lit material has no `.uniforms` — three puts that only on ShaderMaterial — so a check
//written as `m.uniforms && ...` answers false for every MeshStandardMaterial that ever
//existed. That is not a harmless nit: `sharesBus: false` is the specific alarm for "this
//object is frozen at whatever the sun was when it compiled", and it was firing on healthy
//materials, in a report whose whole job is to say which object is really broken.
{
  const m = {isMeshStandardMaterial: true, name: 'diag', type: 'MeshStandardMaterial'};
  OM.ensurePhotometry(m);
  ok(m.uniforms === undefined, 'premise: a lit material genuinely has no .uniforms');
  const sh = shader();
  m.onBeforeCompile(sh, null);          //compile it, so the patch and the handle land
  const rep = OM.dumpPhotometry(m);
  ok(rep.sharesBus === true,
     'a healthy patched material reports sharesBus TRUE (got ' + rep.sharesBus + ')');

  //And it must still catch the real fault it was written for: a COPIED uniform table.
  const m2 = {isMeshStandardMaterial: true, name: 'frozen', type: 'MeshStandardMaterial'};
  OM.ensurePhotometry(m2);
  const sh2 = shader();
  m2.onBeforeCompile(sh2, null);
  sh2.uniforms.u_alandSunLuxOn = {value: OM._bus().u_alandSunLuxOn.value};   //a copy, not the bus
  ok(OM.dumpPhotometry(m2).sharesBus === false, 'a copied uniform is still reported');
}

//--- 9. sky visibility, and the identity it rests on --------------------------------------
//In shade the sun is gone, so whatever occludes the AMBIENT is the entire shading. The ground
//occludes its own from the light bake and an adopted object from the probe grid; a narrow-patch
//material had neither and took the full hemisphere everywhere, staying bright at the foot of a
//hill while the grass beside it darkened.
{
  const s = shader();
  OM.applyPhotometry(s, {sunShadow: true, worldPos: 'vLiamWorldPos'});
  const f = s.fragmentShader;
  ok(/float alandHorizonSkyVis\(vec2 worldXZ\)/.test(f), 'the sky-visibility function is defined');
  //(2026-12-06) The sky a moving receiver sees comes from the SKY VOLUME (alandSkyVolAt: terrain,
  //canopy and every object over it), falling back to the terrain skyline (alandHorizonSkyVis) with no
  //volume; only the sky HALF is occluded (the environment's lower half is the ground's bounce).
  ok(/float alandSkyVolAt\(vec3 wpos\)/.test(f) && /return alandHorizonSkyVis\(wpos\.xz\)/.test(f),
     'the sky volume lookup is defined, with the terrain skyline as its fallback');
  ok(/alandSkyV = alandSkyVolAt\(vLiamWorldPos\)/.test(f), "it is read at the CHARACTER's own world position");
  ok(/iblIrradiance \*= u_alandEnvScale \* alandSkyMultiBounce\(alandVd, diffuseColor\.rgb\)/.test(f) &&
     /alandVd = mix\(1\.0, alandSkyV, clamp\(0\.5 \+ 0\.5 \* alandNw\.y/.test(f),
     'indirect DIFFUSE is occluded (sky half, multi-bounce compensated)');
  ok(/radiance \*= u_alandEnvScale \* alandVs/.test(f) && /reflect\(normalize\(vLiamWorldPos - cameraPosition\), alandNw\)\.y/.test(f),
     'indirect SPECULAR is occluded (where it mirrors the sky)');
  const s2 = shader();
  OM.applyPhotometry(s2, {sunShadow: true, worldPos: 'vLiamWorldPos', localReflection: true});
  ok(/float alandVs = 1\.0;/.test(s2.fragmentShader), 'a material with its own LOCAL reflection keeps its reflection un-occluded');

  //It rides on the shadow option, because it reads the atlas that option binds. A
  //magnitude-only material must be untouched — it has no world position to sample at.
  const g = shader();
  OM.applyPhotometry(g);
  ok(!/SkyVis/.test(g.fragmentShader), 'the magnitude-only path gains no occlusion');
  ok(/iblIrradiance \*= u_alandEnvScale;/.test(g.fragmentShader), '...and is otherwise unchanged');
}

//THE IDENTITY, checked numerically rather than asserted in a comment. cos^2 is the easy thing
//to "simplify" to cos, which is the UNWEIGHTED solid-angle fraction and over-darkens every
//sheltered spot. For a skyline at theta the cosine-weighted visible sky is
//  integral(theta..PI/2) cos.sin dphi / integral(0..PI/2) cos.sin dphi  =  1 - sin^2 = cos^2.
{
  const N = 200000;
  function numeric(theta){                       //Monte-Carlo the cosine-weighted hemisphere
    let vis = 0, tot = 0;
    for(let i = 0; i < N; i++){
      const phi = Math.asin(Math.sqrt((i + 0.5) / N));   //cosine-distributed elevation
      const w = 1;
      tot += w;
      if(phi >= theta) vis += w;                 //above the skyline = sky
    }
    return vis / tot;
  }
  for(const deg of [0, 15, 30, 45, 60]){
    const th = deg * Math.PI / 180;
    const closed = Math.cos(th) * Math.cos(th);
    ok(Math.abs(numeric(th) - closed) < 0.01,
       `skyline ${deg} deg: cos^2 = ${closed.toFixed(3)} matches the integral ` +
       `(${numeric(th).toFixed(3)})`);
    //And the wrong-but-tempting form is meaningfully different, so the test has teeth.
    if(deg > 0) ok(Math.abs(Math.cos(th) - closed) > 0.02, `...and cos(${deg}) is NOT the answer`);
  }
  //Open sky is fully lit; a 90 degree wall overhead is fully dark.
  ok(Math.abs(Math.cos(0) ** 2 - 1) < 1e-9, 'an open sky occludes nothing');
  ok(Math.cos(Math.PI / 2) ** 2 < 1e-9, 'a skyline at the zenith admits nothing');

  //⚠ NEGATIVE SKYLINES MUST CLAMP. A hilltop sees BELOW the horizontal and the atlas stores
  //that as a negative angle — cos^2 of which exceeds 1 and would BRIGHTEN the peak above open
  //sky. The shader clamps with max(...,0.0); this is the reason why.
  const src = fs.readFileSync(path.resolve(ROOT, 'src/js/runtime/shading/ObjectMaterial.js'), 'utf8');
  ok(/cos\(max\(alandHzSlice\(k, uv\), 0\.0\)\)/.test(src),
     'the skyline is clamped at 0 before cos^2');
}

//--- 10. THE VARYING MUST NOT BE THE CALLER'S PROMISE ------------------------------------
//THE REGRESSION. `worldPos` was originally required, and peaceful-island passed the varying its
//own shading splice declares. But that splice runs behind an ALLOW-LIST (skin, cloth, hair)
//while SI magnitudes are handed out UNCONDITIONALLY, because units are not a look — so the
//materials in the second set and not the first compiled against an identifier that had never
//been declared and the program failed to link. Four materials, no character, and a wall of
//"'vLiamWorldPos' : undeclared identifier". Omitting worldPos must therefore be self-sufficient.
{
  const s = {
    vertexShader: ['#include <common>', 'void main() {', '  #include <skinning_vertex>',
                   '  #include <project_vertex>', '}'].join('\n'),
    fragmentShader: '#include <lights_fragment_begin>\n#include <lights_fragment_maps>\n',
    uniforms: {}
  };
  ok(OM.applyPhotometry(s, {sunShadow: true}) === true, 'patches with no varying offered');
  const v = s.vertexShader, f = s.fragmentShader;
  ok(/varying vec3 vAlandWorldPos;/.test(v), 'the vertex stage declares the varying');
  ok(/varying vec3 vAlandWorldPos;/.test(f), 'the fragment stage declares it too');
  ok(/alandHorizonShadow\(vAlandWorldPos\.xz/.test(f), 'and the lookups use it');

  //WHERE it is written is the whole correctness of it: after <skinning_vertex> has posed
  //`transformed`, before <project_vertex> consumes it. Earlier is the bind pose; later is
  //after gl_Position was already built from it.
  ok(v.indexOf('#include <skinning_vertex>') < v.indexOf('vAlandWorldPos ='),
     'written AFTER skinning, or a posed mesh samples its bind pose');
  ok(v.indexOf('vAlandWorldPos =') < v.indexOf('#include <project_vertex>'),
     'written BEFORE projection');
  ok(/USE_INSTANCING/.test(v) && /instanceMatrix/.test(v),
     'an InstancedMesh needs its instanceMatrix or it samples the shadow at the origin');
  //Rule 1 again: append, never consume.
  ok((v.match(/#include <project_vertex>/g) || []).length === 1, 'the anchor survives');
  ok((v.match(/#include <common>/g) || []).length === 1, 'so does <common>');
}

//A caller that DOES have its own varying must still be able to say so, and must not then get a
//second one declared on top of it.
{
  const s = {
    vertexShader: '#include <common>\nvoid main() {\n  #include <project_vertex>\n}',
    fragmentShader: 'varying vec3 vMine;\n#include <lights_fragment_begin>\n',
    uniforms: {}
  };
  OM.applyPhotometry(s, {sunShadow: true, worldPos: 'vMine'});
  ok(/alandHorizonShadow\(vMine\.xz/.test(s.fragmentShader), 'the offered varying is used');
  ok(!/vAlandWorldPos/.test(s.vertexShader), 'and no second varying is injected');
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
