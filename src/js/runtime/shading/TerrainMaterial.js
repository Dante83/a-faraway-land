//TerrainMaterial wraps a THREE.ShaderMaterial built from the GLSL3 shaders
//in shading/shaders.js. Each CDLODPatch instance gets its own material so it
//can hold per-patch heightmap/splatmap textures and per-LOD morph distances.
//
//Per-director state (material DataArrayTextures, splatmap channel → layer
//mapping, camera position) is uniform-updated by the director rather than
//set at construct time, since materials load asynchronously.

ALand.runtime = ALand.runtime || {};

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

      u_heightmap:          {value: null},
      u_heightmapTexelSize: {value: 1 / 256},
      u_verticalOffset:     {value: 0},
      u_verticalScale:      {value: 64},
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
      u_parentHeightmap:    {value: null},
      u_parentOrigin:       {value: new THREE.Vector2(0, 0)},
      u_parentSize:         {value: 256},

      //Second morph stage (vertex only): grandparent tile + the PARENT lod's
      //morph band. Covers over-refined children — a split creates all four
      //children at the finer lod, so a far child can sit two bands out; stage
      //2 keeps collapsing it exactly like a true parent-lod patch would morph
      //at the same distance. Defaults disable the stage (self-fallback).
      u_morphStart2:        {value: 1e9},
      u_morphEnd2:          {value: 1e9 + 1.0},
      u_grandHeightmap:     {value: null},
      u_grandOrigin:        {value: new THREE.Vector2(0, 0)},
      u_grandSize:          {value: 256},
      u_grandDisplacementScale: {value: 0.0},

      //--- baked lighting (LightBake round 2; null until a bake exists) ---------
      //u_lightTex   R=AO, G/B=bent normal XZ, A=sky visibility → these OCCLUDE the
      //             real-time sky/ambient term, so they stay correct at every hour of
      //             the day and a time-of-day change never needs a re-bake.
      //u_lightGI    RGB=baked irradiance (sqrt-encoded over u_lightRange lux): the
      //             shadowed direct from static area/GI sources plus everyone's bounce —
      //             the light three.js cannot produce at runtime. ADDED, not multiplied.
      //Both are world-space: uv = (worldXZ - u_lightOrigin) / u_lightExtent.
      u_lightTex:           {value: null},
      u_lightGI:            {value: null},
      u_lightOrigin:        {value: new THREE.Vector2(0, 0)},
      u_lightExtent:        {value: new THREE.Vector2(1, 1)},
      u_lightRange:         {value: 64.0},
      //0 = no bake (shader takes the unlit path, zero cost), 1 = bake live.
      u_lightBake:          {value: 0.0},

      //--- body impressions (ImpressionField; null until an avatar walks) -------
      //A small world-space R32F depth window following the avatar: footprints/seat
      //prints SUBTRACT from the displaced surface (vertex) and shade the dent (frag).
      //u_impressionOn stays 0 until the field is live AND the shader regen that carries
      //the sampling code has landed — the uniforms are harmless to older shaders.
      u_impressionTex:      {value: null},
      u_impressionOrigin:   {value: new THREE.Vector2(0, 0)},
      u_impressionExtent:   {value: new THREE.Vector2(1, 1)},
      u_impressionOn:       {value: 0.0},

      //--- ambience bed regions (editor overlay; null outside the editor) -------
      //The painted soundscape map, composited by this material so it tracks the DISPLACED,
      //CDLOD-morphed surface exactly — a separate draped mesh cannot, because that surface
      //only exists in the vertex shader. 0 = off, 1 = composite over, 2 = replace with a
      //neutral soundscape map view. Like u_impression* above, harmless to a pre-regen
      //shader: the editor writes them only when it finds them.
      u_bedTex:             {value: null},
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
      u_csmMap0:            {value: null},
      u_csmMap1:            {value: null},
      u_csmMap2:            {value: null},
      u_csmMat0:            {value: new THREE.Matrix4()},
      u_csmMat1:            {value: new THREE.Matrix4()},
      u_csmMat2:            {value: new THREE.Matrix4()},
      u_csmSize:            {value: new THREE.Vector3(2048, 2048, 2048)},
      //(expC, minVariance, lightBleedReduction, fadeFraction) — see core/csm.DEFAULTS.
      u_csmParams:          {value: new THREE.Vector4(5.0, 1e-4, 0.2, 0.2)},
      u_csmBlur:            {value: 9.0},
      u_csmOn:              {value: 0.0},

      //Splat WEIGHT tiles (set by director once loaded). Eight normalized weights
      //per texel: slots 0-3 in u_splatmap's RGBA, slots 4-7 in u_splatmap2's.
      //Parent splat rides along so material weights morph with heights and
      //normals across the morph zone (shares u_parentOrigin/u_parentSize).
      u_splatmap:           {value: null},
      u_parentSplatmap:     {value: null},
      u_splatmap2:          {value: null},
      u_parentSplatmap2:    {value: null},
      //Splat INDEX tiles — the material id each weight slot refers to, per texel.
      //255 = empty slot. This is what lifts the old eight-materials-per-MAP ceiling
      //to eight-per-TEXEL: the id is the DataArrayTexture layer directly. Sampled
      //with texelFetch (never filtered — a lerped id is an unrelated material), so
      //the shader reconstructs bilinear by merging the 2x2 neighbourhood BY ID.
      u_splatIdx:           {value: null},
      u_parentSplatIdx:     {value: null},
      u_splatIdx2:          {value: null},
      u_parentSplatIdx2:    {value: null},
      u_albedoArray:        {value: null},
      u_normalArray:        {value: null},
      u_ormArray:           {value: null},
      u_heightArray:        {value: null},

      //Per-material parameter table (MaterialLibrary.paramsTex), N x 2 RGBA32F, read as
      //texelFetch(u_matParams, ivec2(id, row), 0):
      //  row 0: r = 1/tiling  g = heightBlend strength  b = displacementScale (m)  a = hasHeight
      //  row 1: r = heightLo  g = height gain 1/(hi-lo)  — the measured span of this
      //         material's height map, which the height blend normalizes by so a narrow
      //         map competes on the same scale as a full-range one.
      //A texture rather than uniform arrays because the library grows at runtime and a
      //statically-sized array would force a shader recompile on every material import.
      u_matParams:          {value: null},
      //Number of valid rows in u_matParams. Any slot id >= this is treated as empty,
      //which is what makes a stale/baked splat referencing a deleted material harmless.
      u_materialCount:      {value: 0},

      //Per-material vertex displacement scale (world units at h=1.0).
      //Director enables it only on nodes whose vertex spacing resolves
      //material-scale features. The parent node's scale rides along so the
      //morph zone blends displacement toward the parent's amplitude instead
      //of always fading to zero. Defaults 0 = no displacement.
      u_displacementScale:        {value: 0.0},
      u_parentDisplacementScale:  {value: 0.0},

      //Distance over which material normal detail fades to flat. Tuned for the
      //test world; raise both with bigger material textures or larger worlds.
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

  var vertexSrc = ALand.runtime.shaders.terrainVert;
  var fragmentSrc = ALand.runtime.shaders.terrainFrag;

  if(opts.materialExtensions){
    vertexSrc = opts.materialExtensions.applyTo(vertexSrc);
    fragmentSrc = opts.materialExtensions.applyTo(fragmentSrc);
  }

  this.material = new THREE.ShaderMaterial({
    uniforms: this.uniforms,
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
  };
  this.material.customProgramCacheKey = function(){
    return ALand.runtime.TerrainMaterial.starryFogActive() ? 'aland-starry-fog' : 'aland-std-fog';
  };
};

//True when a-starry-sky's "advanced" atmospheric perspective has replaced the
//Three.js fog shader chunks (its FogRenderer mutates THREE.ShaderChunk and
//repurposes the fog uniforms as a data side-channel: fogColor = sun/moon
//ANGLES in radians, fogNear = moon azimuth, fogFar = -moon intensity — not a
//color and not distances). The terrain shader must NOT run standard fog math
//against those values: doing so painted the terrain with literal sun angles
//(cyan by day, magenta at night), strongest NEAR the camera because
//fogFar < fogNear inverts the smoothstep ramp.
ALand.runtime.TerrainMaterial.starryFogActive = function(){
  return typeof THREE.ShaderChunk.fog_pars_fragment === 'string' &&
         THREE.ShaderChunk.fog_pars_fragment.indexOf('atmosphericFogMethod') !== -1;
};
