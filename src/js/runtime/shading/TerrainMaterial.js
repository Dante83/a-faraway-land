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
      //Per-patch heightmap + bounds.
      u_patchOrigin:        {value: new THREE.Vector2(0, 0)},
      u_patchSize:          {value: 256},
      u_heightmap:          {value: null},
      u_heightmapTexelSize: {value: 1 / 256},
      u_verticalOffset:     {value: 0},
      u_verticalScale:      {value: 64},
      u_skirtDepth:         {value: 20.0},

      //CDLOD morph (defaults: morph never triggers — very large distances).
      u_morphStart:         {value: 1e9},
      u_morphEnd:           {value: 1e9 + 1.0},
      u_patchResolution:    {value: ALand.runtime.PATCH_RESOLUTION},
      u_cameraPos:          {value: new THREE.Vector3()},

      //Parent-LOD heightmap, used during the morph zone so height + lighting
      //transition smoothly to what the parent patch will render. Director binds
      //self as the parent fallback when no parent tile is cached, which makes
      //the mix(thisHeight, parentHeight, morphT) collapse to a no-op.
      u_parentHeightmap:    {value: null},
      u_parentOrigin:       {value: new THREE.Vector2(0, 0)},
      u_parentSize:         {value: 256},

      //Splatmap + per-material DataArrayTextures (set by director once loaded).
      u_splatmap:           {value: null},
      u_albedoArray:        {value: null},
      u_normalArray:        {value: null},
      u_ormArray:           {value: null},
      u_heightArray:        {value: null},

      //Splatmap channel → array layer index. -1 = unused channel.
      u_layerR: {value: -1},
      u_layerG: {value: -1},
      u_layerB: {value: -1},
      u_layerA: {value: -1},

      //Per-channel material UV scale, one slot per splatmap channel R/G/B/A.
      //Each entry = 1.0 / tiling (i.e. world units per texture repeat). Director
      //fills this in from MaterialLibrary.tiling once materials load; default
      //(1/16) is the previous global value so unbound channels still look sane.
      u_layerTiling:        {value: new THREE.Vector4(1/16, 1/16, 1/16, 1/16)},

      //Per-material vertex displacement scale (world units at h=1.0).
      //Director sets this per patch — non-zero on LOD 0 only, because
      //higher LODs have vertex spacing too coarse for material-scale
      //displacement to be visible. Default 0 = no displacement.
      u_displacementScale:  {value: 0.0},

      //Distance over which material normal detail fades to flat. Tuned for the
      //test world; raise both with bigger material textures or larger worlds.
      u_detailFadeStart:    {value: 80.0},
      u_detailFadeEnd:      {value: 300.0},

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
};
