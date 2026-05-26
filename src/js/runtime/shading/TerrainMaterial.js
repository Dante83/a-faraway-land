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

  this.uniforms = {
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

    //Splatmap + per-material DataArrayTextures (set by director once loaded).
    u_splatmap:           {value: null},
    u_albedoArray:        {value: null},
    u_normalArray:        {value: null},
    u_ormArray:           {value: null},

    //Splatmap channel → array layer index. -1 = unused channel.
    u_layerR: {value: -1},
    u_layerG: {value: -1},
    u_layerB: {value: -1},
    u_layerA: {value: -1},

    //World-space material UV scale. 1/16 = texture repeats every 16 units.
    //Phase D.2 promotes to a per-layer array.
    u_materialUVScale:    {value: 1.0 / 16.0},

    //Lighting (full PBR BRDF deferred to D.2).
    u_lightDir:           {value: new THREE.Vector3(0.3, -1.0, 0.2).normalize()},
    u_lightColor:         {value: new THREE.Color(1.0, 0.97, 0.9)},
    u_ambient:            {value: new THREE.Color(0.3, 0.32, 0.38)},

    //Used when no splatmap or no materials are bound yet (initial frames).
    u_fallbackColor:      {value: new THREE.Color(0.45, 0.55, 0.4)}
  };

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
    glslVersion: THREE.GLSL3   //needed for sampler2DArray + in/out keywords
  });
};
