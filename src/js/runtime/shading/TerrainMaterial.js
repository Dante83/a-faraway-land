//TerrainMaterial wraps a THREE.ShaderMaterial built from the inline shaders
//in shading/shaders.js. Each CDLODPatch instance gets its own material so it
//can have per-patch uniforms (origin, size, heightmap texture, etc.).
//
//If a MaterialExtensions registry is passed in opts, registered chunks are
//spliced into the shader's "// @inject:foo" lines at construction time.

ALand.runtime = ALand.runtime || {};

ALand.runtime.TerrainMaterial = function(opts){
  opts = opts || {};

  this.uniforms = {
    u_patchOrigin:        {value: new THREE.Vector2(0, 0)},
    u_patchSize:          {value: 256},
    u_heightmap:          {value: null},
    u_heightmapTexelSize: {value: 1 / 256},
    u_verticalOffset:     {value: 0},
    u_verticalScale:      {value: 64},
    //Skirt depth: how far below their natural height the perimeter skirt
    //verts hang. Needs to be large enough to swallow any visible gap from
    //float-precision drift, future LOD-transition pops, etc. 20 world units
    //is plenty for the test world (verticalRange=64); tune per-world later.
    u_skirtDepth:         {value: 20.0},
    u_lightDir:           {value: new THREE.Vector3(0.3, -1.0, 0.2).normalize()},
    u_lightColor:         {value: new THREE.Color(1.0, 0.97, 0.9)},
    u_ambient:            {value: new THREE.Color(0.3, 0.32, 0.38)},
    u_baseColor:          {value: new THREE.Color(0.45, 0.55, 0.4)}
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
    side: THREE.FrontSide
  });
};
