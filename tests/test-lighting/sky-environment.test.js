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

//--- ambient: a-land must NOT touch a-starry-sky's lights ---------------------------------
//
//This replaces a test that pinned the OPPOSITE behaviour. Standing the sibling's hemispheres
//down was built here twice; both times it was wrong, and the second time it was wrong in a way
//no test in THIS repo could see, because the damage lands in a-water:
//a-water/src/js/ocean-system/components/ocean-grid.js:563-575 reads
//skyDirector.lightingManager's three hemisphere lights DIRECTLY and multiplies colour by
//intensity to build the ocean's sky ambient. a-water tone-maps with its own frozen ACES
//(ocean-grid.js:892 is a raw ShaderMaterial), so renderer.toneMappingExposure cannot
//compensate — the sea just goes black. Same story for the sun: ocean-grid.js:2123 and :3407
//read the shared directional light's intensity behind that same frozen curve.
//
//a-land does not need it anyway: terrain's `analyticSky` and ObjectMaterial's `irradiance =
//vec3(0.0)` already drop the analytic sky whenever an environment exists, gated on exactly the
//condition the stand-down would have used. The 1.1155x double-count that motivated it was
//measured on the calibration rig's cards, which are plain MeshStandardMaterials
//(green-field-test/exposure-cal.js:256), not on any a-land surface.
//
//So this is a source-text test. It cannot be written any other way: the property is "this repo
//contains no code that writes a sibling's light", and the failure it guards is in another repo.
(function(){
  var fs = require('fs');
  var src = fs.readFileSync(path.join(SRC, 'SkyEnvironment.js'), 'utf8');

  ok(src.indexOf('setAmbientMode(') === -1,
     'SkyEnvironment must not call setAmbientMode — it blacks out a-water (ocean-grid.js:563)');
  ok(src.indexOf('getAmbientLights') === -1,
     'SkyEnvironment must not reach for a-starry-sky\'s hemisphere lights at all');
  ok(typeof SE._syncAmbientMode === 'undefined',
     'the ambient handover seam is gone, not merely unused');

  //Strip comments before looking for writes, or the explanation above trips its own test.
  var code = src.replace(/\/\/[^\n]*/g, '');
  //(?!=) so a comparison — `sun.intensity === 'number'` — is not read as an assignment.
  ok(!/sourceLight\s*\.\s*intensity\s*=(?!=)/.test(code),
     'SkyEnvironment must not write a-starry-sky\'s sun intensity (a-water reads it, ocean-grid.js:2123)');
  ok(!/\.\s*intensity\s*=(?!=)/.test(code),
     'SkyEnvironment writes no light intensity anywhere — a-land carries lux in its own uniforms');
})();

//--- 15. getting underneath the dome's display grade --------------------------------------
//
//a-starry-sky v1.2.0's atmosphere shader ends with an sRGB encode over an ACES curve and has
//no three.js chunks, so what it writes IS a display pixel. Capturing that as radiance is the
//error this bypass exists to remove. The bypass is a string transform over the material's
//fragment shader, so all of it is testable with no GPU and no sky — which matters, because
//the failure mode when it silently stops matching is not a crash, it is an environment map
//that is quietly 2.2x hot with a flattened horizon.
(function(){
  var lines = SE._gradeLines();
  var GRADE = lines[0], DITHER = lines[1];

  ok(GRADE.indexOf('MyAESFilmicToneMapping') !== -1 && GRADE.indexOf('LinearTosRGB') !== -1,
     'the grade line names both halves of the transform it is removing');

  //A stand-in for a-starry-sky's material: the two lines we care about, plus enough of a
  //clone() to prove the uniform aliasing below.
  var liveUniforms = {uTime: {value: 0}};
  var _uuid = 0;
  function fakeSkyMat(frag){
    return {
      fragmentShader: frag,
      uniforms: liveUniforms,
      uuid: 'fake-' + (++_uuid),      //every real THREE material has one; the clone cache keys on it
      disposed: false,
      dispose: function(){ this.disposed = true; },
      clone: function(){
        var self = this;
        //DEEP-COPIES the uniforms, exactly as three's Material.clone() -> cloneUniforms does.
        //If the code under test does not undo this, the clone renders one frozen instant of
        //sky forever and nothing errors.
        var copied = {};
        for(var k in self.uniforms) copied[k] = {value: self.uniforms[k].value};
        return {fragmentShader: self.fragmentShader, uniforms: copied,
                dispose: function(){}, clone: self.clone};
      }
    };
  }

  var body = 'void main(){\n  vec3 combinedPass = skyColor();\n  ' + GRADE + '\n  ' +
             DITHER + '\n  gl_FragColor = vec4(combinedPass, 1.0);\n}';
  var mat = fakeSkyMat(body);
  var raw = SE._rawSkyMaterial(mat);

  ok(!!raw, 'a recognised dome shader yields an un-graded clone');
  ok(raw.fragmentShader.indexOf(GRADE) === -1, 'the ACES + sRGB grade is gone from the clone');
  ok(raw.fragmentShader.indexOf(DITHER) === -1, 'the blue-noise dither is gone too');
  ok(raw.fragmentShader.indexOf('skyColor()') !== -1,
     '...and nothing else was touched — the sky is still computed');
  ok(mat.fragmentShader === body, 'the ORIGINAL material is left exactly as it was');

  //THE ONE THAT FAILS SILENTLY. three's Material.clone() deep-copies uniforms, so a clone that
  //keeps its own copy renders a sky frozen at the instant it was built — no error, no warning,
  //just an environment map that stops tracking the sun. Identity, not equality, is the test.
  ok(raw.uniforms === liveUniforms,
     'the clone shares the live uniform object BY REFERENCE (clone() deep-copies it)');
  liveUniforms.uTime.value = 42;
  ok(raw.uniforms.uTime.value === 42, '...so a later write to the sky\'s uniforms is seen');

  //Cached per source material, so a capture every frame does not rebuild a program every frame.
  ok(SE._rawSkyMaterial(mat) === raw, 'the clone is cached against the material it came from');

  //...but a dome whose material was swapped out from under us must not keep the stale clone.
  var mat2 = fakeSkyMat(body);
  var raw2 = SE._rawSkyMaterial(mat2);
  ok(raw2 !== raw, 'a new source material builds a new clone');

  //ALTERNATION MUST BE FREE, and this is the assertion that matters. The cache was originally a
  //single slot plus "the material it came from", which misses on EVERY call if the dome swaps
  //between two materials — rebuilding the clone, and so recompiling a shader, once per capture.
  //A shader renders wrong on the frame it is not ready, and the capture runs at ~4 Hz, which is
  //what a flicker "about five times a second" looks like. Keyed by uuid, both are cache hits.
  for(var alt = 0; alt < 20; alt++){
    ok(SE._rawSkyMaterial(mat) === raw && SE._rawSkyMaterial(mat2) === raw2,
       'alternating between two dome materials stays cached (round ' + alt + ')');
  }

  //An unrecognised shader must degrade to "capture it as graded", not throw and not pretend.
  ok(SE._rawSkyMaterial(fakeSkyMat('void main(){ gl_FragColor = vec4(1.0); }')) === null,
     'a shader we do not recognise reports failure instead of guessing');
  ok(SE._rawSkyMaterial(null) === null, 'no material at all is handled');
  ok(SE._rawSkyMaterial({}) === null, 'a material with no fragmentShader is handled');

  //Nothing has captured, so the report must not claim otherwise.
  ok(SE.isUngraded() === false, 'isUngraded() is false until a capture actually runs');
})();

//--- 16. the cube irradiance integral, and the flip that three theories were built on -------
//
//This is the regression test for the bug documented at length in _cubeIrradiance's comment (and
//originally in green-field-test/exposure-cal.js): indexing cube-face rows backwards inflated the
//integral by 2.41x by folding every side face's BELOW-horizon half — the brightest band in the
//cube — into the upper hemisphere with a positive cosine weight.
//
//The point of the three checks below is that the first two CANNOT SEE IT. A flip permutes which
//texels are summed without changing how many, so the solid-angle sum is untouched; and a uniform
//cube is flip-invariant by construction. Only a cube whose value VARIES with dir.y catches it.
//Anyone tightening this test should keep all three: the two that pass under the bug are what
//make the third one's failure interpretable.
(function(){
  var N = 16;

  function build(fn){
    var faces = [], ax = SE._faceAxes();
    for(var f = 0; f < 6; f++){
      var buf = new Float32Array(N * N * 4);
      for(var y = 0; y < N; y++){
        for(var x = 0; x < N; x++){
          var u = (2 * (x + 0.5) / N) - 1, v = (2 * (y + 0.5) / N) - 1;
          var d = ax[f](u, v);
          var L = Math.sqrt(d[0]*d[0] + d[1]*d[1] + d[2]*d[2]);
          var val = fn([d[0]/L, d[1]/L, d[2]/L]);
          var o = (y * N + x) * 4;
          buf[o] = buf[o+1] = buf[o+2] = val; buf[o+3] = 1;
        }
      }
      faces.push(buf);
    }
    return faces;
  }

  //(a) solid angle. Blind to a flip, but it catches a wrong dOmega, which is the other way to
  //get this wrong. Sum the weights by integrating a cube of 1.0 with the cosine removed —
  //done here by integrating 1.0 WITH the cosine, which is the closed form below.
  //(b) a uniform sky of radiance L integrates cosine-weighted over the hemisphere to PI*L.
  var uni = SE._cubeIrradiance(build(function(){ return 1.0; }), N);
  ok(Math.abs(uni[0] - Math.PI) < 0.01,
     'a uniform cube of radiance 1 integrates to PI (got ' + uni[0].toFixed(5) + ')');
  ok(Math.abs(uni[0] - uni[1]) < 1e-9 && Math.abs(uni[1] - uni[2]) < 1e-9,
     '...identically on all three channels');

  //(c) THE ONE THAT CATCHES THE FLIP. A cube whose texel value IS dir.y integrates
  //  \int_hemisphere cos^2 dOmega = 2*PI/3 = 2.0944.
  //Under a row flip this reads far too high, because the bright below-horizon half is folded in.
  var cosSq = SE._cubeIrradiance(build(function(d){ return d[1]; }), N);
  ok(Math.abs(cosSq[0] - 2 * Math.PI / 3) < 0.01,
     'a cube carrying dir.y integrates to 2PI/3 — the check a row flip fails (got ' +
     cosSq[0].toFixed(5) + ', want ' + (2 * Math.PI / 3).toFixed(5) + ')');

  //(d) the lower hemisphere must contribute NOTHING. Directly the property the flip broke.
  var below = SE._cubeIrradiance(build(function(d){ return d[1] < 0 ? 1000.0 : 0.0; }), N);
  ok(below[0] < 1e-6,
     'a cube that is bright ONLY below the horizon integrates to zero (got ' +
     below[0].toExponential(2) + ')');
})();

//--- 17. the rescale ratio and its guards ---------------------------------------------------
(function(){
  //Clean case, no history: exactly target/captured, per channel.
  var r = SE._rescaleRatio([2, 4, 8], [200, 800, 2400], null);
  ok(Math.abs(r[0] - 100) < 1e-9 && Math.abs(r[1] - 200) < 1e-9 && Math.abs(r[2] - 300) < 1e-9,
     'the ratio is per-channel target/captured');

  //PER CHANNEL IS THE POINT. A luma-scaled version would give all three the same number, and
  //that shifts hue ~28% on R/G for a clear noon sky — the reason skyLuxRGB exists at all.
  ok(!(r[0] === r[1] && r[1] === r[2]), 'the three channels are allowed to differ');

  //Guards. Each must HOLD the previous value rather than poison the world with a NaN.
  var prev = [10, 10, 10];
  ok(SE._rescaleRatio([0, 4, 8], [1, 1, 1], prev) === prev, 'a zero-integral channel holds');
  ok(SE._rescaleRatio([NaN, 4, 8], [1, 1, 1], prev) === prev, 'a NaN capture holds');
  ok(SE._rescaleRatio([2, 4, 8], [NaN, 1, 1], prev) === prev, 'a NaN target holds');
  ok(SE._rescaleRatio(null, [1, 1, 1], prev) === prev, 'a missing capture holds');
  ok(SE._rescaleRatio([2, 4, 8], null, prev) === prev, 'a missing target holds');
  ok(SE._rescaleRatio([0, 0, 0], [1, 1, 1], null) === null,
     '...and with no history it stays null rather than inventing one');

  //ONE RUNAWAY CHANNEL MUST NOT DRAG THE OTHER TWO WITH IT. Ratios of [1, 1, 1e8] must come
  //back as the healthy pair untouched and the outlier pulled in — NOT all three hauled up to
  //meet it. That is the difference between clamping around the median and clamping around the
  //luminance, and the luminance version passes a naive "is it clamped" test while making the
  //whole world a million times brighter.
  var wild = SE._rescaleRatio([1, 1, 1e-8], [1, 1, 1], null);
  ok(Math.abs(wild[0] - 1) < 1e-6 && Math.abs(wild[1] - 1) < 1e-6,
     'the two healthy channels are left where they were (got ' + wild[0] + ', ' + wild[1] + ')');
  ok(Math.abs(wild[2] - 8) < 1e-6,
     'the runaway channel is pulled in to 8x the median (got ' + wild[2] + ')');
  //...and symmetrically for a channel that collapses.
  var low = SE._rescaleRatio([1, 1, 1e8], [1, 1, 1], null);
  ok(Math.abs(low[0] - 1) < 1e-6 && Math.abs(low[2] - 0.125) < 1e-6,
     'a collapsed channel is lifted to an eighth of the median, leaving the others alone');

  //Log-space smoothing: converges toward the target, monotonically, without overshoot.
  var cur = [1, 1, 1], last = 1;
  for(var i = 0; i < 60; i++){
    cur = SE._rescaleRatio([1, 1, 1], [1000, 1000, 1000], cur);
    ok(cur[0] >= last - 1e-9, 'smoothing step ' + i + ' does not go backwards');
    ok(cur[0] <= 1000 + 1e-6, 'smoothing step ' + i + ' does not overshoot');
    last = cur[0];
  }
  ok(Math.abs(cur[0] - 1000) / 1000 < 0.01, 'smoothing converges on the target');

  //Nothing has measured yet, so the module must not claim a correction.
  ok(SE.envScale() === null, 'envScale() is null before any measurement');
  ok(SE.capturedIrradiance() === null, 'capturedIrradiance() is null before any measurement');
})();

//--- 18. the terrain and the objects must be TWINS ------------------------------------------
//
//A tree and the ground under it are shaded by two completely separate pieces of code — terrain
//is a raw ShaderMaterial running its own light loop, objects are a stock MeshStandardMaterial
//with spliced chunks. Every lighting decision therefore has to be made twice, and when the two
//copies drift the symptom is a seam at every silhouette: the grass is lit by one sun and the
//rock standing in it by another. That has happened before (the CSM contact-hardening half was
//left behind once) and it is not visible in any single-surface screenshot.
//
//These are source-text assertions because the property is "two files agree", which no runtime
//test on one of them can see.
(function(){
  var fs = require('fs');
  var frag = fs.readFileSync(path.join(__dirname, '..', '..', 'src', 'glsl', 'terrain', 'terrain.frag'), 'utf8');
  var obj  = fs.readFileSync(path.join(SRC, 'ObjectMaterial.js'), 'utf8');

  //--- the sun, in lux ---
  ok(/uniform\s+vec3\s+u_sunLuxRGB/.test(frag), 'terrain declares u_sunLuxRGB');
  ok(/uniform\s+float\s+u_sunLuxOn/.test(frag), 'terrain declares u_sunLuxOn');
  ok(/u_sunLuxOn\s*>\s*0\.5\s*\)\s*dlColor\s*=\s*u_sunLuxRGB/.test(frag),
     'terrain substitutes the lux for the light colour when it is on');
  ok(frag.indexOf('u_alandSunLuxRGB') === -1 && obj.indexOf('u_sunLuxRGB;') === -1,
     'the two paths use their own uniform names and do not cross-reference');

  ok(/uniform vec3 u_alandSunLuxRGB/.test(obj), 'objects declare u_alandSunLuxRGB');
  ok(/u_alandSunLuxOn > 0\.5\) directLight\.color = u_alandSunLuxRGB/.test(obj),
     'objects substitute the lux for directLight.color');

  //INDEX 0 ONLY, on both. The substitution is "the sun", and a second directional light (a moon
  //on the far side of the sky) must not be handed the sun's illuminance.
  var frCut = frag.slice(frag.indexOf('dlColor = dl.color;'));
  ok(frCut.slice(0, 220).indexOf('UNROLLED_LOOP_INDEX == 0') !== -1,
     'terrain guards the substitution to light 0');
  var obCut = obj.slice(obj.indexOf("'    if (u_alandSunLuxOn > 0.5)"));
  ok(obj.slice(0, obj.indexOf("'    if (u_alandSunLuxOn > 0.5)")).lastIndexOf('UNROLLED_LOOP_INDEX == 0') >
     obj.slice(0, obj.indexOf("'    if (u_alandSunLuxOn > 0.5)")).lastIndexOf('#endif'),
     'objects guard the substitution to light 0');

  //ORDER: the substitution must precede the shadow multiply, or the shadow is thrown away.
  var iSub = obj.indexOf('directLight.color = u_alandSunLuxRGB');
  var iShd = obj.indexOf('directLight.color *= alandVis');
  ok(iSub > 0 && iShd > iSub, 'objects substitute the lux BEFORE multiplying in the shadow');

  //--- the environment's magnitude ---
  ok(/uniform\s+vec3\s+u_envScale/.test(frag), 'terrain declares u_envScale');
  ok(/textureCubeUV\(u_envMap, N, 1\.0\)\.rgb \* u_envScale/.test(frag),
     'terrain scales the environment DIFFUSE sample');
  ok(/textureCubeUV\(u_envMap, reflect\(-V, N\), roughness\)\.rgb \* u_envScale/.test(frag),
     'terrain scales the environment SPECULAR sample');

  ok(/uniform vec3 u_alandEnvScale/.test(obj), 'objects declare u_alandEnvScale');
  ok(/iblIrradiance \*= u_alandEnvScale/.test(obj), 'objects scale the environment diffuse');
  ok(/radiance \*= u_alandEnvScale/.test(obj), 'objects scale the environment specular');
  //It has to land AFTER the chunk that fills those two, or it scales zeroes.
  ok(obj.indexOf('#include <lights_fragment_maps>') < obj.indexOf('iblIrradiance *= u_alandEnvScale'),
     'the object scale is spliced after <lights_fragment_maps>, which is what fills it');

  //--- and both setters exist, since SkyEnvironment calls both with the same value ---
  ok(typeof TM.setEnvScale === 'function' && typeof TM.setSunLux === 'function',
     'TerrainMaterial exposes setEnvScale and setSunLux');
  ok(/setEnvScale: function/.test(obj) && /setSunLux: function/.test(obj),
     'ObjectMaterial exposes setEnvScale and setSunLux');
})();

//--- 19. SkyPhotometry is actually LOADED by every page that needs it ------------------------
//
//a-land runs as classic scripts, so a module that nothing script-tags is simply absent — and
//absent here means SkyEnvironment's rescale silently declines to run and the world renders at
//whatever magnitude the sky library's grading happened to give it. No error, no warning that
//anyone would connect to the cause. This has bitten before ("a HAND-WRITTEN page must add its
//own script tags — it fails SILENTLY").
(function(){
  var fs = require('fs');
  var root = path.join(__dirname, '..', '..');
  [['examples/hello-world/index.html', 'the example page'],
   ['editor/index.html', 'the editor'],
   ['editor/src/compile.js', "the compiled build's runtime list"]].forEach(function(pair){
    var txt = fs.readFileSync(path.join(root, pair[0]), 'utf8');
    ok(txt.indexOf('SkyPhotometry.js') !== -1, pair[1] + ' loads SkyPhotometry.js');
    //...and BEFORE SkyEnvironment, which reads it.
    ok(txt.indexOf('SkyPhotometry.js') < txt.indexOf('SkyEnvironment.js'),
       pair[1] + ' loads it before SkyEnvironment');
  });
})();

//--- 20. the sky's sun accessor THROWS before it is ready ------------------------------------
//
//Found in the browser, not here, which is the point of writing it down. a-starry-sky v1.2.0
//installs placeholder methods at load time (StarrySky.js):
//
//    Methods: { getSunPosition: () => new Vector3, ... }
//
//`Vector3` bare, not `THREE.Vector3`. That is a defect in the shipped build and not ours to
//fix — but it means the stub does not return a useless value, it raises
//`ReferenceError: Vector3 is not defined` out of the middle of whatever tick called it.
//SunRenderer replaces it only once the assets and the WASM worker are up, many frames later.
//
//The trap: `typeof M.getSunPosition === 'function'` is TRUE for the stub, so the obvious guard
//does not guard anything. The throw is the only honest readiness signal.
(function(){
  var saved = global.window;

  //(a) the real defect, reproduced exactly.
  global.window = {StarrySky: {Methods: {getSunPosition: function(){ throw new ReferenceError('Vector3 is not defined'); }}}};
  var threw = false, alt;
  try { alt = SE.skyAltitude(); } catch(e){ threw = true; }
  ok(!threw, 'a throwing getSunPosition stub does not escape into the caller');
  ok(alt === null, '...and reports null rather than a plausible-looking altitude');

  //(b) NULL, NEVER ZERO. Zero is a real altitude — the sun exactly on the horizon — so
  //substituting it would meter the entire world for sunset while the sky is still loading.
  ok(SE.skyAltitude() !== 0, 'the not-ready answer is not 0, which is a legitimate altitude');

  //(c) the other shape of the same stub, on a build where `new Vector3` happens to succeed:
  //a zero-length vector, which asin()s to a confident 0.
  global.window = {StarrySky: {Methods: {getSunPosition: function(){ return {x: 0, y: 0, z: 0}; }}}};
  ok(SE.skyAltitude() === null, 'a zero-length position is read as not-ready, not as sunset');

  //(d) missing pieces, none of which may throw.
  global.window = {};
  ok(SE.skyAltitude() === null, 'no StarrySky at all');
  global.window = {StarrySky: {}};
  ok(SE.skyAltitude() === null, 'StarrySky with no Methods');
  global.window = {StarrySky: {Methods: {}}};
  ok(SE.skyAltitude() === null, 'Methods with no getSunPosition');
  global.window = {StarrySky: {Methods: {getSunPosition: function(){ return {x: 0, y: NaN, z: 0}; }}}};
  ok(SE.skyAltitude() === null, 'a NaN component is not-ready');

  //(e) and the real accessor, once it lands: a unit vector, read as an altitude.
  //(e) and the real accessor, once it lands. RAW here — the smoothed reading legitimately lags,
  //and asserting a lagged value against an exact one is how a correct smoother looks like a bug.
  global.window = {StarrySky: {Methods: {getSunPosition: function(){ return {x: 0, y: 1, z: 0}; }}}};
  ok(Math.abs(SE.skyAltitude(true) - Math.PI / 2) < 1e-9, 'a real overhead sun reads as +90 degrees');
  global.window = {StarrySky: {Methods: {getSunPosition: function(){ return {x: 1, y: 0, z: 0}; }}}};
  ok(Math.abs(SE.skyAltitude(true)) < 1e-9, '...and a real sun ON the horizon reads as 0, not null');

  //(g) THE SMOOTHING ITSELF. a-starry-sky republishes its sky state on its own schedule, so the
  //per-frame altitude is a staircase. Invisible at noon (a 0.25 degree step moves the beam by
  //0.009 stops) and violent at sunset (the same step is 1.65 stops, because air mass explodes
  //and transmittance is exponential in it) — which is why the whole scene juddered at dusk and
  //nowhere else. Smoothed at this single reader so every consumer agrees what time it is.
  SE._resetAltitudeSmoothing();
  var alt0 = SE.skyAltitude();
  ok(Math.abs(alt0) < 1e-9, 'the FIRST reading snaps, so a page does not ramp up from the horizon');

  //A step change must be approached, not jumped to.
  global.window = {StarrySky: {Methods: {getSunPosition: function(){ return {x: 0, y: 1, z: 0}; }}}};
  var stepped = SE.skyAltitude();
  ok(stepped < Math.PI / 2 - 1e-6, 'a jump in the raw altitude is damped, not passed through');
  ok(stepped >= 0, '...and moves toward it rather than away');
  ok(Math.abs(SE.skyAltitude(true) - Math.PI / 2) < 1e-9,
     '...while the raw reading still reports the truth');

  //It must CONVERGE — a smoother that never arrives is a sun stuck in the wrong place. Driven
  //with an injected clock, because the smoothing is TIME-based on purpose (so it behaves the
  //same at 30 fps and at 144) and a tight loop advances no time at all.
  SE._resetAltitudeSmoothing();
  global.window = {StarrySky: {Methods: {getSunPosition: function(){ return {x: 1, y: 0, z: 0}; }}}};
  SE.skyAltitude(false, 0);                        //snap at the horizon
  global.window = {StarrySky: {Methods: {getSunPosition: function(){ return {x: 0, y: 1, z: 0}; }}}};
  var last = 0, t = 0;
  for(var it = 1; it <= 200; it++){
    t = it * 16;                                   //~60 fps
    var v = SE.skyAltitude(false, t);
    ok(v >= last - 1e-12, 'smoothing step ' + it + ' does not go backwards');
    ok(v <= Math.PI / 2 + 1e-12, 'smoothing step ' + it + ' does not overshoot');
    last = v;
  }
  ok(Math.abs(last - Math.PI / 2) < 0.01, 'the smoothed altitude converges on the real one');

  //FRAME-RATE INDEPENDENCE, which is the whole reason it is time-based: the same elapsed time
  //must give the same result whether it arrived in a few big steps or many small ones.
  SE._resetAltitudeSmoothing();
  global.window = {StarrySky: {Methods: {getSunPosition: function(){ return {x: 1, y: 0, z: 0}; }}}};
  SE.skyAltitude(false, 0);
  global.window = {StarrySky: {Methods: {getSunPosition: function(){ return {x: 0, y: 1, z: 0}; }}}};
  var coarse = 0;
  for(var c = 1; c <= 10; c++) coarse = SE.skyAltitude(false, c * 50);      //10 steps of 50 ms
  SE._resetAltitudeSmoothing();
  global.window = {StarrySky: {Methods: {getSunPosition: function(){ return {x: 1, y: 0, z: 0}; }}}};
  SE.skyAltitude(false, 0);
  global.window = {StarrySky: {Methods: {getSunPosition: function(){ return {x: 0, y: 1, z: 0}; }}}};
  var fine = 0;
  for(var f2 = 1; f2 <= 100; f2++) fine = SE.skyAltitude(false, f2 * 5);    //100 steps of 5 ms
  ok(Math.abs(coarse - fine) < 0.02,
     '500 ms of smoothing lands in the same place at 20 fps as at 200 fps (' +
     coarse.toFixed(4) + ' vs ' + fine.toFixed(4) + ')');

  //And a not-ready answer must still be null, not a smoothed stale value — otherwise the sky
  //going away would leave us confidently reporting where it used to be.
  global.window = {};
  ok(SE.skyAltitude() === null, 'smoothing never invents a reading when the sky cannot answer');

  //(f) land-terrain must not keep its own copy of this hazard.
  var fs = require('fs');
  var lt = fs.readFileSync(path.join(__dirname, '..', '..', 'src', 'js', 'runtime',
                                     'components', 'land-terrain.js'), 'utf8');
  var code = lt.replace(/\/\/[^\n]*/g, '');
  ok(code.indexOf('getSunPosition') === -1,
     'land-terrain calls SkyEnvironment.skyAltitude(), never getSunPosition() itself');

  if(saved === undefined) delete global.window; else global.window = saved;
})();

//--- 21. the unadopted-material hazard ------------------------------------------------------
//
//THE SHAPE OF THE BUG THIS GUARDS. a-land drives renderer.toneMappingExposure globally, but
//substitutes the sun's lux per-material. Anything that takes the first without the second is
//lit at ~4 units and exposed for ~100,000 lux — fifteen stops under, which renders BLACK, not
//dim. Found in a browser on peaceful-island's character, who is deliberately never adopted
//(a SkinnedMesh cannot be replaced wholesale without losing skinning and the depth pass).
//
//ObjectMaterial.applyPhotometry() is the narrow public seam for that case. These assertions are
//about the seam's CONTRACT, because a consumer in another repo depends on it.
(function(){
  //ObjectMaterial needs a THREE at load (its shared uniform bus allocates vectors), so stand up
  //the smallest one that satisfies it. Deliberately minimal: anything this fake does NOT provide
  //is something the module must not have started depending on at load time.
  var savedTHREE = global.THREE;
  function V(n){
    return function(){
      var self = this;
      this.set = function(){ for(var i = 0; i < n; i++) self['xyzw'[i]] = arguments[i]; return self; };
      this.set.apply(null, [0, 0, 0, 0].slice(0, n));
    };
  }
  global.THREE = {
    Vector2: V(2), Vector3: V(3), Vector4: V(4),
    Matrix4: function(){ this.set = function(){ return this; }; },
    Color: function(){ this.setRGB = function(){ return this; }; },
    ShaderChunk: {}, UniformsLib: {},
    UniformsUtils: {merge: function(a){ var o = {}; a.forEach(function(u){ for(var k in u) o[k] = u[k]; }); return o; }}
  };
  delete require.cache[require.resolve(path.join(SRC, 'ObjectMaterial.js'))];
  require(path.join(SRC, 'ObjectMaterial.js'));

  var OM = ALand.runtime.ObjectMaterial;
  if(!OM || typeof OM.applyPhotometry !== 'function'){
    ok(false, 'ObjectMaterial.applyPhotometry exists');
    if(savedTHREE === undefined) delete global.THREE; else global.THREE = savedTHREE;
    return;
  }
  //⚠ MODEL WHAT THREE ACTUALLY DOES, or this test validates the bug instead of the fix.
  //The first version of this fixture put the expanded chunk straight into fragmentShader — and
  //so it passed against an implementation that searched the shader for the anchor, which in a
  //real browser finds NOTHING. At onBeforeCompile time the shader holds the literal
  //'#include <lights_fragment_begin>'; three expands includes afterwards. The anchor lives in
  //THREE.ShaderChunk. Both halves of that are set up here deliberately.
  var ANCHOR = 'getDirectionalLightInfo( directionalLight, directLight );';
  var INC = '#include <lights_fragment_begin>';
  var MAPS = '#include <lights_fragment_maps>';
  global.THREE.ShaderChunk = global.THREE.ShaderChunk || {};
  global.THREE.ShaderChunk.lights_fragment_begin =
    'IrradianceContext ctx;\n#pragma unroll_loop_start\nfor(int i=0;i<N;i++){\n  ' +
    ANCHOR + '\n}\n#pragma unroll_loop_end';
  function stockShader(){
    return {uniforms: {}, fragmentShader: 'void main(){\n  ' + INC + '\n  ' + MAPS + '\n}'};
  }

  var sh = stockShader();
  ok(OM.applyPhotometry(sh) === true, 'a stock shader is patched');
  ok(/uniform vec3 u_alandSunLuxRGB/.test(sh.fragmentShader), 'the sun uniforms are declared');
  ok(/uniform vec3 u_alandEnvScale/.test(sh.fragmentShader), 'the sky uniform is declared');
  ok(/directLight\.color = u_alandSunLuxRGB/.test(sh.fragmentShader), 'the sun is substituted');
  ok(/iblIrradiance \*= u_alandEnvScale/.test(sh.fragmentShader), 'the sky diffuse is scaled');
  ok(sh.fragmentShader.indexOf('UNROLLED_LOOP_INDEX == 0') !== -1,
     'the substitution is guarded to light 0 — a moon must not get the sun\'s lux');

  //BY REFERENCE. A copied uniform freezes the object at whatever the sun was doing when its
  //program compiled, and nothing errors — it just stops tracking, which is the worst way for
  //this to fail.
  ok(sh.uniforms.u_alandSunLuxRGB === OM._bus().u_alandSunLuxRGB,
     'the patched shader shares the live uniform bus by reference');
  ok(sh.uniforms.u_alandEnvScale === OM._bus().u_alandEnvScale, '...for the sky scale too');

  //IDEMPOTENT. Re-declaring a uniform is a compile error, so a second call must decline.
  ok(OM.applyPhotometry(sh) === false, 'a second call declines rather than double-declaring');
  ok((sh.fragmentShader.match(/uniform vec3 u_alandSunLuxRGB/g) || []).length === 1,
     '...and the declaration appears exactly once');

  //DECLINES CLEANLY on anything it does not recognise, rather than emitting broken GLSL.
  ok(OM.applyPhotometry({uniforms: {}, fragmentShader: 'void main(){}'}) === false,
     'a shader with neither anchor is declined');
  ok(OM.applyPhotometry(null) === false, 'null is handled');
  ok(OM.applyPhotometry({}) === false, 'a shader with no fragmentShader is handled');

  //THE INCLUDE MUST BE CONSUMED, not left behind — a shader carrying both the expanded chunk
  //and its own #include would compile the light loop twice and double every directional light.
  var sh2 = stockShader();
  OM.applyPhotometry(sh2);
  ok(sh2.fragmentShader.indexOf(INC) === -1, 'the lights_fragment_begin include is consumed');
  ok(sh2.fragmentShader.indexOf('#pragma unroll_loop_start') !== -1,
     '...and replaced by the real chunk, not dropped');

  //A shader with the light loop but no env maps is still patched — the sun half is the
  //fifteen-stop error and is what this exists for.
  var sunOnly = {uniforms: {}, fragmentShader: 'void main(){ ' + INC + ' }'};
  ok(OM.applyPhotometry(sunOnly) === true, 'a shader with only the light loop is patched');
  ok(sunOnly.fragmentShader.indexOf('iblIrradiance') === -1, '...and gains no env splice it cannot use');

  //DECLINE WHEN THE SUN HALF CANNOT BE DONE, even though the sky half could. A partial patch
  //would leave the object black while telling the caller it had been handled — which is exactly
  //what happened in the browser the first time.
  var mapsOnly = {uniforms: {}, fragmentShader: 'void main(){ ' + MAPS + ' }'};
  ok(OM.applyPhotometry(mapsOnly) === false,
     'a shader with only the env maps is DECLINED, not half-patched');
  ok(mapsOnly.fragmentShader.indexOf('u_alandEnvScale') === -1, '...and is left untouched');

  //The names must match what adopt() and terrain.frag use, or the one setSunLux write reaches
  //some materials and not others — a scene lit two different ways with no error anywhere.
  var fs = require('fs');
  var obj = fs.readFileSync(path.join(SRC, 'ObjectMaterial.js'), 'utf8');
  ['u_alandSunLuxRGB', 'u_alandSunLuxOn', 'u_alandEnvScale'].forEach(function(n){
    ok((obj.match(new RegExp(n, 'g')) || []).length >= 3,
       n + ' is shared between the bus, adopt() and applyPhotometry()');
  });

  if(savedTHREE === undefined) delete global.THREE; else global.THREE = savedTHREE;
})();

//--- 22. the moon, read off the sky's own clock ---------------------------------------------
//
//WHY THIS IS NOT AN OPTIONAL EXTRA. a-starry-sky shares ONE shadow-casting directional light
//between the sun and the moon and switches which body it represents after dark. a-land
//substitutes its own lux into directionalLights[0] — so if the moon term is missing, evaluate()
//reports directIsSun forever, directLuxRGB is (0,0,0) at night, and a-land writes that zero over
//what is actually the moon. Not "no moonlight": moonlight actively DELETED, and a night with no
//direct light at all. That shipped, and it looked like a totally black night.
(function(){
  var saved = global.window;

  //Same throwing placeholder as the sun — StarrySky.js's getMoonPosition has the identical
  //bare-Vector3 defect, and the identical "typeof is a function" trap.
  global.window = {StarrySky: {Methods: {
    getMoonPosition: function(){ throw new ReferenceError('Vector3 is not defined'); },
    getSunPosition: function(){ throw new ReferenceError('Vector3 is not defined'); }
  }}};
  var threw = false, m;
  try { m = SE.skyMoon(); } catch(e){ threw = true; }
  ok(!threw, 'a throwing getMoonPosition stub does not escape');
  ok(m === null, '...and reports null');

  global.window = {StarrySky: {Methods: {}}};
  ok(SE.skyMoon() === null, 'no accessors at all is handled');
  global.window = {StarrySky: {Methods: {
    getMoonPosition: function(){ return {x: 0, y: 0, z: 0}; },
    getSunPosition: function(){ return {x: 0, y: 1, z: 0}; }
  }}};
  ok(SE.skyMoon() === null, 'a zero-length moon vector is read as not-ready');

  //PHASE FROM THE TWO POSITIONS. Moon opposite the sun = FULL (phase 0); moon alongside the
  //sun = NEW (phase PI). Getting this backwards is a 10x error in delivered light and would
  //read as "the moon is brightest when it should be invisible".
  function at(moon, sun){
    global.window = {StarrySky: {Methods: {
      getMoonPosition: function(){ return moon; },
      getSunPosition: function(){ return sun; }
    }}};
    return SE.skyMoon();
  }
  var full = at({x: 0, y: 0.5, z: -0.866}, {x: 0, y: -0.5, z: 0.866});
  ok(full !== null && Math.abs(full.phase) < 1e-6, 'moon opposite the sun is FULL (phase 0)');
  var newm = at({x: 0, y: 0.5, z: 0.866}, {x: 0, y: 0.5, z: 0.866});
  ok(Math.abs(newm.phase - Math.PI) < 1e-6, 'moon alongside the sun is NEW (phase PI)');
  var quarter = at({x: 0, y: 1, z: 0}, {x: 0, y: 0, z: 1});
  ok(Math.abs(quarter.phase - Math.PI / 2) < 1e-6, 'moon 90 degrees from the sun is QUARTER');
  ok(Math.abs(quarter.altitude - Math.PI / 2) < 1e-6, '...and its altitude comes off the vector');

  //THE CONSEQUENCE, end to end: with a moon up, the dominant light must stop being the sun and
  //must carry real lux. This is the assertion that would have caught the black night.
  var SP = ALand.runtime.SkyPhotometry;
  if(SP){
    var night = SP.evaluate({sunAltitude: -0.5, moonAltitude: 1.0, moonPhase: 0});
    ok(night.directIsSun === false, 'with a full moon up, the moon is the dominant light');
    ok(night.directLuxRGB[1] > 0, '...and it delivers non-zero lux to substitute into light 0');
    var none = SP.evaluate({sunAltitude: -0.5, moonAltitude: -1, moonPhase: Math.PI});
    ok(none.directLuxRGB[1] === 0, 'with no moon, the direct term is legitimately zero');
    ok(night.globalHorizontalLux > none.globalHorizontalLux * 5,
       'a full moon is worth several times a moonless night on the ground');
  }

  //land-terrain must actually PASS it — the whole bug was a call that omitted these fields.
  var fs = require('fs');
  var lt = fs.readFileSync(path.join(__dirname, '..', '..', 'src', 'js', 'runtime',
                                     'components', 'land-terrain.js'), 'utf8');
  ok(/moonAltitude\s*:/.test(lt) && /moonPhase\s*:/.test(lt),
     'land-terrain passes moonAltitude and moonPhase to evaluate()');
  ok(/skyMoon\s*\(/.test(lt), '...and gets them from SkyEnvironment.skyMoon()');

  if(saved === undefined) delete global.window; else global.window = saved;
})();

console.log('sky-environment: ' + passed + ' passed, ' + failed + ' failed');
process.exit(failed ? 1 : 0);
