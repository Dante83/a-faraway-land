//sky-environment.test.js — the parts of SkyEnvironment that are pure arithmetic, and the
//one contract that fails SILENTLY if it drifts.
//
//THE CONTRACT WORTH GUARDING. The terrain shader addresses the PMREM atlas through
//CUBEUV_TEXEL_WIDTH/HEIGHT/MAX_MIP, which are #defines computed in TerrainMaterial from
//ENV_CUBE_SIZE — not uniforms read off the texture. PMREMGenerator, meanwhile, sizes its
//cube faces as (equirect width / 4). If those two ever disagree, nothing errors: the shader
//samples the wrong rows of the atlas and paints the terrain with smeared sky. There is no
//GPU in this test and there does not need to be — the whole failure is in the arithmetic.
//
//Run headless: no THREE, no DOM. SkyEnvironment.update() early-outs without THREE, and the
//two seams below (_equirect, _size) are pure.

global.ALand = { runtime: {}, core: {} };

var path = require('path');
var SRC = path.join(__dirname, '..', '..', 'src', 'js', 'runtime', 'shading');
require(path.join(SRC, 'TerrainMaterial.js'));
require(path.join(SRC, 'SkyEnvironment.js'));

var TM = ALand.runtime.TerrainMaterial;
var SE = ALand.runtime.SkyEnvironment;

var passed = 0, failed = 0;
function ok(cond, msg){
  if(cond){ passed++; }
  else { failed++; console.log('  [FAIL] ' + msg); }
}

//--- 1. the CubeUV sizing must reproduce three's generateCubeUVSize() exactly -------------
//Transcribed from WebGLProgram: maxMip = log2(imageHeight) - 2, texelHeight = 1/imageHeight,
//texelWidth = 1/(3 * max(2^maxMip, 7*16)), with imageHeight = 4 * cubeSize from
//PMREMGenerator._allocateTargets.
var cube = TM.ENV_CUBE_SIZE;
var imageHeight = 4 * cube;
var maxMip = Math.log2(imageHeight) - 2;

ok(typeof cube === 'number' && cube > 0, 'ENV_CUBE_SIZE is a positive number');
ok(Math.abs(cube - Math.pow(2, Math.round(Math.log2(cube)))) < 1e-9,
   'ENV_CUBE_SIZE is a power of two (PMREM mip chain assumes it)');
ok(Number.isInteger(maxMip), 'maxMip is an integer for this cube size (got ' + maxMip + ')');

//--- 2. the equirect must be exactly 4x the cube size ------------------------------------
var sz = SE._size();
ok(sz[0] === 4 * cube, 'equirect width is 4 * ENV_CUBE_SIZE (got ' + sz[0] + ')');
ok(sz[1] === 2 * cube, 'equirect height is half its width (got ' + sz[1] + ')');

//--- 3. the projection must match three's equirectUv() -----------------------------------
//If this drifts, the sky ends up rotated or mirrored in every reflection.
var W = sz[0], H = sz[1];
function dirOf(ix, iy){
  var v = (iy + 0.5) / H, y = Math.sin((v - 0.5) * Math.PI);
  var r = Math.sqrt(Math.max(0, 1 - y * y));
  var u = (ix + 0.5) / W, phi = (u - 0.5) * Math.PI * 2;
  return [r * Math.cos(phi), y, r * Math.sin(phi)];
}
function equirectUv(d){                       //three's, verbatim
  return [Math.atan2(d[2], d[0]) / (Math.PI * 2) + 0.5,
          Math.asin(Math.max(-1, Math.min(1, d[1]))) / Math.PI + 0.5];
}
var worst = 0;
for(var iy = 0; iy < H; iy += 7){
  for(var ix = 0; ix < W; ix += 11){
    var uv = equirectUv(dirOf(ix, iy));
    worst = Math.max(worst, Math.abs(uv[0] - (ix + 0.5) / W), Math.abs(uv[1] - (iy + 0.5) / H));
  }
}
ok(worst < 1e-9, 'texel -> direction -> equirectUv round-trips (worst ' + worst.toExponential(2) + ')');
ok(dirOf(0, 0)[1] < -0.9, 'row 0 faces DOWN — DataTexture does not flip Y, so row 0 is ground');
ok(dirOf(0, H - 1)[1] > 0.9, 'the last row faces UP (zenith)');

//--- 4. RADIANCE, not irradiance ---------------------------------------------------------
//The sun state carries irradiance (what the lights are set with); a reflection samples
//radiance. For a uniform hemisphere they differ by exactly PI. Getting this wrong is
//invisible on rough ground and glaring on anything smooth, so pin it: integrate the sky
//half back over the cosine-weighted hemisphere and it must return the ambient it came from.
var AMB = {r: 0.4, g: 0.5, b: 0.7};
var flat = {
  altitude: 0.9, azimuth: 1.0, direction: {x: 0, y: 1, z: 0},
  ambient: AMB, bg: AMB, ambientIntensity: 1.0,
  color: {r: 1, g: 1, b: 1}, intensity: 0        //no sun: isolate the dome
};
var d0 = SE._equirect(flat, [0, 0, 0]);          //black ground: isolate the sky half

var E = [0, 0, 0], wsum = 0;
for(var iy2 = 0; iy2 < H; iy2++){
  var v2 = (iy2 + 0.5) / H, y2 = Math.sin((v2 - 0.5) * Math.PI);
  if(y2 <= 0) continue;
  var dOmega = Math.cos((v2 - 0.5) * Math.PI) * (Math.PI / H) * (2 * Math.PI / W);
  for(var ix2 = 0; ix2 < W; ix2++){
    var o = (iy2 * W + ix2) * 4;
    E[0] += d0[o] * y2 * dOmega; E[1] += d0[o + 1] * y2 * dOmega; E[2] += d0[o + 2] * y2 * dOmega;
    wsum += y2 * dOmega;
  }
}
ok(Math.abs(wsum - Math.PI) < 0.02, 'cosine-weighted hemisphere integrates to PI (got ' + wsum.toFixed(4) + ')');
ok(Math.abs(E[0] - AMB.r) < 0.02 && Math.abs(E[1] - AMB.g) < 0.02 && Math.abs(E[2] - AMB.b) < 0.02,
   'a uniform sky integrates back to the ambient irradiance it was built from (got ' +
   E.map(function(x){ return x.toFixed(3); }).join(', ') + ')');

//--- 5. the ground half is ground ---------------------------------------------------------
//A reflective surface tilted below horizontal must see earth, not more sky — that is what
//stops a synthesised environment reading as "floating in a void".
var lit = {
  altitude: 1.2, azimuth: 0.4, direction: {x: 0, y: 1, z: 0},
  ambient: AMB, bg: AMB, ambientIntensity: 1.0,
  color: {r: 1, g: 0.5, b: 0.25}, intensity: 3
};
var dR = SE._equirect(lit, [1, 0, 0]);           //pure red ground
var dG = SE._equirect(lit, [0, 1, 0]);           //pure green ground
var nadir = 0 * 4;                               //row 0, column 0 = straight down
ok(dR[nadir] > dG[nadir], 'ground albedo tints the lower hemisphere (red ground is redder)');
ok(dG[nadir + 1] > dR[nadir + 1], '...and the green one is greener');

var zen = ((H - 1) * W) * 4;
ok(Math.abs(dR[zen] - dG[zen]) < 1e-6, 'ground albedo does NOT leak into the zenith');

//--- 6. the sun leaves a bright spot, in the right place -----------------------------------
var side = {
  altitude: 0.2, azimuth: 0, direction: {x: 1, y: 0.2, z: 0},
  ambient: AMB, bg: AMB, ambientIntensity: 1.0,
  color: {r: 1, g: 1, b: 1}, intensity: 3
};
var dS = SE._equirect(side, [0.3, 0.3, 0.3]);
var best = -1, bestI = -1;
for(var i = 0; i < W * H; i++){ if(dS[i * 4] > best){ best = dS[i * 4]; bestI = i; } }
var bx = bestI % W, by = Math.floor(bestI / W);
var bd = dirOf(bx, by);
var sd = [1, 0.2, 0]; var sl = Math.hypot(sd[0], sd[1], sd[2]);
var align = (bd[0] * sd[0] + bd[1] * sd[1] + bd[2] * sd[2]) / sl;
ok(align > 0.99, 'the brightest texel lies along the sun direction (align ' + align.toFixed(4) + ')');

var noSun = SE._equirect(
  {altitude: -0.2, azimuth: 0, direction: {x: 1, y: -0.2, z: 0},
   ambient: AMB, bg: AMB, ambientIntensity: 1.0, color: {r: 1, g: 1, b: 1}, intensity: 0},
  [0.3, 0.3, 0.3]);
var peak = 0;
for(var j = 0; j < W * H; j++) peak = Math.max(peak, noSun[j * 4]);
ok(peak < 0.5, 'a set sun (intensity 0) leaves no glow behind (peak ' + peak.toFixed(3) + ')');

//--- 7. every value must be finite and non-negative ----------------------------------------
//A NaN here does not throw; it propagates into the PMREM and turns a reflection black.
var bad = 0;
for(var k = 0; k < dS.length; k++) if(!isFinite(dS[k]) || dS[k] < 0) bad++;
ok(bad === 0, 'no NaN/Inf/negative radiance in the generated equirect (' + bad + ' bad)');

//--- 8. update() must be inert without THREE, not throw ------------------------------------
ok(SE.update(null, null, null) === false, 'update() with no renderer is a no-op, not a throw');
ok(SE.update({}, {}, flat) === false, 'update() without THREE is a no-op, not a throw');

//--- 9. THE CAPTURE PATH: both sources must land on the SAME atlas size ---------------------
//This is the silent-corruption one. PMREMGenerator sizes itself differently per source:
//  fromEquirectangular → cubeSize = image.width / 4
//  fromCubemap         → cubeSize = image[0].width
//The terrain shader's CUBEUV_* defines are baked from ENV_CUBE_SIZE and cannot adapt, so if
//the two paths disagree the captured sky samples the wrong rows of the atlas — no error, just
//smeared garbage on the terrain. Assert they agree, in the same arithmetic PMREM uses.
ok(SE._cubeSize() === cube, 'the capture path renders at exactly ENV_CUBE_SIZE');
ok(sz[0] / 4 === SE._cubeSize(),
   'fromEquirectangular(width/4) and fromCubemap(face) resolve to the same cube size');

//--- 10. the sky layer must not collide with the shadow-caster layer -----------------------
//TerrainSunCSM renders its cascades with cam.layers.set(CASTER_LAYER). If the sky shared that
//layer the dome would be rasterized into every shadow cascade — a 5000-unit sphere around the
//camera, which would swallow the whole map in shadow.
var fs = require('fs');
var csmSrc = fs.readFileSync(
  path.join(__dirname, '..', '..', 'src', 'js', 'runtime', 'terrain', 'TerrainSunCSM.js'), 'utf8');
var m = csmSrc.match(/var\s+CASTER_LAYER\s*=\s*(\d+)/);
ok(!!m, 'found CASTER_LAYER in TerrainSunCSM.js (if this fails the check below is vacuous)');
ok(m && SE._skyLayer() !== parseInt(m[1], 10),
   'SKY_LAYER (' + SE._skyLayer() + ') differs from CASTER_LAYER (' + (m ? m[1] : '?') + ')');
ok(SE._skyLayer() >= 0 && SE._skyLayer() <= 31, 'SKY_LAYER is a legal three.js layer');

//--- 11. setSkySource moves the whole subtree onto the layer, and gives it back -------------
//enable/disable, never set: the dome must stay on layer 0 so the main camera still draws the
//sky the player is looking at. A `set` here would make the sky invisible to everything except
//our capture camera — which is the kind of bug that only shows up in the browser.
function fakeLayers(){
  var on = {0: true};
  return {
    enable: function(n){ on[n] = true; },
    disable: function(n){ delete on[n]; },
    set: function(n){ on = {}; on[n] = true; },
    has: function(n){ return !!on[n]; }
  };
}
function fakeNode(){ return {layers: fakeLayers(), children: []}; }
var root = fakeNode(), child = fakeNode();
root.children.push(child);
root.traverse = function(cb){ cb(root); cb(child); };

ok(SE.isCapturing() === false, 'no sky source registered to start with');
ok(SE.setSkySource(root) === true, 'setSkySource accepts an Object3D');
ok(SE.isCapturing() === true, 'isCapturing() flips once a source is registered');
ok(root.layers.has(SE._skyLayer()), 'the root is on SKY_LAYER');
ok(child.layers.has(SE._skyLayer()), '...and so is its subtree — traverse, not just the root');
ok(root.layers.has(0) && child.layers.has(0),
   'layer 0 SURVIVES — the player must still see the sky (enable, not set)');

SE.setSkySource(null);
ok(SE.isCapturing() === false, 'passing null goes back to synthesis');
ok(!root.layers.has(SE._skyLayer()) && !child.layers.has(SE._skyLayer()),
   'the layer flag is taken back off the whole subtree');
ok(root.layers.has(0), '...without disturbing layer 0');

//--- 12. detection must be safe on a page with no a-starry-sky ------------------------------
ok(SE._findStarrySky() === null, 'the dome probe returns null (not a throw) with no StarrySky');
global.window = {StarrySky: {skyDirectorRef: null}};
ok(SE._findStarrySky() === null, '...and with a sky director that has not come up yet');
global.window = {StarrySky: {skyDirectorRef: {renderers: {atmosphereRenderer: {skyMesh: {}}}}}};
ok(SE._findStarrySky() === null, '...and with a dome not yet added to the scene (no parent)');
global.window = {StarrySky: {skyDirectorRef: {renderers: {atmosphereRenderer:
  {skyMesh: {parent: {}}}}}}};
ok(SE._findStarrySky() !== null, 'the dome IS found once it is parented into the scene');
delete global.window;

//--- 13. the env uniforms must be SHARED BY REFERENCE across patch materials ---------------
//THE SECOND SILENT FAILURE, and it cost a whole dist build. TerrainMaterial builds its
//uniforms with THREE.UniformsUtils.merge(), and merge() runs cloneUniforms(), which
//DEEP-COPIES every entry. So the u_env* entries the source calls "SHARED BY REFERENCE, not
//copied" were in fact private per patch, and TerrainMaterial.setEnvironment()'s single write
//landed on an object no material read. cloneUniforms ALSO refuses render-target textures
//outright — and the PMREM environment is exactly that — so even a value copy would be null.
//
//Measured in the greenfield dist: SkyEnvironment captured a-starry-sky's dome, scene
//.environment was set, setEnvironment() accepted the atlas without a warning, and every
//patch still had u_envMap === null. The terrain never sampled the sky; nothing errored.
//
//The THREE stub below reproduces three's real cloning semantics (including the
//render-target refusal), so this check fails against the pre-fix constructor rather than
//against a convenient fiction.
(function(){
  function clone(src){                       //three's cloneUniforms, in miniature
    var dst = {};
    for(var u in src){
      dst[u] = {};
      for(var p in src[u]){
        var v = src[u][p];
        if(v && v.isRenderTargetTexture) dst[u][p] = null;      //three warns and drops it
        else if(v && v.clone) dst[u][p] = v.clone();
        else dst[u][p] = v;
      }
    }
    return dst;
  }
  function vec(n){
    return function(){ this.set = function(){ return this; };
                       this.copy = function(){ return this; };
                       this.clone = function(){ return new (vec(n))(); }; };
  }
  global.THREE = {
    Color: function(){ this.clone = function(){ return new THREE.Color(); }; },
    Vector2: vec(2), Vector3: vec(3), Vector4: vec(4),
    Matrix4: function(){ this.clone = function(){ return new THREE.Matrix4(); }; },
    FrontSide: 0, GLSL3: '300 es',
    ShaderChunk: {},
    UniformsLib: {fog: {}, lights: {}},
    UniformsUtils: {
      merge: function(list){
        var out = {};
        list.forEach(function(u){ var c = clone(u); for(var k in c) out[k] = c[k]; });
        return out;
      }
    },
    ShaderMaterial: function(def){ this.uniforms = def.uniforms; this.defines = def.defines;
                                   this.userData = {}; }
  };
  //Re-require TerrainMaterial with THREE present (the module reads THREE at construction).
  delete require.cache[require.resolve(path.join(SRC, 'TerrainMaterial.js'))];
  require(path.join(SRC, 'TerrainMaterial.js'));
  var TM2 = ALand.runtime.TerrainMaterial;
  ALand.runtime.shaders = {terrainVert: '', terrainFrag: ''};

  var a = new TM2({}), b = new TM2({});
  ok(a.uniforms.u_envMap === b.uniforms.u_envMap,
     'two patch materials share ONE u_envMap uniform object (merge() clones — it must be ' +
     're-aliased afterwards)');
  ok(a.uniforms.u_envOn === b.uniforms.u_envOn, '...and one u_envOn');

  //The end-to-end shape of the bug: one setEnvironment call, every patch sees it.
  var fakePmrem = {isRenderTargetTexture: true, image: {height: 4 * TM2.ENV_CUBE_SIZE}};
  ok(TM2.setEnvironment(fakePmrem) === true, 'setEnvironment accepts a correctly-sized atlas');
  ok(a.uniforms.u_envMap.value === fakePmrem && b.uniforms.u_envMap.value === fakePmrem,
     'ONE setEnvironment write reaches every patch material — the whole point of the bus');
  ok(a.uniforms.u_envOn.value === 1 && b.uniforms.u_envOn.value === 1,
     '...and switches the indirect specular on everywhere');

  TM2.setEnvironment(null);
  ok(a.uniforms.u_envMap.value === null && a.uniforms.u_envOn.value === 0,
     'clearing it switches back off everywhere too');

  //A patch built AFTER the sky came up must already be correct — pooled patches are acquired
  //long after boot, and re-walking a patch registry is exactly what the bus exists to avoid.
  TM2.setEnvironment(fakePmrem);
  var late = new TM2({});
  ok(late.uniforms.u_envMap.value === fakePmrem,
     'a material constructed AFTER setEnvironment is born with the environment already bound');
  TM2.setEnvironment(null);
  delete global.THREE;
})();

//--- 14. the sky must contribute DIFFUSE, on both paths, exactly once each ----------------
//Both shaders used to discard the sky's diffuse half on the premise that "our sky already
//arrives as a real ambient light". a-starry-sky adds NO AmbientLight — three HemisphereLights
//at 0.225 and nothing else — so ambientLightColor is vec3(0) and the dome's diffuse was not
//double-counted, it was DISCARDED. Measured with sun and hemi pinned to zero: terrain
//rendered a blue-grey (13.7,16.4,18.5) reflection where a stock MeshStandardMaterial with the
//same albedo rendered (41.4,70.5,32.7) of its own green; with the environment off, terrain
//went to exactly (0,0,0). Shiny and dark at once.
//
//Guarded structurally because the failure is a LOOK, invisible to any headless assertion.
(function(){
  var fs = require('fs');
  var frag = fs.readFileSync(path.join(__dirname, '..', '..', 'src', 'glsl', 'terrain',
                                       'terrain.frag'), 'utf8');
  var om = fs.readFileSync(path.join(SRC, 'ObjectMaterial.js'), 'utf8');

  //The irradiance fetch: the dome at roughness 1.0 (PMREM's irradiance mip), along N — not
  //along a reflection vector, which would be the specular term a second time.
  var irr = /textureCubeUV\s*\(\s*u_envMap\s*,\s*N\s*,\s*1\.0\s*\)/.exec(frag);
  ok(!!irr, 'terrain.frag samples the environment for IRRADIANCE — textureCubeUV(u_envMap, N, 1.0)');

  var line = irr ? frag.slice(frag.lastIndexOf('\n', irr.index) + 1,
                              frag.indexOf('\n', irr.index)) : '';
  ok(/\bao\b/.test(line) && /skyOcc/.test(line),
     '...occluded by ao * skyOcc, like every other sky term (skyOcc = the multi-bounce fit, ' +
     'which is the DIFFUSE argument; raw skyVis belongs to the specular)');
  ok(/albedo/.test(line), '...and multiplied by albedo');

  //THE PI TRAP. three's getIBLIrradiance returns PI * textureCubeUV(...), and RE_IndirectDiffuse
  //then applies BRDF_Lambert = albedo * RECIPROCAL_PI, so the two cancel and the correct form
  //is sample * albedo. Re-adding RECIPROCAL_PI here — which looks like consistency with the
  //ambient line directly above — under-lights by 3.14x.
  ok(!/RECIPROCAL_PI/.test(line),
     '...and does NOT re-apply RECIPROCAL_PI — the PI cancels against getIBLIrradiance\'s ' +
     '(see the derivation above the line); adding it back under-lights by 3.14x');

  ok(!!irr && /u_envOn\s*>\s*0\.5/.test(frag.slice(Math.max(0, irr.index - 400), irr.index)),
     '...gated on u_envOn, so a world with no captured sky pays nothing');

  //The object half of the same rule.
  var live = om.split('\n').filter(function(l){
    return /iblIrradiance\s*=\s*vec3\(\s*0\.0\s*\)/.test(l) && !/^\s*\/\//.test(l.trim());
  });
  ok(live.length === 0,
     'ObjectMaterial no longer ZEROES iblIrradiance as live code — objects and terrain have to ' +
     'agree about what the sky is worth, and they now agree it is not zero' +
     (live.length ? ' — found: ' + live[0].trim() : ''));
  ok(/iblIrradiance/.test(om),
     '...but the reasoning is kept in a comment, so a scene that DOES supply a real ' +
     'AmbientLight knows what to restore');
})();

console.log('sky-environment: ' + passed + ' passed, ' + failed + ' failed');
process.exit(failed ? 1 : 0);
