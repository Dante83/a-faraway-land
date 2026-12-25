//TerrainMaterial wraps a THREE.ShaderMaterial built from the GLSL3 shaders
//in shading/shaders.js. Each CDLODPatch instance gets its own material so it
//can hold per-patch heightmap/splatmap textures and per-LOD morph distances.
//
//Per-director state (material DataArrayTextures, splatmap channel → layer
//mapping, camera position) is uniform-updated by the director rather than
//set at construct time, since materials load asynchronously.

ALand.runtime = ALand.runtime || {};

//The cube-face resolution SkyEnvironment's PMREM lands on, and the ONE place it is decided.
//It has to be a compile-time constant on this side because the CubeUV sampler's texel sizes
//are #defines, not uniforms — see ENV_DEFINES. SkyEnvironment sizes its equirect from this
//(PMREMGenerator takes cubeSize = equirect width / 4) and re-checks the result at runtime,
//so the two cannot drift apart silently.
var ENV_CUBE_SIZE = 64;

//What three's own WebGLProgram.generateCubeUVSize() would compute for that cube size:
//  imageHeight = 4 * cubeSize          (PMREMGenerator._allocateTargets)
//  maxMip      = log2(imageHeight) - 2
//  texelHeight = 1 / imageHeight
//  texelWidth  = 1 / (3 * max(2^maxMip, 7 * 16))
//Reproduced rather than read off the texture so the defines are known before any GPU work
//happens — which is what lets every material compile ONCE, with the environment path already
//in it, instead of every patch recompiling the moment the sun first moves.
var ENV_DEFINES = (function(){
  var imageHeight = 4 * ENV_CUBE_SIZE;
  var maxMip = Math.log2(imageHeight) - 2;
  return {
    ENVMAP_TYPE_CUBE_UV: '',
    CUBEUV_TEXEL_WIDTH: (1 / (3 * Math.max(Math.pow(2, maxMip), 7 * 16))).toPrecision(9),
    CUBEUV_TEXEL_HEIGHT: (1 / imageHeight).toPrecision(9),
    CUBEUV_MAX_MIP: maxMip.toFixed(1)
  };
})();

//Shared by reference across every patch material — see the u_env* block below. The mip
//count lives in CUBEUV_MAX_MIP above and nowhere else; textureCubeUV() reads it from there.
var _envUniforms = {
  u_envMap: {value: null},
  u_envOn:  {value: 0.0},

  //THE CAPTURED DOME'S MAGNITUDE, per channel. The environment map is a good description of
  //where the sky's light comes from and what colour it is at each bearing, and an untrustworthy
  //description of HOW MUCH — that half is downstream of whatever grading the sky library chose
  //for its own appearance. So the distribution is taken from the capture and the magnitude is
  //taken from SkyPhotometry, and this is the ratio between them. See SkyEnvironment.
  //
  //PER CHANNEL, and not negotiable: the Y-weighted scalar cannot be un-weighted downstream, and
  //scaling by luma instead of by channel shifts hue by ~28% on R/G for a clear noon sky.
  u_envScale: {value: null},   //THREE.Vector3(1,1,1) at construction — no THREE at load here

  //THE SUN, IN LUX. a-starry-sky's directional light carries an intensity chosen to look right
  //against a fixed `exposure: 1`; every other light in a-land is already SI (core/lights.js:9-13
  //— candela and nits, handed to three untouched). Rather than rewrite the sibling's light
  //object — which a-water reads directly, behind its own frozen tone curve, so a 10^4 change
  //there turns the ocean white — a-land substitutes its own lux for directionalLights[0].color
  //inside its OWN shaders. Direction still comes from the sky; only magnitude is ours.
  u_sunLuxRGB: {value: null},
  u_sunLuxOn:  {value: 0.0},

  //THE TONE MAP THREE WITHHOLDS OFFSCREEN: (exposure, mode). Mode 0 stands down.
  //
  //three applies tone mapping ONLY when the draw target is the canvas — WebGLRenderer r173
  //gates `toneMapping = _this.toneMapping` on `_currentRenderTarget === null`. On screen that
  //is invisible. It stops being invisible once _applyPhotometry meters the world in lux and
  //drives renderer.toneMappingExposure to ~1.8e-5 to pay for it, because those two only cancel
  //where three runs the curve. A sibling capturing this terrain into a render target therefore
  //gets ~124,000 lux with no exposure at all: a-water's underwater mirror measured 171-298 per
  //texel with a sky present against 0.06 without, and read as white.
  //
  //OURS, not the sibling's, for the same reason ObjectMaterial.applyPhotometry is ours: the
  //captured buffer is MIXED UNITS — our terrain in lux, their water in sky units, the dome
  //already graded — so nothing applied on the sampling side can fix one without breaking the
  //rest. Written per draw by the material hook in the constructor; read by shaders.js.
  u_offscreenTone: {value: null}   //THREE.Vector2(1, 0) at construction — no THREE at load here
};

//THE EVSM CASTER PARAMS, shared by reference across every patch material — same trick as the
//u_env* block above and for the same reason: TerrainSunCSM writes them ONCE per pass, not once
//per patch. They are read only by the caster twin (see below); the lit material carries the
//entries and never looks at them.
//
//⚠ expC MUST MATCH the value the receivers and the object casters were given, or the moments
//in the map are in a different warp from the ones the shader inverts and every shadow reads
//fully lit or fully black. TerrainSunCSM.setTerrainCaster() is the one writer.
var _casterUniforms = {
  u_expC:       {value: 5.0},
  //(k, slopeClamp, constant) — core/csm.DEFAULTS.casterBias, transcribed by CASTER_FRAG_GLSL3.
  u_casterBias: {value: null}   //THREE.Vector3 at first use — no THREE at load time here
};

//UNDERWATER FOG FROM A SIBLING OCEAN (a-water), shared by reference across every patch
//material — same rule as the u_env* block above, and set by one call per frame.
//
//WHY THIS EXISTS AT ALL, given `fog: true` already gives us three's fog uniforms: because
//a-water does to those uniforms exactly what a-starry-sky does (see starryFogActive below)
//— it repurposes them as a data side-channel. Its waterline rides in fogNear's magnitude
//with the SIGN reserved as a branch marker, and fogFar carries a sun fraction, not a
//distance. Running standard linear fog math against that pair is not "slightly off": with
//fogNear ≈ -9850 and fogFar ≈ 0.5 the smoothstep saturates at EVERY fragment, so the
//terrain came out replaced wholesale by the fog colour — a flat silhouette with no
//distance falloff, and every bit of lighting on it (caustics included) erased after the
//fact. Same failure shape as the sun-angles-as-a-colour bug, different sibling.
//
//So the ocean gets a typed channel of its own instead of a smuggle we have to reverse
//engineer. a-water writes these; nothing here computes water.
var _oceanFogUniforms = {
  u_uwFogOn:      {value: 0.0},   //1 while the viewer is submerged; 0 stands the whole block down
  u_uwSurfaceY:   {value: 0.0},   //world Y of the water surface — the REAL one, per water body
  u_uwExtinction: {value: null},  //THREE.Vector3, per-channel (absorption + scattering) per metre
  u_uwMurk:       {value: null},  //THREE.Vector3, the inscatter colour a long path asymptotes to
  u_uwDownwell:   {value: 1.0},   //how strongly depth below the surface dims the ground, 0..1
  u_uwLinearOut:  {value: 0.0},   //1 when the target is a linear RT — skip the sRGB/tonemap grade
  //The sibling's underwater LIGHT VOLUME (optional, setOceanFog's `volume`): replaces u_uwMurk
  //with the light the water scatters along each ray. u_uwVolOn 0 = keep u_uwMurk.
  u_uwVolOn:       {value: 0.0},
  u_uwVolAtlas:    {value: null},
  u_uwVolViewProj: {value: null},  //THREE.Matrix4
  u_uwVolCam:      {value: null},  //THREE.Vector4 (camera xyz, range m)
  u_uwVolGrid:     {value: null},  //THREE.Vector4 (froxels across, down, slices, tiles across)
  u_uwVolShape:    {value: null}   //THREE.Vector4 (slice power, atlas w, atlas h, 0)
};

//A SIBLING OCEAN'S CAUSTICS, received under its surface (a-land-water-contract §4,
//water-caustics-receive). Shared by reference across every patch like the block above, and
//for the same reason a typed channel rather than a MaterialExtensions chunk (see the
//_waterFieldUniforms banner). a-water writes all of it through setCaustics once per frame:
//the pattern texture, its clock, the refracted sun direction and the model's numbers, so the
//LOOK stays a-water's and terrain.frag only evaluates it (alandCausticMod). Off by default,
//and u_causticsOn gates every tap, so a scene without a-water pays one uniform test.
var _causticUniforms = {
  u_causticsOn:       {value: 0.0},
  u_causticsUnder:    {value: 0.0},    //1 while the VIEWER is submerged (underwater receive); 0 = shimmer
  u_causticMap:       {value: null},
  u_causticTime:      {value: 0.0},
  u_causticIntensity: {value: 1.0},
  u_causticSunDir:    {value: null},   //THREE.Vector3, world, the direction the light TRAVELS
  u_causticSunAir:    {value: null},   //THREE.Vector3, world, the direction sunlight travels in AIR
  u_causticShimmer:   {value: null},   //THREE.Vector3 (on, strength, reach m), from ALand.runtime.waterCaustics
  u_causticGlow:      {value: null},   //THREE.Vector3 (falloff r0 m, shadow radius m, pattern depth m), from the same
  //The sunlit water as a light source (ObjectMaterial's WaterLightField): its map, and the frame
  //it was baked in (centre x, centre z, half-width m; half-width 0 = nothing baked yet).
  u_waterLight:       {value: null},
  u_waterLightFrame:  {value: null},
  u_causticShape:     {value: null},   //THREE.Vector4 (amplitude, texture mean, contrast depth, focus)
  u_causticScale:     {value: null},   //THREE.Vector4 (base UV, tile per depth, min tile, dispersion)
  u_causticFlow:      {value: null},   //THREE.Vector3 (current x, current z m/s, advect period s; 0 = still)
  //The current PER POINT, superseding u_causticFlow while bound: a-water's flow window (gb = m/s).
  u_causticFlowMap:   {value: null},
  u_causticFlowFrame: {value: null},   //THREE.Vector4 (centre x, centre z, half-width m, advect period s); half-width 0 = none
  u_causticFlowTune:  {value: null}    //THREE.Vector4 (flowing from m/s, fully by m/s, min tile still m, min tile flowing m)
};

//A SIBLING OCEAN'S WATER-LEVEL FIELD, shared by reference across every patch
//material exactly like the block above. Read terrain.frag's u_waterField* banner
//for what the format is and why a per-texel field rather than a clip plane.
//
//Nothing here is computed on this side: a-water owns the cascades (they are its
//own render targets) and hands them over through setWaterField once per frame.
//The only reason this shader samples them at all is that a-water cannot cut our
//terrain out of its mirror pass any other way — we carry no clipping chunks, so
//renderer.clippingPlanes never reached us.
//
//WHY NOT MaterialExtensions. The `// @inject:` registry would have let a-water
//hand us the GLSL instead, which is the nicer division. It does not work here:
//only ObjectMaterial subscribes to registry changes (material-extensions.js's
//_notify), terrain materials splice once at construction, and a sibling that
//loads after the first patches would silently reach only whichever patches the
//pool happened to recycle afterwards. Fix that subscription and this could move.
//Whether terrain materials compile the editor's ambience bed overlay. Read at CONSTRUCTION,
//so it has to be set before the first patch exists -- which is where the editor sets it. A
//material built without it simply has no u_bedOn uniform, and bridge.js already treats that
//as "keep drawing the draped fallback sheet", so getting the order wrong degrades rather
//than breaks.
var _bedOverlayEnabled = false;

//THE ROAD RELIEF FIELD (RouteMeshBuilder): where kit road pieces lie, so the vertex stage drops
//the material relief there (terrain.vert alandRoadDispKeep). Shared by reference like the water
//field — one setRoadReliefField write reaches every patch.
var _roadReliefUniforms = {
  u_roadFlatTex:       {value: null},
  u_roadFlatCenter:    {value: null},   //THREE.Vector2, world XZ
  u_roadFlatHalfWidth: {value: 1.0},
  u_roadFlatOn:        {value: 0.0},
  //THE ROAD PAINT UV FIELD (RouteMeshBuilder): path coordinates for a painted trail's own
  //material, so its texture follows the trail (terrain.frag alandMatUV). Same sharing.
  u_roadUVTex:         {value: null},
  u_roadUVCenter:      {value: null},   //THREE.Vector2, world XZ
  u_roadUVHalfWidth:   {value: 1.0},
  u_roadUVOn:          {value: 0.0}
};

var _waterFieldUniforms = {
  u_waterFieldCascade0:  {value: null},
  u_waterFieldCascade1:  {value: null},
  u_waterFieldCascade2:  {value: null},
  u_waterFieldCenter:    {value: null},   //3 x THREE.Vector2, world XZ centres
  u_waterFieldHalfWidth: {value: null},   //3 floats, metres
  u_waterClipOn:         {value: 0.0},
  u_waterFieldOn:        {value: 0.0},   //1 while all three cascades are bound; the caustics read the still level from them
  //Bank band (m) over which flowing water flattens the material relief — see the
  //banner above alandWaterDispKeep in terrain.vert. setWaterField copies
  //TerrainMaterial.waterDispFlattenBandM in every frame and writes 0 with no field
  //bound, so the vertex stage never reads an unbound sampler.
  u_waterDispFlattenBandM: {value: 0.0},
  //Wet ground beside the water (terrain.frag alandWetState). Same posture as the band above:
  //setWaterField copies TerrainMaterial.wetness in every frame and writes u_wetOn 0 with no
  //field bound, so the fragment stage never reads an unbound sampler for it.
  u_wetOn:   {value: 0.0},
  u_wetBand: {value: null},   //THREE.Vector4 (bank band m, extra band m by running water, capillary scale, submerge fade m)
  u_wetLook: {value: null},   //THREE.Vector4 (albedo at full porosity, saturation gain, film roughness, film normal flatten)
  u_wetDamp: {value: null},   //THREE.Vector2 (damp reach multiple, damp darkness)
  //THE LIVE SURF (a-water WATER-TYPES 9c, first cut). The field above is the STILL level, so the
  //ocean's wet band sat at the mean waterline: the swash ran past it, and the backwash uncovered
  //a dark glossy "submerged" strip below it (Dante, 2026-09-30). a-water publishes this frame's
  //near-shore surface: r = live level (still + breaker + swash), g = the recent high water, which
  //falls back at a drying rate. Frame: (centre x, centre z, half-width m, 1 = bound).
  //b = the swash's territory (where the surf rules apply at all). Two maps, one function at two
  //texel sizes: near (±512 m) and far (±896 m); the far one takes over as the near one fades.
  u_swashMap:   {value: null},
  u_swashFrame: {value: null},
  u_swashFarMap:   {value: null},
  u_swashFarFrame: {value: null},
  u_swashLook:  {value: null}   //THREE.Vector4 (memory wetness 0..1, memory film 0..1, memory fade m, 0)
};

//The caster twin's fragment stage, GLSL3.
//
//⚠ IT CANNOT REUSE TerrainSunCSM.CASTER_FRAG, which is GLSL1 and writes gl_FragColor. Three
//r173 emits the `pc_fragColor` shim ONLY for non-GLSL3 materials (WebGLProgram: the
//`layout(location = 0) out highp vec4 pc_fragColor` / `#define gl_FragColor` pair is skipped
//when glslVersion === GLSL3), and the terrain vertex shader is GLSL3 — so this half declares
//its own output. The arithmetic below is otherwise the same shader, and sun-csm.test.js pins
//the two token-for-token against core/csm.casterBias.
var CASTER_FRAG_GLSL3 = [
  'uniform float u_expC;',
  'uniform vec3 u_casterBias;',
  'layout(location = 0) out vec4 alandCasterOut;',
  'void main(){',
  '  float z = gl_FragCoord.z;',
  //Identical to the object caster: dFdx/dFdy of gl_FragCoord.z IS depth-change-per-texel,
  //because the shadow map is the raster grid, so u_casterBias.x is a pure texel count.
  //⚠ THE CLAMP IS LOAD-BEARING HERE TOO, and more so: side is DoubleSide (see the material),
  //so a derivative taken across a ridge silhouette spans two surfaces and reports a slope
  //that is not a slope.
  '  float slope = min(max(abs(dFdx(z)), abs(dFdy(z))), u_casterBias.y);',
  '  z = clamp(z + u_casterBias.x * slope + u_casterBias.z, 0.0, 1.0);',
  '  float pos = exp(u_expC * z);',
  '  float neg = -exp(-u_expC * z);',
  '  alandCasterOut = vec4(pos, pos * pos, neg, neg * neg);',
  '}'
].join('\n');

//Eight vec4s for the mover tiles' uniform arrays (core/csm.DEFAULTS.movers.tiles). x is 1 so an
//unused slab, and z so an unused half width, can never be a division by zero.
function _moverVecs(z){
  var a = [];
  for(var i = 0; i < 8; i++) a.push(new THREE.Vector4(1, 0, z, 0));
  return a;
}

//Bind a field to its slot in the shared atlas the shaders read it from (FieldAtlas.js: why). The
//u_* texture entries above stay the record of what was handed over, for WaterLightField and the
//siblings; the terrain and object programs no longer sample them. Every put here is `dirty`: these
//are render targets their owner redraws, and a render target carries no version to compare.
function _field(kind, slot, tex, opts){
  var A = ALand.runtime.FieldAtlas;
  if(A) A[kind].put(slot, tex, Object.assign({dirty: true}, opts || {}));
}

ALand.runtime.TerrainMaterial = function(opts){
  opts = opts || {};

  //Merge Three.js's standard fog AND lights uniforms with our terrain-
  //specific ones. The lights merge (combined with `lights: true` on the
  //ShaderMaterial below) is what makes scene.add(directionalLight) flow
  //through to directionalLights[] / ambientLightColor / hemisphereLights[]
  //in the fragment shader, plus the shadow map + shadow matrix uniforms.
  //Terrain is library-agnostic: whether the sun comes from a-starry-sky,
  //aframe-sun-sky, a manual <a-light>, or torch point lights, the shader
  //sees them all here without per-source bridge code.
  this.uniforms = THREE.UniformsUtils.merge([
    THREE.UniformsLib.fog,
    THREE.UniformsLib.lights,
    {
      //Node (geometry) rect — the world-space square this patch tessellates.
      u_patchOrigin:        {value: new THREE.Vector2(0, 0)},
      u_patchSize:          {value: 256},

      //Tile (texture) rect — the world-space square the bound heightmap +
      //splatmap tiles cover. Same as the node rect for lod >= 0 nodes;
      //LARGER than the node rect for sub-tile nodes (negative lods), which
      //render a sub-region of their LOD-0 tile.
      u_tileOrigin:         {value: new THREE.Vector2(0, 0)},
      u_tileSize:           {value: 256},

      //THE HEIGHT TILE ARRAY, and the three layers this patch reads out of it: (self,
      //parent, grandparent). One sampler where there were three. The array itself is
      //shared by every patch and bound once (setTileArrays); only the integers change
      //per patch, which is why a morph target costs nothing to re-point.
      //
      //⚠ FLOATS, NOT ints, deliberately. three uploads an ivec through setValueV*i, which
      //wants a plain array rather than a THREE.Vector3 -- a mismatch that fails quietly.
      //A layer index is small and exact in fp32, texture() takes its array coordinate as a
      //float anyway, and the shader casts where it needs texelFetch.
      u_tileHeightArray:    {value: null},
      u_heightLayers:       {value: new THREE.Vector3(0, 0, 0)},
      u_heightmapTexelSize: {value: 1 / 256},
      u_verticalOffset:     {value: 0},
      u_verticalScale:      {value: 64},
      //The highest GROUND, for the morph distance's altitude term only — NOT the top of
      //the storage envelope (u_verticalOffset + u_verticalScale), which is what that term
      //used to read and why it never fired. See terrain.vert's declaration. Seeded at the
      //envelope top so a pre-bake world behaves exactly as before; the director overwrites
      //it per patch from map.json's bounds.relief.
      u_reliefTop:          {value: 64},
      //Skirt walls only need to plug FP-rounding hairlines — the LOD-coherence
      //invariant + two-stage morph make patch edges match exactly, so cracks are
      //sub-cm. The old 20m depth hung a huge curtain below every patch edge that
      //crossed a silhouette brow, occluding the terrain behind it in the wrong
      //color; its per-frame coverage flips were the distant flicker. At 1.5m the
      //curtain is sub-pixel beyond ~150m and still plugs every real crack.
      u_skirtDepth:         {value: 1.5},

      //CDLOD morph (defaults: morph never triggers — very large distances).
      u_morphStart:         {value: 1e9},
      u_morphEnd:           {value: 1e9 + 1.0},
      //Spawn-collapse floor for late LOD splits (see terrain.vert). Director
      //sets 1 on children spawned inside their morph band, decays to 0.
      u_morphFloor:         {value: 0.0},
      u_patchResolution:    {value: ALand.runtime.PATCH_RESOLUTION},
      u_cameraPos:          {value: new THREE.Vector3()},

      //Parent-LOD heightmap, used during the morph zone so height + lighting
      //transition smoothly to what the parent patch will render. Director binds
      //self as the parent fallback when no parent tile is cached, which makes
      //the mix(thisHeight, parentHeight, morphT) collapse to a no-op.
      u_parentOrigin:       {value: new THREE.Vector2(0, 0)},
      u_parentSize:         {value: 256},

      //Second morph stage (vertex only): grandparent tile + the PARENT lod's
      //morph band. Covers over-refined children — a split creates all four
      //children at the finer lod, so a far child can sit two bands out; stage
      //2 keeps collapsing it exactly like a true parent-lod patch would morph
      //at the same distance. Defaults disable the stage (self-fallback).
      u_morphStart2:        {value: 1e9},
      u_morphEnd2:          {value: 1e9 + 1.0},
      u_grandOrigin:        {value: new THREE.Vector2(0, 0)},
      u_grandSize:          {value: 256},
      u_grandDisplacementScale: {value: 0.0},

      //--- baked lighting (LightBake round 2; null until a bake exists) ---------
      //layer 0      R=AO, G/B=bent normal XZ, A=sky visibility → these OCCLUDE the
      //             real-time sky/ambient term, so they stay correct at every hour of
      //             the day and a time-of-day change never needs a re-bake.
      //layer 1      RGB=baked irradiance (sqrt-encoded over u_lightRange lux): the
      //             shadowed direct from static area/GI sources plus everyone's bounce —
      //             the light three.js cannot produce at runtime. ADDED, not multiplied.
      //Both are world-space: uv = (worldXZ - u_lightOrigin) / u_lightExtent.
      //One array, two layers (occlusion, GI) — see terrain.frag's LIGHT_LAYER_* defines.
      u_lightArray:         {value: null},
      u_lightOrigin:        {value: new THREE.Vector2(0, 0)},
      u_lightExtent:        {value: new THREE.Vector2(1, 1)},
      u_lightRange:         {value: 64.0},
      //0 = no bake (shader takes the unlit path, zero cost), 1 = bake live.
      u_lightBake:          {value: 0.0},

      //--- sky environment (SkyEnvironment; null until one is built) ------------
      //A PMREM'd cube of the sky, sampled for INDIRECT SPECULAR only — the grazing-angle
      //sheen that makes a surface look like it is under a sky rather than under a lamp.
      //The diffuse half of the sky is already ambientLightColor and must not be counted
      //again here. The renderer binds scene.environment automatically only for materials
      //that declare an envMap slot, which a raw ShaderMaterial does not, so this is bound
      //by hand (SkyEnvironment → TerrainMaterial.setEnvironment).
      //
      //SHARED BY REFERENCE, not copied. Every patch owns its own uniforms object, but these
      //three entries are the SAME objects in all of them — so setEnvironment is one write
      //for the whole world instead of a walk over a patch registry that does not exist, and
      //a patch acquired from the pool ten minutes later is already correct. Same reasoning
      //as ObjectMaterial's uniform bus.
      u_envMap:             _envUniforms.u_envMap,
      u_envOn:              _envUniforms.u_envOn,
      u_envScale:           _envUniforms.u_envScale,
      u_sunLuxRGB:          _envUniforms.u_sunLuxRGB,
      u_sunLuxOn:           _envUniforms.u_sunLuxOn,
      u_offscreenTone:      _envUniforms.u_offscreenTone,

      //--- body impressions (ImpressionField; null until an avatar walks) -------
      //Two world-space RGBA16F windows following the visitor (near 1 cm, far 4 cm), drawn
      //on the GPU from the field's prints: dent / water / rim. u_impressionOn: 0 off, 1 the
      //near window only, 2 both (TerrainDirector._applyImpressionUniforms). The windows
      //themselves are in the field atlas; ImpressionField puts them there as it draws them.
      u_impressionOrigin:   {value: new THREE.Vector2(0, 0)},
      u_impressionExtent:   {value: new THREE.Vector2(1, 1)},
      u_impressionFarOrigin:{value: new THREE.Vector2(0, 0)},
      u_impressionFarExtent:{value: new THREE.Vector2(1, 1)},
      u_impressionOn:       {value: 0.0},

      //--- ambience bed regions (editor overlay; null outside the editor) -------
      //The painted soundscape map, composited by this material so it tracks the DISPLACED,
      //CDLOD-morphed surface exactly — a separate draped mesh cannot, because that surface
      //only exists in the vertex shader. 0 = off, 1 = composite over, 2 = replace with a
      //neutral soundscape map view. Like u_impression* above, harmless to a pre-regen
      //shader: the editor writes them only when it finds them.
      u_bedOrigin:          {value: new THREE.Vector2(0, 0)},
      u_bedExtent:          {value: new THREE.Vector2(1, 1)},
      u_bedOn:              {value: 0.0},

      //--- sun shadows: the horizon map (HorizonShadow; null until baked) -------
      //Per-texel skyline angles (K azimuth bins, packed as slices of one atlas).
      //The terrain shadows ITSELF from these analytically — the sun is occluded
      //iff its altitude sits below the skyline toward its azimuth — so there is
      //no cascade, no caster pass, and a time-of-day change costs nothing. Object
      //casters are the shadow map's job; these two multiply together.
      u_horizonTex:         {value: null},
      u_horizonAtlas:       {value: new THREE.Vector4(1, 1, 1, 1)},   //(cols, rows, sliceW, sliceH)
      u_horizonOrigin:      {value: new THREE.Vector2(0, 0)},
      u_horizonExtent:      {value: new THREE.Vector2(1, 1)},
      u_horizonK:           {value: 24.0},
      //Penumbra half-width in radians (~1.7deg): the sun's own angular radius is
      //only 0.25deg, but the bin quantization and the 4m bake texels are coarser
      //than that, and a hard step across them reads as a jagged edge.
      u_horizonSoft:        {value: 0.03},
      u_horizonOn:          {value: 0.0},

      //--- sun shadows: the object cascades (TerrainSunCSM; null until it runs) -------
      //The horizon map above carries the LAND's sun shadow; these carry the OBJECTS'.
      //Disjoint casters, so the terrain multiplies both into the same directional term.
      //EVSM moments, three cascades, sampled by core/csm.js's math (which terrain.frag
      //transcribes). Written per frame by the director, but only when a cascade actually
      //re-rendered — standing still, nothing here changes.
      //One sampler2DArray, layer i == cascade i. See terrain.frag's banner.
      u_csmArray:           {value: null},
      u_csmMat0:            {value: new THREE.Matrix4()},
      u_csmMat1:            {value: new THREE.Matrix4()},
      u_csmMat2:            {value: new THREE.Matrix4()},
      u_csmSize:            {value: new THREE.Vector3(2048, 2048, 2048)},
      //(expC, minVariance, lightBleedReduction, fadeFraction) — see core/csm.DEFAULTS.
      u_csmParams:          {value: new THREE.Vector4(5.0, 1e-4, 0.2, 0.2)},
      u_csmBlur:            {value: 9.0},
      u_csmOn:              {value: 0.0},
      //Contact hardening (core/csm blockerDepth/penumbraTexels/penumbraMip): the slab in
      //metres sizes the occluder-receiver gap, the texel in metres turns it into a mip.
      u_csmSlab:            {value: new THREE.Vector3(0, 0, 0)},
      u_csmTexel:           {value: new THREE.Vector3(0, 0, 0)},
      u_csmSoften:          {value: new THREE.Vector2(0.0093, 6.0)},
      //Mover tiles (core/csm.DEFAULTS.movers): one field atlas slot per moving object. The
      //director points these at the CSM's own live vectors once the first mover exists.
      u_moverInfo:          {value: new THREE.Vector4(0, 0, 0, 0)},
      u_moverRight:         {value: new THREE.Vector3(1, 0, 0)},
      u_moverUp:            {value: new THREE.Vector3(0, 1, 0)},
      u_moverFwd:           {value: new THREE.Vector3(0, 0, 1)},
      u_moverBox:           {value: _moverVecs(1)},
      u_moverAux:           {value: _moverVecs(0)},

      //Splat WEIGHT tiles (set by director once loaded). Eight normalized weights
      //per texel: slots 0-3 in layer .x of u_splatArray, slots 4-7 in layer .y.
      //Parent splat rides along so material weights morph with heights and
      //normals across the morph zone (shares u_parentOrigin/u_parentSize).
      //One array, four layers: (self slots 0-3, self slots 4-7, parent 0-3, parent 4-7).
      u_splatArray:         {value: null},
      u_splatLayers:        {value: new THREE.Vector4(0, 0, 0, 0)},
      //Splat INDEX tiles — the material id each weight slot refers to, per texel.
      //255 = empty slot. This is what lifts the old eight-materials-per-MAP ceiling
      //to eight-per-TEXEL: the id is the DataArrayTexture layer directly. Sampled
      //with texelFetch (never filtered — a lerped id is an unrelated material), so
      //the shader reconstructs bilinear by merging the 2x2 neighbourhood BY ID.
      //They are layers of the SAME array as the weights: one sampler for both.
      u_splatIdxLayers:     {value: new THREE.Vector4(1, 1, 1, 1)},
      u_albedoArray:        {value: null},
      u_normalArray:        {value: null},
      u_ormArray:           {value: null},
      u_heightArray:        {value: null},

      //Per-material parameter table (MaterialLibrary.paramsTex), N x 4 RGBA32F, read as
      //alandFieldFTexel(FF_MATPARAMS, ivec2(id, row)):
      //  row 0: r = 1/tiling  g = heightBlend strength  b = displacementScale (m)  a = hasHeight
      //  row 1: r = heightLo  g = height gain 1/(hi-lo)  — the measured span of this
      //         material's height map, which the height blend normalizes by so a narrow
      //         map competes on the same scale as a full-range one.
      //  row 2: rgb = emissive tint  a = emissive strength (nits)
      //  row 3: r = stochastic tiling, 1 on / 0 plain (MaterialLibrary.stochasticOf)
      //A texture rather than uniform arrays because the library grows at runtime and a
      //statically-sized array would force a shader recompile on every material import.
      //It lives in the field atlas, slot FF_MATPARAMS (CDLODPatch.setMaterials puts it there).
      //Number of valid columns in that table. Any slot id >= this is treated as empty,
      //which is what makes a stale/baked splat referencing a deleted material harmless.
      u_materialCount:      {value: 0},

      //Per-material vertex displacement scale (world units at h=1.0).
      //Director enables it only on nodes whose vertex spacing resolves
      //material-scale features. The parent node's scale rides along so the
      //morph zone blends displacement toward the parent's amplitude instead
      //of always fading to zero. Defaults 0 = no displacement.
      u_displacementScale:        {value: 0.0},
      u_parentDisplacementScale:  {value: 0.0},

      //THESE SIX ARE SEED VALUES ONLY. TerrainDirector._refreshFades overwrites all of
      //them on every patch once map.json lands — derived from the world size and the
      //material tiling, or from the land-terrain component's detailFade/repeatFade/pomFade
      //when a page states them. They were static for a long time, tuned for a 512 m test
      //world, and on a 4 km world that collapsed everything past 700 m to one flat colour
      //per material. Retune there, not here; changing these only affects the frame or two
      //before the map arrives.
      //
      //Distance over which material normal detail fades to flat.
      u_detailFadeStart:    {value: 80.0},
      u_detailFadeEnd:      {value: 300.0},

      //Distance over which the albedo's tiled pattern fades toward each
      //material's average colour (top-mip sample). Tiling repeats survive the
      //two-scale blend at range because both scales are still periodic;
      //removing the variation entirely is what real ground does visually.
      u_repeatFadeStart:    {value: 150.0},
      u_repeatFadeEnd:      {value: 700.0},

      //Parallax-occlusion mapping. u_pomDepth is the world-space depth of the
      //fake heightfield — how far below the surface the deepest "valley" of
      //the material height map appears to sit. ~5cm gives visible sticks/pebbles
      //without obvious 3D-letterboxing at grazing angles. Faded out by
      //distance because POM costs ~6 height taps/fragment and isn't visible
      //past mid-range anyway.
      u_pomDepth:           {value: 0.05},
      u_pomFadeStart:       {value: 30.0},
      u_pomFadeEnd:         {value: 100.0},

      //Used when no splatmap or no materials are bound yet (initial frames).
      u_fallbackColor:      {value: new THREE.Color(0.45, 0.55, 0.4)},

      //Diagnostic view selector (aland-debug-render HUD). 0 = normal shading;
      //non-zero isolates a single channel (albedo / normals / ORM / material
      //height / triplanar weights / POM offset / neutral-lit) for debugging.
      u_debugView:          {value: 0}
    }
  ]);

  //⚠ RE-ALIAS THE SHARED ENV ENTRIES, because UniformsUtils.merge() just destroyed the
  //sharing the block above promises. merge() runs cloneUniforms(), which DEEP-COPIES every
  //entry into a fresh {value:…} — so each patch silently got a private copy and
  //setEnvironment()'s single write went to an object nobody reads. Worse, cloneUniforms
  //REFUSES render-target textures outright ("UniformsUtils: Textures of render targets
  //cannot be cloned…"), which is exactly what the PMREM environment is, so even a
  //post-hoc value copy would land null.
  //
  //Measured in the greenfield dist: SkyEnvironment captured a-starry-sky's dome
  //(isCapturing true), scene.environment was set, setEnvironment() accepted the atlas
  //without warning — and every patch material still had u_envMap === null, so the terrain
  //never sampled the sky at all and the Fresnel/indirect-specular term was dead on arrival.
  //Nothing errored; the ground just looked slightly flat.
  //
  //Assigning after the merge is what actually makes "one write updates the whole world"
  //true. Keep this next to the merge — anything added to _envUniforms must be re-aliased
  //here too.
  if(!_envUniforms.u_envScale.value)  _envUniforms.u_envScale.value  = new THREE.Vector3(1, 1, 1);
  if(!_envUniforms.u_sunLuxRGB.value) _envUniforms.u_sunLuxRGB.value = new THREE.Vector3(0, 0, 0);
  //(1, 0) is "stand down": the value every on-screen draw wants, so a material that somehow
  //never reaches the hook below renders exactly as it did before this existed.
  if(!_envUniforms.u_offscreenTone.value) _envUniforms.u_offscreenTone.value = new THREE.Vector2(1, 0);
  this.uniforms.u_envMap     = _envUniforms.u_envMap;
  this.uniforms.u_envOn      = _envUniforms.u_envOn;
  this.uniforms.u_envScale   = _envUniforms.u_envScale;
  this.uniforms.u_sunLuxRGB  = _envUniforms.u_sunLuxRGB;
  this.uniforms.u_sunLuxOn   = _envUniforms.u_sunLuxOn;
  this.uniforms.u_offscreenTone = _envUniforms.u_offscreenTone;
  //...and the caster twin's two, by the same reference-sharing rule. Added AFTER the merge for
  //exactly the reason the env block documents: UniformsUtils.merge() deep-copies, and a private
  //copy per patch would mean TerrainSunCSM's single write reached nobody.
  if(!_casterUniforms.u_casterBias.value) _casterUniforms.u_casterBias.value = new THREE.Vector3(0.6, 0.01, 0);
  this.uniforms.u_expC       = _casterUniforms.u_expC;
  this.uniforms.u_casterBias = _casterUniforms.u_casterBias;
  //...and the sibling ocean's underwater fog, by the same rule. See _oceanFogUniforms.
  if(!_oceanFogUniforms.u_uwExtinction.value) _oceanFogUniforms.u_uwExtinction.value = new THREE.Vector3(0, 0, 0);
  if(!_oceanFogUniforms.u_uwMurk.value)       _oceanFogUniforms.u_uwMurk.value       = new THREE.Vector3(0, 0, 0);
  this.uniforms.u_uwFogOn      = _oceanFogUniforms.u_uwFogOn;
  this.uniforms.u_uwSurfaceY   = _oceanFogUniforms.u_uwSurfaceY;
  this.uniforms.u_uwExtinction = _oceanFogUniforms.u_uwExtinction;
  this.uniforms.u_uwMurk       = _oceanFogUniforms.u_uwMurk;
  this.uniforms.u_uwDownwell   = _oceanFogUniforms.u_uwDownwell;
  this.uniforms.u_uwLinearOut  = _oceanFogUniforms.u_uwLinearOut;
  if(!_oceanFogUniforms.u_uwVolViewProj.value) _oceanFogUniforms.u_uwVolViewProj.value = new THREE.Matrix4();
  if(!_oceanFogUniforms.u_uwVolCam.value)      _oceanFogUniforms.u_uwVolCam.value      = new THREE.Vector4(0, 0, 0, 1);
  if(!_oceanFogUniforms.u_uwVolGrid.value)     _oceanFogUniforms.u_uwVolGrid.value     = new THREE.Vector4(1, 1, 1, 1);
  if(!_oceanFogUniforms.u_uwVolShape.value)    _oceanFogUniforms.u_uwVolShape.value    = new THREE.Vector4(1, 1, 1, 0);
  this.uniforms.u_uwVolOn       = _oceanFogUniforms.u_uwVolOn;
  this.uniforms.u_uwVolAtlas    = _oceanFogUniforms.u_uwVolAtlas;
  this.uniforms.u_uwVolViewProj = _oceanFogUniforms.u_uwVolViewProj;
  this.uniforms.u_uwVolCam      = _oceanFogUniforms.u_uwVolCam;
  this.uniforms.u_uwVolGrid     = _oceanFogUniforms.u_uwVolGrid;
  this.uniforms.u_uwVolShape    = _oceanFogUniforms.u_uwVolShape;
  //...and its caustics. See _causticUniforms.
  if(!_causticUniforms.u_causticSunDir.value) _causticUniforms.u_causticSunDir.value = new THREE.Vector3(0, -1, 0);
  if(!_causticUniforms.u_causticShape.value)  _causticUniforms.u_causticShape.value  = new THREE.Vector4(0, 0, 1, 1);
  if(!_causticUniforms.u_causticScale.value)  _causticUniforms.u_causticScale.value  = new THREE.Vector4(1, 0, 1, 0);
  if(!_causticUniforms.u_causticFlow.value)   _causticUniforms.u_causticFlow.value   = new THREE.Vector3(0, 0, 0);
  if(!_causticUniforms.u_causticFlowFrame.value) _causticUniforms.u_causticFlowFrame.value = new THREE.Vector4(0, 0, 0, 0);
  if(!_causticUniforms.u_causticFlowTune.value)  _causticUniforms.u_causticFlowTune.value  = new THREE.Vector4(0.05, 0.25, 0.25, 1);
  if(!_causticUniforms.u_causticSunAir.value) _causticUniforms.u_causticSunAir.value = new THREE.Vector3(0, -1, 0);
  if(!_causticUniforms.u_causticShimmer.value) _causticUniforms.u_causticShimmer.value = new THREE.Vector3(0, 0, 8);
  if(!_causticUniforms.u_causticGlow.value) _causticUniforms.u_causticGlow.value = new THREE.Vector3(1.5, 12, 5);
  if(!_causticUniforms.u_waterLightFrame.value) _causticUniforms.u_waterLightFrame.value = new THREE.Vector3(0, 0, 0);
  for(var ck in _causticUniforms) this.uniforms[ck] = _causticUniforms[ck];
  //...and the water-level field it clips against. See _waterFieldUniforms.
  if(!_waterFieldUniforms.u_waterFieldCenter.value){
    _waterFieldUniforms.u_waterFieldCenter.value =
      [new THREE.Vector2(), new THREE.Vector2(), new THREE.Vector2()];
  }
  if(!_waterFieldUniforms.u_waterFieldHalfWidth.value){
    _waterFieldUniforms.u_waterFieldHalfWidth.value = [1.0, 1.0, 1.0];
  }
  this.uniforms.u_waterFieldCascade0  = _waterFieldUniforms.u_waterFieldCascade0;
  this.uniforms.u_waterFieldCascade1  = _waterFieldUniforms.u_waterFieldCascade1;
  this.uniforms.u_waterFieldCascade2  = _waterFieldUniforms.u_waterFieldCascade2;
  this.uniforms.u_waterFieldCenter    = _waterFieldUniforms.u_waterFieldCenter;
  this.uniforms.u_waterFieldHalfWidth = _waterFieldUniforms.u_waterFieldHalfWidth;
  this.uniforms.u_waterClipOn         = _waterFieldUniforms.u_waterClipOn;
  this.uniforms.u_waterFieldOn        = _waterFieldUniforms.u_waterFieldOn;
  this.uniforms.u_waterDispFlattenBandM = _waterFieldUniforms.u_waterDispFlattenBandM;
  //...and the road relief field. See _roadReliefUniforms.
  if(!_roadReliefUniforms.u_roadFlatCenter.value) _roadReliefUniforms.u_roadFlatCenter.value = new THREE.Vector2();
  if(!_roadReliefUniforms.u_roadUVCenter.value) _roadReliefUniforms.u_roadUVCenter.value = new THREE.Vector2();
  for(var rk in _roadReliefUniforms) this.uniforms[rk] = _roadReliefUniforms[rk];
  if(!_waterFieldUniforms.u_wetBand.value) _waterFieldUniforms.u_wetBand.value = new THREE.Vector4(1, 0, 1, 0.05);
  //The wet LOOK is the world's settings from the start, not a neutral stand-in: a wet sole's footprint
  //(ImpressionField .g) wets the ground with it before, or without, any sibling's water field binds.
  if(!_waterFieldUniforms.u_wetLook.value){
    var wk0 = ALand.runtime.TerrainMaterial.wetness;
    _waterFieldUniforms.u_wetLook.value = new THREE.Vector4(+wk0.albedoAtFullPorosity, +wk0.saturation, +wk0.filmRoughness, +wk0.filmFlatten);
  }
  this.uniforms.u_wetOn   = _waterFieldUniforms.u_wetOn;
  this.uniforms.u_wetBand = _waterFieldUniforms.u_wetBand;
  this.uniforms.u_wetLook = _waterFieldUniforms.u_wetLook;
  if(!_waterFieldUniforms.u_wetDamp.value) _waterFieldUniforms.u_wetDamp.value = new THREE.Vector2(1, 0);
  this.uniforms.u_wetDamp = _waterFieldUniforms.u_wetDamp;
  if(!_waterFieldUniforms.u_swashFrame.value) _waterFieldUniforms.u_swashFrame.value = new THREE.Vector4(0, 0, 1, 0);
  if(!_waterFieldUniforms.u_swashLook.value) _waterFieldUniforms.u_swashLook.value = new THREE.Vector4(0.8, 0.5, 0.05, 0);
  this.uniforms.u_swashMap   = _waterFieldUniforms.u_swashMap;
  this.uniforms.u_swashFrame = _waterFieldUniforms.u_swashFrame;
  if(!_waterFieldUniforms.u_swashFarFrame.value) _waterFieldUniforms.u_swashFarFrame.value = new THREE.Vector4(0, 0, 1, 0);
  this.uniforms.u_swashFarMap   = _waterFieldUniforms.u_swashFarMap;
  this.uniforms.u_swashFarFrame = _waterFieldUniforms.u_swashFarFrame;
  this.uniforms.u_swashLook  = _waterFieldUniforms.u_swashLook;
  //...and the field atlas those textures are read out of. See _field above.
  var FA = ALand.runtime.FieldAtlas;
  if(FA) for(var fk in FA.uniforms) this.uniforms[fk] = FA.uniforms[fk];
  else console.error('[a-land] FieldAtlas.js was not loaded: the terrain has no materials table, '
                   + 'water, sky or footprints. Check the page\'s <script> list.');

  var vertexSrc = ALand.runtime.shaders.terrainVert;
  var fragmentSrc = ALand.runtime.shaders.terrainFrag;

  if(opts.materialExtensions){
    vertexSrc = opts.materialExtensions.applyTo(vertexSrc);
    fragmentSrc = opts.materialExtensions.applyTo(fragmentSrc);
  }

  //ENV_DEFINES is set unconditionally, even before an environment exists. That is the whole
  //point of deriving the sizes arithmetically above: the CubeUV sampler compiles into every
  //patch material up front, so switching the sky on later is a uniform write (u_envOn) and
  //not a recompile of every terrain material in the scene mid-drag.
  var defines = {};
  for(var dk in ENV_DEFINES) if(ENV_DEFINES.hasOwnProperty(dk)) defines[dk] = ENV_DEFINES[dk];
  //The ambience bed overlay is an AUTHORING surface and costs a texture unit wherever it is
  //compiled in, so a shipped world does not get it. See terrain.frag's ALAND_BED_OVERLAY
  //banner. The editor opts in (TerrainMaterial.setBedOverlayEnabled) before any patch
  //material is built; a consumer that never asks gets a program one sampler smaller.
  if(_bedOverlayEnabled) defines.ALAND_BED_OVERLAY = 1;

  this.material = new THREE.ShaderMaterial({
    uniforms: this.uniforms,
    defines: defines,
    vertexShader: vertexSrc,
    fragmentShader: fragmentSrc,
    side: THREE.FrontSide,
    glslVersion: THREE.GLSL3,  //needed for sampler2DArray + in/out keywords
    fog: true,                 //let Three.js auto-bind scene.fog → our uniforms
    lights: true               //and scene lights → directionalLights[] etc.
  });

  //Switch the fragment shader's fog block to a-starry-sky's atmospheric
  //in-scatter math when that lib's chunk override is installed (see
  //starryFogActive below). Done at compile time rather than construct time:
  //the override lands asynchronously (after sky assets load), but it lands in
  //the same synchronous step that sets scene.fog — and a scene.fog change
  //makes Three.js recompile every fog:true material, re-running this hook
  //with the chunk state it will actually #include. The cache-key override
  //keeps the two variants from colliding in the program cache.
  this.material.onBeforeCompile = function(shader){
    if(ALand.runtime.TerrainMaterial.starryFogActive()){
      shader.fragmentShader = '#define ALAND_STARRY_FOG\n' + shader.fragmentShader;
    }
    if(ALand.runtime.TerrainMaterial.starryAerialActive()){
      shader.fragmentShader = '#define ALAND_STARRY_AERIAL\n' + shader.fragmentShader;
    }
    //a-starry-sky's clouds on the ground. STARRY_WORLD_LIGHTING is what makes three's
    //<lights_pars_begin> (which terrain.frag already includes) pull in the sky's chunk;
    //ALAND_STARRY_CLOUD_SHADOW is ours, for the places in terrain.frag that use it. The
    //uniforms go in BY REFERENCE, for the same reason as the env block above: the sky
    //writes them once a frame and every patch must see that one write.
    var worldLighting = ALand.runtime.TerrainMaterial.starryWorldLighting();
    if(worldLighting){
      for(var wk in worldLighting.uniforms) shader.uniforms[wk] = worldLighting.uniforms[wk];
      shader.fragmentShader = '#define STARRY_WORLD_LIGHTING\n#define ALAND_STARRY_CLOUD_SHADOW\n' + shader.fragmentShader;
    }
  };
  this.material.customProgramCacheKey = function(){
    return ALand.runtime.TerrainMaterial.starryFogVariant();
  };

  //--- the offscreen tone map, decided per draw ------------------------------------------------
  //See _envUniforms.u_offscreenTone. This hook is the only place the question can be answered:
  //a sibling's offscreen passes run inside THEIR render call, not our tick, so there is no
  //frame-level moment at which "we are drawing into a target" is knowable. three calls
  //material.onBeforeRender immediately before renderBufferDirect (r173, renderObject) with the
  //target already bound and before any uniform upload, so what we write here reaches this draw
  //and no other.
  //
  //⚠ ONE MATERIAL, BOTH PASSES, NO RECOMPILE. The branch in the shader is #ifdef TONE_MAPPING,
  //which three already flips per target, so each pass gets its own program from the cache and
  //this uniform only steers the one that three left unhandled. Writing a #define here instead
  //would rebuild every patch material twice a frame.
  //
  //⚠ THE CASTER TWIN DELIBERATELY SETS NO TONE. It shares this.uniforms by identity but never
  //shades — it rasterizes EVSM moments — so a tone map there would corrupt the moments.
  //
  //The field atlas is brought up to date first, here and in both twins: a sibling hands its fields
  //over in its own tick and may draw us before ours comes round.
  function flushFields(renderer){ if(FA) FA.flush(renderer); }
  this.material.onBeforeRender = function(renderer){
    flushFields(renderer);
    var t = _envUniforms.u_offscreenTone.value;
    if(!t) return;
    var r = ALand.runtime.TerrainMaterial.resolveOffscreenTone(renderer);
    t.set(r.exposure, r.mode);
  };

  //--- THE CASTER TWIN -----------------------------------------------------------------------
  //The same patch, rasterized into a sun cascade as EVSM moments instead of shaded. This is
  //what lets the terrain be its own shadow baseline (TerrainSunCSM._renderTerrainCasters).
  //
  //⚠⚠ IT SHARES `this.uniforms` BY IDENTITY, and that is the whole point. A patch's morph reads
  //u_cameraPos — the SCENE camera, pushed by the director one statement before the shadow tick
  //— plus u_patchOrigin, the two parent heightmaps and both morph bands. Clone any of that and
  //the caster displaces to a different surface than the one being drawn, which is precisely the
  //mismatch the CPU ground mesh had to spend 0.15 m of bias (and 1.4 m of shadow) covering.
  //Sharing it means the caster IS the drawn terrain, at every lod, mid-morph included.
  //
  //⚠ THE VERTEX SHADER IS UNCHANGED — same source, same defines, same lights/fog flags, so it
  //compiles the same chunks and takes the same branches. terrain.vert's outs (v_worldPos,
  //v_worldXZ, v_morphT, v_morphT2, plus whatever shadowmap_pars_vertex and fog_vertex declare)
  //simply go unread: a vertex `out` with no matching fragment `in` is legal in GLSL ES 3.0.
  //
  //⚠ DoubleSide, unlike the lit material. The cascade camera looks ALONG the sun, so every slope
  //facing away from it is back-facing to that camera; culled, those texels would keep the
  //far-plane prefill and the blur would average real ground against it — the depth cliff this
  //whole path exists to remove, re-drawn along every ridge line. The depth test still keeps the
  //nearest surface to the light, which is the occluder EVSM wants.
  var casterDefines = {};
  for(var ck in defines) if(defines.hasOwnProperty(ck)) casterDefines[ck] = defines[ck];
  this.casterMaterial = new THREE.ShaderMaterial({
    uniforms: this.uniforms,          //BY IDENTITY. See above.
    defines: casterDefines,
    vertexShader: vertexSrc,
    fragmentShader: CASTER_FRAG_GLSL3,
    side: THREE.DoubleSide,
    glslVersion: THREE.GLSL3,
    fog: true,                        //terrain.vert includes fog_vertex; the flag makes USE_FOG
    lights: true                      //...and shadowmap_pars_vertex needs the light counts
  });
  //Same key as the lit material: the shared VERTEX shader is what a-starry-sky's chunk override
  //lands in, so this program has to be re-cached on the same variants.
  this.casterMaterial.customProgramCacheKey = function(){
    return ALand.runtime.TerrainMaterial.starryFogVariant();
  };
  this.casterMaterial.onBeforeRender = flushFields;
  //⚠ THE ONLY WAY BACK TO THE TWIN. TerrainDirector's patch factory returns `m.material` and
  //drops this wrapper on the floor, so CDLODPatch never sees a TerrainMaterial — it holds the
  //bare ShaderMaterial. userData is how TerrainSunCSM finds the caster for a patch it is handed.
  this.material.userData.alandCasterMaterial = this.casterMaterial;

  //── The surface-capture twin ────────────────────────────────────────────────
  //A second companion, built on exactly the same terms as the caster above:
  //`this.uniforms` BY IDENTITY, the same vertex source, the same defines, the
  //same program cache key. Only the define is added, and terrain.frag's tail
  //reads it — see its ALAND_SURFACE_CAPTURE banner for what and why.
  //
  //A sibling deferred renderer (a-water's refraction G-buffer) swaps this in for
  //the duration of its own pass and swaps the lit material back afterwards. It
  //costs one extra program per patch variant and nothing at all when unused; the
  //alternative was every reflection and every refracted view of this terrain
  //coming back a flat untextured tan, because the consumer's stand-in fragment
  //stage cannot reach our splat blend.
  //
  //FrontSide, unlike the caster: this one is rasterised from the consumer's own
  //camera and should cull exactly as the lit material does.
  var captureDefines = {};
  for(var sk in defines) if(defines.hasOwnProperty(sk)) captureDefines[sk] = defines[sk];
  captureDefines.ALAND_SURFACE_CAPTURE = 1;
  this.surfaceCaptureMaterial = new THREE.ShaderMaterial({
    uniforms: this.uniforms,          //BY IDENTITY. Same reason as the caster.
    defines: captureDefines,
    vertexShader: vertexSrc,
    fragmentShader: fragmentSrc,
    side: THREE.FrontSide,
    glslVersion: THREE.GLSL3,
    fog: true,
    lights: true
  });
  this.surfaceCaptureMaterial.customProgramCacheKey = function(){
    return 'capture|' + ALand.runtime.TerrainMaterial.starryFogVariant();
  };
  this.surfaceCaptureMaterial.onBeforeRender = flushFields;
  //Same reachability problem as the caster — the director hands out `m.material`
  //and drops this wrapper, so userData is the only way back.
  this.material.userData.alandSurfaceCaptureMaterial = this.surfaceCaptureMaterial;
};

//The cube size SkyEnvironment must produce for the compiled-in CubeUV defines to be right.
ALand.runtime.TerrainMaterial.ENV_CUBE_SIZE = ENV_CUBE_SIZE;

//Bind (or clear) the sky environment for EVERY terrain material at once — the u_env*
//uniform entries are shared objects, so this is three writes total, not three per patch.
//Pass null to switch the indirect specular back off.
//
//Refuses a texture whose CubeUV layout does not match what the shaders were compiled for.
//The texel sizes are #defines baked at construction, so a mismatched atlas would not error
//— it would sample the wrong rows and paint the terrain with smeared garbage. Failing loudly
//and staying off is the only honest option.
ALand.runtime.TerrainMaterial.setEnvironment = function(tex){
  _field('H', 'ENV', null);
  if(!tex){ _envUniforms.u_envMap.value = null; _envUniforms.u_envOn.value = 0; return false; }
  var want = 4 * ENV_CUBE_SIZE;
  var got = tex.image && tex.image.height;
  if(got && got !== want){
    console.warn('[a-land TerrainMaterial] sky environment is ' + got + 'px tall, expected ' +
                 want + ' (ENV_CUBE_SIZE ' + ENV_CUBE_SIZE + ') — indirect specular stays off');
    _envUniforms.u_envMap.value = null; _envUniforms.u_envOn.value = 0;
    return false;
  }
  _envUniforms.u_envMap.value = tex;
  _field('H', 'ENV', tex);
  _envUniforms.u_envOn.value = 1;
  return true;
};

//Bind (or clear) a sibling ocean's underwater fog for EVERY terrain material at once — the
//u_uw* entries are shared objects, so this is five writes total, not five per patch. Pass
//null (or omit) when the viewer surfaces, which stands the block down to zero cost.
//
//This is the channel a-water drives; see _oceanFogUniforms for why it exists rather than
//us reading three's fog uniforms. The contract is deliberately parameters-only — extinction
//per channel, the surface height, the asymptotic murk colour — so the MODEL stays a-water's
//and this side only applies textbook Beer-Lambert to it. If the ocean changes how it
//computes those numbers, nothing here has to move.
//
//  params: {surfaceY, extinction:{x,y,z}, murk:{x,y,z}, downwell,
//           volume (optional): the sibling's light volume, which replaces `murk` wherever it is
//             valid: {atlas: texture, viewProj: Matrix4, cam, grid, shape: Vector4 (see
//             _oceanFogUniforms), debugInscatterOnly}; null = murk only}
ALand.runtime.TerrainMaterial.setOceanFog = function(params){
  if(!params){ _oceanFogUniforms.u_uwFogOn.value = 0.0; _oceanFogUniforms.u_uwVolOn.value = 0.0; return false; }
  var V = params.volume, F = _oceanFogUniforms;
  if(V && V.atlas && F.u_uwVolViewProj.value){
    F.u_uwVolAtlas.value = V.atlas;
    //(froxels across, down, slices, tiles across): the sheet is re-tiled to fit an atlas layer.
    _field('H', 'UWVOL', V.atlas, {tile: {w: V.grid.x, h: V.grid.y, count: V.grid.z, across: V.grid.w}});
    F.u_uwVolViewProj.value.copy(V.viewProj);
    F.u_uwVolCam.value.copy(V.cam);
    F.u_uwVolGrid.value.copy(V.grid);
    F.u_uwVolShape.value.copy(V.shape);
    F.u_uwVolOn.value = V.debugInscatterOnly ? 2.0 : 1.0;
  } else {
    F.u_uwVolOn.value = 0.0;
  }
  if(!_oceanFogUniforms.u_uwExtinction.value) _oceanFogUniforms.u_uwExtinction.value = new THREE.Vector3();
  if(!_oceanFogUniforms.u_uwMurk.value)       _oceanFogUniforms.u_uwMurk.value       = new THREE.Vector3();
  _oceanFogUniforms.u_uwSurfaceY.value = params.surfaceY;
  _oceanFogUniforms.u_uwExtinction.value.set(params.extinction.x, params.extinction.y, params.extinction.z);
  _oceanFogUniforms.u_uwMurk.value.set(params.murk.x, params.murk.y, params.murk.z);
  _oceanFogUniforms.u_uwDownwell.value = (params.downwell === undefined) ? 1.0 : params.downwell;
  _oceanFogUniforms.u_uwFogOn.value = 1.0;
  return true;
};

//Declare whether the CURRENT render target is linear rather than the sRGB canvas,
//returning the PREVIOUS state so a caller can put it back — same shape, and same
//kind of caller, as setOceanFogEnabled.
//
//The underwater branch composites in linear and re-grades on the way out, because
//by the time it runs the surface colour has already been display-encoded. A linear
//float render target has had none of that done to it and its consumer grades once
//when it samples, so on that path the branch must leave the colour alone. Getting
//this backwards is a double tone map, which reads as a washed-out, milky terrain in
//whatever the sibling is rendering — not as an obvious error.
ALand.runtime.TerrainMaterial.setOceanFogLinearOutput = function(on){
  var was = _oceanFogUniforms.u_uwLinearOut.value > 0.5;
  _oceanFogUniforms.u_uwLinearOut.value = on ? 1.0 : 0.0;
  return was;
};

//Toggle the underwater fog without disturbing its parameters, returning the PREVIOUS
//state so a caller can put it back. For the case where a submerged viewer still has to
//render the world ABOVE the surface for one pass — a Snell's-window / transmission
//capture — where the ground is genuinely in air and must not be fogged by water.
//
//A sibling doing that used to get this for free by swapping scene.fog for the duration.
//It does not any more: this block is our own uniform, so it stays on until someone says
//otherwise, and the above-water capture came out painted with underwater murk.
ALand.runtime.TerrainMaterial.setOceanFogEnabled = function(on){
  var was = _oceanFogUniforms.u_uwFogOn.value > 0.5;
  _oceanFogUniforms.u_uwFogOn.value = on ? 1.0 : 0.0;
  return was;
};

//Bind (or clear) a sibling ocean's caustics for EVERY terrain and object material at once
//(shared entries, so a handful of writes total; ObjectMaterial splices the same objects). A
//sibling sends it every frame (a-water WATER-TYPES Phase 9b): viewerUnderwater picks the
//underwater receive, otherwise the reflected-sun shimmer. From above, the seabed seen through
//the surface is the ocean's own pixel and it draws its caustics there. Depth is measured from
//the field's STILL level (terrain.frag alandCausticLevelAt), never the probed surface.
//
//  params: {map: THREE.Texture, time: s, intensity,
//           sunDir: {x,y,z}   (world, the direction the light travels IN THE WATER),
//           sunDirAir: {x,y,z} (world, the direction the light travels in air; the shimmer),
//           viewerUnderwater: bool (omitted = true, the pre-9b contract: sent only when submerged),
//           slopeVariance: slope² of the sea's waves (accepted; unused since the glow replaced the
//                          rough-mirror shimmer, kept for a future baked water view),
//           shape:  {x: amplitude, y: texture mean, z: contrast depth m, w: focus depth m},
//           scale:  {x: base UV per m, y: tile per m of depth, z: min tile m, w: dispersion per m},
//           flow:   {x, z: the current the viewer is in, m/s; period: advect period s} (optional;
//                   omitted = still water, the pattern only shimmers),
//           flowField: the current PER POINT, which supersedes `flow` (optional):
//                   {map: texture, gb = current m/s; centerX, centerZ, halfWidth: the square it
//                    covers, m; period: advect period s; flowLo, flowHi: the speed ramp, m/s, over
//                    which water counts as flowing; minTileM, minTileFlowingM: still / flowing
//                    water's smallest cell, m (scale.z is then unused)}}
ALand.runtime.TerrainMaterial.setCaustics = function(params){
  if(!params || !params.map){ _causticUniforms.u_causticsOn.value = 0.0; return false; }
  var U = _causticUniforms;
  if(!U.u_causticSunDir.value) U.u_causticSunDir.value = new THREE.Vector3();
  if(!U.u_causticShape.value)  U.u_causticShape.value  = new THREE.Vector4();
  if(!U.u_causticScale.value)  U.u_causticScale.value  = new THREE.Vector4();
  U.u_causticMap.value = params.map;
  U.u_causticTime.value = params.time || 0;
  U.u_causticIntensity.value = (params.intensity === undefined) ? 1.0 : params.intensity;
  U.u_causticSunDir.value.set(params.sunDir.x, params.sunDir.y, params.sunDir.z);
  if(!U.u_causticSunAir.value) U.u_causticSunAir.value = new THREE.Vector3();
  var air = params.sunDirAir || params.sunDir;
  U.u_causticSunAir.value.set(air.x, air.y, air.z);
  U.u_causticsUnder.value = (params.viewerUnderwater === undefined || params.viewerUnderwater) ? 1.0 : 0.0;
  var wc = ALand.runtime.waterCaustics;
  if(!U.u_causticShimmer.value) U.u_causticShimmer.value = new THREE.Vector3();
  //Strength by sun height (Dante's tuning, 2026-09-25): shimmerStrength with the sun 30° up or
  //higher, rising to shimmerStrengthLowSun toward the horizon (5°).
  var strength = 0;
  if(wc){
    var elev = Math.asin(Math.max(-1, Math.min(1, -air.y)));
    var t = Math.max(0, Math.min(1, (elev - 5 * Math.PI / 180) / (25 * Math.PI / 180)));
    t = t * t * (3 - 2 * t);
    strength = (+wc.shimmerStrengthLowSun) + ((+wc.shimmerStrength) - (+wc.shimmerStrengthLowSun)) * t;
  }
  U.u_causticShimmer.value.set(wc && wc.shimmer ? 1 : 0, strength, wc ? +wc.shimmerReachM : 8);
  if(!U.u_causticGlow.value) U.u_causticGlow.value = new THREE.Vector3();
  U.u_causticGlow.value.set(wc ? +wc.shimmerFalloffM : 1.5, wc ? +wc.shimmerShadowRadiusM : 12,
                            wc ? +wc.shimmerPatternDepthM : 5);
  if(!U.u_waterLightFrame.value) U.u_waterLightFrame.value = new THREE.Vector3(0, 0, 0);
  U.u_causticShape.value.set(params.shape.x, params.shape.y, params.shape.z, params.shape.w);
  U.u_causticScale.value.set(params.scale.x, params.scale.y, params.scale.z, params.scale.w);
  if(!U.u_causticFlow.value) U.u_causticFlow.value = new THREE.Vector3();
  var fl = params.flow;
  if(fl && fl.period > 0) U.u_causticFlow.value.set(fl.x || 0, fl.z || 0, fl.period);
  else U.u_causticFlow.value.set(0, 0, 0);
  if(!U.u_causticFlowFrame.value) U.u_causticFlowFrame.value = new THREE.Vector4();
  if(!U.u_causticFlowTune.value)  U.u_causticFlowTune.value  = new THREE.Vector4();
  var ff = params.flowField;
  if(ff && ff.map && ff.halfWidth > 0){
    U.u_causticFlowMap.value = ff.map;
    _field('F', 'FLOW', ff.map);
    U.u_causticFlowFrame.value.set(ff.centerX, ff.centerZ, ff.halfWidth, ff.period || 0);
    U.u_causticFlowTune.value.set(ff.flowLo, Math.max(ff.flowHi, ff.flowLo + 1e-3), ff.minTileM, ff.minTileFlowingM);
  } else {
    U.u_causticFlowMap.value = null;
    _field('F', 'FLOW', null);
    U.u_causticFlowFrame.value.set(0, 0, 0, 0);
  }
  U.u_causticsOn.value = 1.0;
  //Placed objects run the same math (ObjectMaterial splices it in on the first hand-over).
  if(ALand.runtime.ObjectMaterial && ALand.runtime.ObjectMaterial.armCaustics){
    ALand.runtime.ObjectMaterial.armCaustics();
  }
  return true;
};

//WHAT A SIBLING OCEAN CAN HAND THE CAUSTICS TO. a-water reads this to stand its own SpotLight
//projector down and remove it (it would light the same terrain twice and costs every lit program
//two texture units): a-land draws them on terrain AND placed objects, under the water for a
//submerged viewer, and the WATER GLOW for one above it (terrain.frag alandShimmer: sunlit water
//lighting what stands near it, with its moving caustic on it; a LOOK term, see there).
//Live knobs, copied on every setCaustics (a sibling calls it once per frame):
//  shimmer               the glow on/off
//  shimmerStrength       fraction of the sun's light at the waterline with the sun 30°+ up (a look
//                        choice, not physics; Dante's tuning 2026-09-25: 1.5)
//  shimmerStrengthLowSun the same toward the horizon (5°), blended in between (2.0)
//  shimmerFalloffM       r0 of the 1/(1+(r/r0)^2) falloff with distance from the water
//  shimmerReachM         distance from the water where it has faded to nothing
//  shimmerShadowRadiusM  how wide a patch of water decides "is the water in sun": a mountain's
//                        shadow over it kills the glow, a tree's barely dents it
//  shimmerPatternDepthM  the glow's caustic is drawn as the underwater one looks at this depth
//                        (bigger = larger cells, softer contrast)
ALand.runtime.waterCaustics = {
  version: 1,
  terrain: true,
  objects: true,
  shimmer: true,
  shimmerStrength: 1.5,
  shimmerStrengthLowSun: 2.0,
  shimmerFalloffM: 1.5,
  shimmerReachM: 8.0,
  shimmerShadowRadiusM: 12.0,
  shimmerPatternDepthM: 5.0,
  //Keep the WaterLightField baked while the viewer is UNDER the water too: a-water's light
  //volume reads it (waterLightField() below) as the sun's visibility where each ray of the
  //refracted sun entered the water.
  volumeLight: true,
  //...and above it for the sibling's WATER SURFACE: its terrain and object shadow on the sea is
  //this map (a-land drops the sky light's shadow map, so the water has no other source).
  waterShadow: true
};

//The sunlit water map (ObjectMaterial's WaterLightField) for a sibling: {map, frame} where map
//is R = water x sun visibility, G = water, mip-mapped, and frame is a Vector3 (centre x, centre
//z, half-width m) recorded at bake time. null until something has baked it.
ALand.runtime.TerrainMaterial.waterLightField = function(){
  var U = _causticUniforms;
  if(!U.u_waterLight.value || !U.u_waterLightFrame.value || !(U.u_waterLightFrame.value.z > 0)) return null;
  return {map: U.u_waterLight.value, frame: U.u_waterLightFrame.value};
};

//The caustic and water-field uniform OBJECTS, for ObjectMaterial to splice into object materials
//by reference, so one setCaustics/setWaterField write reaches terrain and objects alike.
ALand.runtime.TerrainMaterial.sharedWaterUniforms = function(){
  return {caustics: _causticUniforms, field: _waterFieldUniforms};
};

//Toggle without disturbing the parameters, returning the PREVIOUS state: for a pass that
//renders the ground above the surface while the viewer is submerged (see setOceanFogEnabled).
ALand.runtime.TerrainMaterial.setCausticsEnabled = function(on){
  var was = _causticUniforms.u_causticsOn.value > 0.5;
  _causticUniforms.u_causticsOn.value = (on && _causticUniforms.u_causticMap.value) ? 1.0 : 0.0;
  return was;
};

//Bind (or clear) a sibling ocean's water-level field for EVERY terrain material at
//once — the u_waterField* entries are shared objects, so this is a handful of writes
//total, not a handful per patch. Pass null to clear.
//
//The textures are the ocean's own render targets, handed over by reference; we never
//read them back or own their lifetime. See _waterFieldUniforms for why this exists
//rather than us carrying three's clipping chunks.
//
//  params: {cascades: [tex0, tex1, tex2],
//           centers:  [{x,y}, {x,y}, {x,y}],   // world XZ
//           halfWidths: [m, m, m]}
ALand.runtime.TerrainMaterial.setBedOverlayEnabled = function(on){
  _bedOverlayEnabled = !!on;
};

//Bind (or clear, with null) the road relief field for every terrain material at once.
//  params: { texture, center: {x, z}, halfWidth }   (RouteMeshBuilder.reliefTick)
ALand.runtime.TerrainMaterial.setRoadReliefField = function(params){
  if(!params || !params.texture){
    _roadReliefUniforms.u_roadFlatTex.value = null;
    _field('H', 'ROADFLAT', null);
    _roadReliefUniforms.u_roadFlatOn.value = 0.0;
    return false;
  }
  if(!_roadReliefUniforms.u_roadFlatCenter.value) _roadReliefUniforms.u_roadFlatCenter.value = new THREE.Vector2();
  _roadReliefUniforms.u_roadFlatTex.value = params.texture;
  _field('H', 'ROADFLAT', params.texture, {dirty: false});    //uploaded data: it carries a version
  _roadReliefUniforms.u_roadFlatCenter.value.set(params.center.x, params.center.z);
  _roadReliefUniforms.u_roadFlatHalfWidth.value = params.halfWidth;
  _roadReliefUniforms.u_roadFlatOn.value = 1.0;
  return true;
};

//Bind (or clear, with null) the road paint UV field for every terrain material at once.
//  params: { texture, center: {x, z}, halfWidth }   (RouteMeshBuilder, beside the relief field)
ALand.runtime.TerrainMaterial.setRoadUVField = function(params){
  if(!params || !params.texture){
    _roadReliefUniforms.u_roadUVTex.value = null;
    _field('F', 'ROADUV', null);
    _roadReliefUniforms.u_roadUVOn.value = 0.0;
    return false;
  }
  if(!_roadReliefUniforms.u_roadUVCenter.value) _roadReliefUniforms.u_roadUVCenter.value = new THREE.Vector2();
  _roadReliefUniforms.u_roadUVTex.value = params.texture;
  _field('F', 'ROADUV', params.texture, {dirty: false});
  _roadReliefUniforms.u_roadUVCenter.value.set(params.center.x, params.center.z);
  _roadReliefUniforms.u_roadUVHalfWidth.value = params.halfWidth;
  _roadReliefUniforms.u_roadUVOn.value = 1.0;
  return true;
};

ALand.runtime.TerrainMaterial.setWaterField = function(params){
  if(!params || !params.cascades){
    _waterFieldUniforms.u_waterFieldCascade0.value = null;
    _waterFieldUniforms.u_waterFieldCascade1.value = null;
    _waterFieldUniforms.u_waterFieldCascade2.value = null;
    for(var nc = 0; nc < 3; nc++) _field('F', 'WATER' + nc, null);
    _waterFieldUniforms.u_waterClipOn.value = 0.0;
    _waterFieldUniforms.u_waterDispFlattenBandM.value = 0.0;
    _waterFieldUniforms.u_wetOn.value = 0.0;
    _waterFieldUniforms.u_waterFieldOn.value = 0.0;
    return false;
  }
  if(!_waterFieldUniforms.u_waterFieldCenter.value){
    _waterFieldUniforms.u_waterFieldCenter.value =
      [new THREE.Vector2(), new THREE.Vector2(), new THREE.Vector2()];
  }
  if(!_waterFieldUniforms.u_waterFieldHalfWidth.value){
    _waterFieldUniforms.u_waterFieldHalfWidth.value = [1.0, 1.0, 1.0];
  }
  _waterFieldUniforms.u_waterFieldCascade0.value = params.cascades[0] || null;
  _waterFieldUniforms.u_waterFieldCascade1.value = params.cascades[1] || null;
  _waterFieldUniforms.u_waterFieldCascade2.value = params.cascades[2] || null;
  for(var wc = 0; wc < 3; wc++) _field('F', 'WATER' + wc, params.cascades[wc] || null);
  for(var i = 0; i < 3; i++){
    if(params.centers && params.centers[i]){
      _waterFieldUniforms.u_waterFieldCenter.value[i].set(params.centers[i].x, params.centers[i].y);
    }
    if(params.halfWidths && params.halfWidths[i] !== undefined){
      _waterFieldUniforms.u_waterFieldHalfWidth.value[i] = params.halfWidths[i];
    }
  }
  var band = +ALand.runtime.TerrainMaterial.waterDispFlattenBandM;
  _waterFieldUniforms.u_waterDispFlattenBandM.value =
    (params.cascades[0] && band > 0) ? band : 0.0;
  //Wet ground samples whichever cascade owns the fragment, so it needs all three.
  var wk = ALand.runtime.TerrainMaterial.wetness;
  var allBound = !!(params.cascades[0] && params.cascades[1] && params.cascades[2]);
  _waterFieldUniforms.u_waterFieldOn.value = allBound ? 1.0 : 0.0;
  _waterFieldUniforms.u_wetOn.value = (allBound && wk && wk.enabled) ? 1.0 : 0.0;
  if(wk){
    if(!_waterFieldUniforms.u_wetBand.value) _waterFieldUniforms.u_wetBand.value = new THREE.Vector4();
    if(!_waterFieldUniforms.u_wetLook.value) _waterFieldUniforms.u_wetLook.value = new THREE.Vector4();
    _waterFieldUniforms.u_wetBand.value.set(+wk.bankBandM, +wk.runningBandM, +wk.capillaryScale, +wk.submergeFadeM);
    _waterFieldUniforms.u_wetLook.value.set(+wk.albedoAtFullPorosity, +wk.saturation, +wk.filmRoughness, +wk.filmFlatten);
    if(!_waterFieldUniforms.u_wetDamp.value) _waterFieldUniforms.u_wetDamp.value = new THREE.Vector2();
    _waterFieldUniforms.u_wetDamp.value.set(+wk.dampReach, +wk.dampDarkness);
  }
  return true;
};

//The sibling ocean's live surf, once per frame (see u_swashMap). null clears it, and the wet
//band falls back to the still level.
//  params: {map: texture, center: {x, y} world XZ, halfWidth: m,
//           far: optional, the same for a wider, coarser map (null = none)}
ALand.runtime.TerrainMaterial.setSwashSurface = function(params){
  var U = _waterFieldUniforms;
  if(!U.u_swashFrame.value) U.u_swashFrame.value = new THREE.Vector4(0, 0, 1, 0);
  if(!U.u_swashFarFrame.value) U.u_swashFarFrame.value = new THREE.Vector4(0, 0, 1, 0);
  if(!U.u_swashLook.value) U.u_swashLook.value = new THREE.Vector4();
  var sw = ALand.runtime.TerrainMaterial.swash;
  var on = !!(params && params.map && sw && sw.enabled);
  U.u_swashMap.value = on ? params.map : null;
  _field('F', 'SWASH', U.u_swashMap.value);
  if(on) U.u_swashFrame.value.set(params.center.x, params.center.y, params.halfWidth, 1.0);
  else U.u_swashFrame.value.w = 0.0;
  var far = on && params.far && params.far.map && sw.far !== false ? params.far : null;
  U.u_swashFarMap.value = far ? far.map : null;
  _field('F', 'SWASH_FAR', U.u_swashFarMap.value);
  if(far) U.u_swashFarFrame.value.set(far.center.x, far.center.y, far.halfWidth, 1.0);
  else U.u_swashFarFrame.value.w = 0.0;
  if(sw) U.u_swashLook.value.set(+sw.memoryWetness, +sw.memoryFilm, +sw.memoryFadeM, 0.0);
  return on;
};
//Live knobs for the surf's wetting, read on every setSwashSurface.
//  enabled        use the live surf (false = the still-level band, as before)
//  far            use the far map past the near one (false = the still-level band out there)
//  memoryWetness  how wet ground the surf has just left reads (0..1 of fully wet)
//  memoryFilm     how glossy it reads (the film drains into the sand)
//  memoryFadeM    metres under the recent high water over which it comes to full
ALand.runtime.TerrainMaterial.swash = {
  enabled: true,
  far: true,
  memoryWetness: 0.8,
  memoryFilm: 0.5,
  memoryFadeM: 0.05
};

//Live knob, read on every setWaterField (a sibling ocean calls it once per frame), so a
//console edit sticks: metres of dry bank beside flowing water over which the material
//relief fades back in. 0 = off (the relief stands under creeks as before).
ALand.runtime.TerrainMaterial.waterDispFlattenBandM = 3.0;

//Wet ground beside a sibling's water (terrain.frag alandWetState), live knobs read on every
//setWaterField like the band above. Per-material porosity and capillary rise live in
//MaterialLibrary (row 1 of paramsTex); these are the scene-wide ones.
//  bankBandM            lap band: metres of bank from the waterline that can wet at all
//  runningBandM         extra band beside running water (scaled by its flow weight)
//  capillaryScale       multiplies every material's capillary rise (how high up the bank)
//  submergeFadeM        depth over which ground goes from bank-wet to fully submerged
//  albedoAtFullPorosity albedo multiplier on fully wet sand/soil (Lekner & Dorf: ~0.5-0.6)
//  saturation           saturation gain at full porosity (wet ground reads richer)
//  filmRoughness        roughness of a standing water film
//  filmFlatten          how far a film flattens the material's detail normal (fills the pores)
//  dampReach            the damp tail: how many times the wet band's height AND width it reaches
//  dampDarkness         the damp tail's darkening, as a fraction of fully wet (never glossy)
//⚠ Starting points, not measurements: tune them in the browser on a real bank.
ALand.runtime.TerrainMaterial.wetness = {
  enabled: true,
  bankBandM: 1.5,
  runningBandM: 2.5,
  capillaryScale: 1.0,
  submergeFadeM: 0.05,
  albedoAtFullPorosity: 0.55,
  saturation: 0.35,
  filmRoughness: 0.08,
  filmFlatten: 0.6,
  dampReach: 2.5,
  dampDarkness: 0.6
};

//Turn the water-surface clip on or off without disturbing the field, returning the
//PREVIOUS state so a caller can put it back — the same shape as
//setOceanFogEnabled, and for the same kind of caller: a sibling that renders the
//world more than once per frame and wants the terrain cut only in some of those
//passes (its submerged mirror, not its main view).
//
//⚠ Refuses to arm without a field bound. A `discard` driven by an unbound sampler2D
//is not a no-op — three leaves the sampler at texture unit 0 with whatever is there,
//so the terrain would vanish in whole blotches with nothing in the log to say why.
ALand.runtime.TerrainMaterial.setWaterClipEnabled = function(on){
  var was = _waterFieldUniforms.u_waterClipOn.value > 0.5;
  var haveField = !!_waterFieldUniforms.u_waterFieldCascade0.value;
  _waterFieldUniforms.u_waterClipOn.value = (on && haveField) ? 1.0 : 0.0;
  return was;
};

//True when a-starry-sky's "advanced" atmospheric perspective has replaced the
//Three.js fog shader chunks (its FogRenderer mutates THREE.ShaderChunk and
//repurposes the fog uniforms as a data side-channel: fogColor = sun/moon
//ANGLES in radians, fogNear = moon azimuth, fogFar = -moon intensity — not a
//color and not distances). The terrain shader must NOT run standard fog math
//against those values: doing so painted the terrain with literal sun angles
//(cyan by day, magenta at night), strongest NEAR the camera because
//fogFar < fogNear inverts the smoothstep ramp.
//The per-channel magnitude correction for the captured dome. Pass null to stand it down (1,1,1).
ALand.runtime.TerrainMaterial.setEnvScale = function(rgb){
  if(!_envUniforms.u_envScale.value) _envUniforms.u_envScale.value = new THREE.Vector3(1, 1, 1);
  var v = _envUniforms.u_envScale.value;
  if(!rgb){ v.set(1, 1, 1); return false; }
  v.set(rgb[0], rgb[1], rgb[2]);
  return true;
};

//The sun's illuminance perpendicular to the beam, per channel, in lux. Pass null to hand the
//magnitude back to whatever three's directionalLights[0].color says.
ALand.runtime.TerrainMaterial.setSunLux = function(rgb){
  if(!_envUniforms.u_sunLuxRGB.value) _envUniforms.u_sunLuxRGB.value = new THREE.Vector3(0, 0, 0);
  if(!rgb){ _envUniforms.u_sunLuxOn.value = 0.0; return false; }
  _envUniforms.u_sunLuxRGB.value.set(rgb[0], rgb[1], rgb[2]);
  _envUniforms.u_sunLuxOn.value = 1.0;
  return true;
};

//WHAT THIS DRAW NEEDS FROM US: {exposure, mode} for u_offscreenTone. Split out of the hook so
//the decision can be tested without a GL context, because every branch of it is a whole-scene
//look difference that only shows up in somebody else's render target.
//
//⚠ IT DOES NOT ASK WHETHER WE ARE OFFSCREEN, and that is the fix rather than an oversight.
//An earlier cut returned mode 0 whenever `getRenderTarget() === null`, reasoning that the
//canvas needs nothing from us. True, but redundant — and it silently answered mode 0 for
//every draw, including ones measured landing in a sibling's render target, which left a-land
//terrain ungraded in a-water's underwater mirror at ~124,000 lux. Confirmed by forcing mode 2
//by hand: the glow stopped.
//
//THE SHADER ALREADY KNOWS. `#ifdef TONE_MAPPING` IS three's own screen-versus-target answer —
//that define is precisely what it flips — so terrain.frag reads this uniform only on the draws
//where three declined to help. Asking the same question a second time in JS could only ever
//agree or be wrong, and it was wrong. So this reports WHAT CURVE AND EXPOSURE THREE WOULD HAVE
//APPLIED, and lets the shader decide whether it needs the answer.
//
//mode 0 — nothing to mirror: NoToneMapping, or an exposure we cannot trust. PMREMGenerator
//    forces NoToneMapping while it captures an environment (it saves, clears and restores
//    renderer.toneMapping), so a captured dome still does not get graded twice. That fall-out
//    is why this checks the MODE — it is now the only check that matters.
//mode 1 — a plain exposure multiply, for the curves we do not transcribe (AgX, Neutral,
//    Cineon, Reinhard). Deliberately not "do nothing": a curve mismatch is a look difference,
//    while dropping the exposure is four orders of magnitude, so the wrong curve is much the
//    closer answer.
//mode 2 — the ACES fit transcribed in terrain.frag, which is what a-land scenes actually run.
//
//On a canvas draw under ACES this now returns mode 2, which the shader ignores. That is
//intended: a value the reader never looks at costs nothing, and the alternative is the gate
//that just cost us an evening.
ALand.runtime.TerrainMaterial.resolveOffscreenTone = function(renderer){
  if(!renderer) return {exposure: 1, mode: 0};
  var e = renderer.toneMappingExposure;
  if(!isFinite(e) || e <= 0) return {exposure: 1, mode: 0};
  //NOT METERING: exposure 1 means nobody has moved it, so there is nothing to pay back and
  //standing down leaves every scene that looks right today exactly as it is. This is also what
  //keeps a PMREM environment capture in an unmetered scene from being touched.
  if(Math.abs(e - 1) < 1e-6) return {exposure: 1, mode: 0};
  //NO CURVE, BUT SOMEONE IS METERING: a consumer has set NoToneMapping to capture us LINEAR and
  //will grade the result itself — a-water does this around its mirror and Snell-window targets
  //(reflection-pass.js:293, :439) and applies its own ACES on sampling. Our lux uplift still has
  //to be paid back or the capture is ~55,000x hot, but a curve here would double-grade it. So
  //exposure only, unclamped, so the highlights survive for whoever tone-maps next.
  //
  //⚠ THIS IS THE CASE THE OLD `NoToneMapping -> stand down` RULE GOT WRONG, and it cost an
  //evening: it conflated "nobody is metering" with "someone is capturing linear". The first
  //wants nothing done; the second still wants the exposure. Splitting them on the exposure
  //itself is what tells them apart.
  if(renderer.toneMapping === THREE.NoToneMapping) return {exposure: e, mode: 3};
  return {exposure: e, mode: renderer.toneMapping === THREE.ACESFilmicToneMapping ? 2 : 1};
};

//What the LAST draw resolved the offscreen tone map to: (exposure, mode), mode 0 meaning three
//handled it. The same falsifiable-from-its-own-report rule casterParams follows — a capture that
//comes back wrong should be able to say whether this fired at all.
ALand.runtime.TerrainMaterial.offscreenTone = function(){
  var t = _envUniforms.u_offscreenTone.value;
  return t ? {exposure: t.x, mode: t.y} : null;
};

//The EVSM warp constant and slope-scaled bias every patch's CASTER twin rasterizes with.
//Written once per shadow pass by TerrainSunCSM; shared by reference, so this is two writes for
//the whole world rather than two per patch. Returns false when the caster path is standing down.
ALand.runtime.TerrainMaterial.setCasterParams = function(expC, bias){
  if(!_casterUniforms.u_casterBias.value) _casterUniforms.u_casterBias.value = new THREE.Vector3(0.6, 0.01, 0);
  if(expC == null || !bias) return false;
  _casterUniforms.u_expC.value = expC;
  _casterUniforms.u_casterBias.value.set(bias.k, bias.slopeClamp, bias.constant || 0);
  return true;
};

//What the twins will actually rasterize with, for csmTune's report — the same
//falsifiable-from-its-own-report rule the cascade stats follow.
ALand.runtime.TerrainMaterial.casterParams = function(){
  var b = _casterUniforms.u_casterBias.value;
  return {expC: _casterUniforms.u_expC.value,
          k: b ? b.x : null, slopeClamp: b ? b.y : null, constant: b ? b.z : null};
};

//HOW MANY TEXTURES A PLACED LIGHT MAY STILL ADD on this device. The lit terrain binds
//SAMPLERS_USED by itself and a-starry-sky's clouds two more; every light that casts a shadow and
//every spot with a cookie adds one to EVERY lit program. Past the limit the program does not link
//and the ground disappears, so LightInstancer spends only what this returns. Infinity where the
//device has room to spare (32 on most Linux and Mac drivers; 16 on Windows, through Direct3D).
//Objects are kept at or under the same number (ObjectMaterial).
//tests/test-sampler-budget/check-shader-compiles.mjs holds SAMPLERS_USED to the linked program.
ALand.runtime.TerrainMaterial.SAMPLERS_USED = 12;
ALand.runtime.TerrainMaterial.freeTextureUnits = function(renderer){
  var max = renderer && renderer.capabilities && renderer.capabilities.maxTextures;
  if(!max || max >= 32) return Infinity;
  return Math.max(0, max - ALand.runtime.TerrainMaterial.SAMPLERS_USED -
                     (ALand.runtime.TerrainMaterial.starryWorldLighting() ? 2 : 0));
};

ALand.runtime.TerrainMaterial.starryFogActive = function(){
  return typeof THREE.ShaderChunk.fog_pars_fragment === 'string' &&
         THREE.ShaderChunk.fog_pars_fragment.indexOf('atmosphericFogMethod') !== -1;
};

//...and WHICH a-starry-sky, because the two builds hand aerial perspective over at different
//points in the pipeline and only one of them exports a function to call.
//
//  applyAerialPerspective present  — the lighting branches. In-scatter is physical radiance
//                                    in cd/m^2 and must be added in LINEAR, before the tone
//                                    map, or it saturates a display-referred value.
//  absent (a-starry-sky v1.2.0)    — fog_fragment composites AFTER the tone map, in their own
//                                    sRGB/filmic domain, and that is what every OBJECT in the
//                                    scene gets. The terrain has to match it.
//
//Probing the chunk TEXT rather than a version string is deliberate: the version tag says
//nothing about which fog implementation landed in THREE.ShaderChunk, and the chunk is what
//the shader will actually be compiled against. Calling a function the chunk does not declare
//is a link failure that takes the entire terrain down, so this cannot be a guess.
ALand.runtime.TerrainMaterial.starryAerialActive = function(){
  return typeof THREE.ShaderChunk.fog_pars_fragment === 'string' &&
         THREE.ShaderChunk.fog_pars_fragment.indexOf('applyAerialPerspective') !== -1;
};

//a-starry-sky's world lighting (its clouds' shadow on the ground), or null. Both halves have
//to be there: the uniforms to bind and the chunk the shader will #include. The chunk lands in
//the same synchronous step as the sky's fog chunks, so the recompile their scene.fog change
//triggers already sees it.
ALand.runtime.TerrainMaterial.starryWorldLighting = function(){
  var sky = window.StarrySky;
  if(!sky || !sky.worldLighting || !sky.worldLighting.uniforms) return null;
  if(typeof THREE.ShaderChunk.starry_world_lighting_pars !== 'string') return null;
  return sky.worldLighting;
};

//One string naming every decision, for customProgramCacheKey. Three.js caches programs on
//defines it knows about and never on chunk CONTENTS, so every variant this file can compile
//has to be named here or two of them collide and whichever compiled first is handed to the
//other. ObjectMaterial keys off the same function.
ALand.runtime.TerrainMaterial.starryFogVariant = function(){
  //...and whether the sky's cloud shadows are compiled in, which changes the program too.
  var clouds = ALand.runtime.TerrainMaterial.starryWorldLighting() ? '|starry-clouds' : '';
  if(!ALand.runtime.TerrainMaterial.starryFogActive()) return 'aland-std-fog' + clouds;
  return (ALand.runtime.TerrainMaterial.starryAerialActive() ? 'aland-starry-aerial'
                                                             : 'aland-starry-fog') + clouds;
};
