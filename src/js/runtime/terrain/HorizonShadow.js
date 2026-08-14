//HorizonShadow — packs HorizonBake's per-texel skyline angles into a GPU slice atlas
//and defines the sampling contract the terrain shader mirrors.
//
//WHY THIS EXISTS (the land cheat): the terrain is a static heightfield, so its sun
//visibility is a pure function of (texel, sun azimuth, sun altitude). HorizonBake
//already stores that function — K skyline angles around the compass per texel. Sun
//shadowing then costs ONE atlas lookup per fragment: shadowed iff the sun's altitude
//is below the skyline angle toward its azimuth. No cascades, no caster pass, no acne,
//and time of day changes never re-render anything (same property as skyVis). Water
//can't do this (waves move); land can. CSM (TerrainSunCSM, separate module) is only
//needed for OBJECT casters.
//
//ATLAS LAYOUT — one 2D texture, K slices in a cols×rows grid (same pattern as the SH
//probe slice atlas in ObjectMaterial: sampler3D would force GLSL3 on consumers).
//Slice k holds the w×h field of skyline angles (radians, signed — a texel high on a
//peak sees BELOW the horizontal, so negatives are real) for azimuth bin k
//(A_k = k·2π/K, 0 = North, clockwise through East — HorizonBake's convention).
//Hardware bilinear works INSIDE a slice (the shader clamps to the slice interior by
//half a texel so filtering can't bleed across neighbours); the azimuth interpolation
//between the two straddling bins is a manual mix, exactly like T.horizonAngleAt.
//
//SHADOW TEST (shader + sampleShadow below must stay in lockstep):
//  ang  = horizon angle at (worldXZ, sunAzimuth)
//  lit  = smoothstep(-soft, +soft, altitude - ang)
//soft is in radians. Physically the penumbra half-width is ~the sun's angular radius
//(0.25°) plus the azimuth-bin quantization; in practice soft ≈ 0.02–0.05 rad reads
//as a believable ridge penumbra that widens with caster distance for free (a far
//ridge's skyline angle varies slowly across ground texels; a near cliff's varies fast).

ALand.runtime = ALand.runtime || {};
ALand.runtime.terrain = ALand.runtime.terrain || {};

(function(){
  var T = ALand.runtime.terrain;
  var TWO_PI = Math.PI * 2;

  //buildAtlas({ horizon, K, kFrom, kCount, w, h }, opts)  ← HorizonBake.run output
  //  → { data: Float32Array(texW*texH), texW, texH, cols, rows, K, w, h }
  //data is single-channel (RED/float texture upstairs); row 0 = texture row 0 = slice
  //row 0's first scanline, y-up matching the bake grid (the director's height textures
  //already use this orientation — the shader's worldXZ→uv math is shared with them).
  //
  //PARTIAL BAKES. A bake carrying kFrom/kCount holds only that azimuth window (see
  //HorizonBake's range note), and its slices still belong at their GLOBAL k positions in
  //the atlas — the layout is a property of K, not of who computed which bin. Pass
  //`opts.into` (a Float32Array already sized texW*texH) to write successive shards into
  //one atlas; each writes a disjoint set of slices, so the order they land in is
  //irrelevant and the stitched result is bit-identical to one whole-compass bake.
  T.HorizonShadow = {
    buildAtlas: function(bake, opts){
      if(!bake || !bake.horizon || !(bake.K > 0)) throw new Error('HorizonShadow.buildAtlas: HorizonBake result required');
      var K = bake.K | 0, w = bake.w | 0, h = bake.h | 0, horizon = bake.horizon;
      var kFrom = (bake.kFrom | 0) || 0;
      var kCount = (bake.kCount > 0) ? (bake.kCount | 0) : K;
      var cols = Math.ceil(Math.sqrt(K)), rows = Math.ceil(K / cols);
      var texW = cols * w, texH = rows * h;
      var data = (opts && opts.into) || new Float32Array(texW * texH);
      if(data.length < texW * texH)
        throw new Error('HorizonShadow.buildAtlas: `into` is ' + data.length + ', needs ' + (texW * texH));
      for(var ki = 0; ki < kCount; ki++){
        var k = kFrom + ki;
        var ox = (k % cols) * w, oy = ((k / cols) | 0) * h;
        for(var y = 0; y < h; y++){
          var src = (y * w) * kCount + ki;    //horizon is texel-major: [idx*kCount + ki]
          var dst = (oy + y) * texW + ox;
          for(var x = 0; x < w; x++){
            data[dst + x] = horizon[src + x * kCount];
          }
        }
      }
      return { data: data, texW: texW, texH: texH, cols: cols, rows: rows, K: K, w: w, h: h };
    },

    //Reference sampler — the GLSL transcribes THIS. u,v in [0,1] across the world
    //(same uv the terrain tiles use), azimuth in radians (0=N, cw through E).
    //Bilinear inside each slice with the half-texel interior clamp, manual azimuth mix.
    sampleAngle: function(atlas, u, v, azimuthRad){
      var fb = (azimuthRad % TWO_PI) / (TWO_PI / atlas.K);
      if(fb < 0) fb += atlas.K;
      var b0 = fb | 0, b1 = b0 + 1; if(b1 >= atlas.K) b1 -= atlas.K;
      var t = fb - b0;
      return _slice(atlas, b0, u, v) * (1 - t) + _slice(atlas, b1, u, v) * t;
    },

    //Lit factor in [0,1]: 0 = fully shadowed, 1 = fully sunlit.
    sampleShadow: function(atlas, u, v, azimuthRad, altitudeRad, softRad){
      var s = (softRad != null) ? softRad : 0.03;
      var d = altitudeRad - T.HorizonShadow.sampleAngle(atlas, u, v, azimuthRad);
      if(s <= 0) return d >= 0 ? 1 : 0;
      var x = (d + s) / (2 * s);
      if(x <= 0) return 0; if(x >= 1) return 1;
      return x * x * (3 - 2 * x);           //smoothstep
    },

    //Sun azimuth/altitude from a normalized TOWARD-the-sun world vector (i.e. the
    //negated three.js directional-light direction). East = +x, North = +z? NO —
    //HorizonBake marched North as grid +y, and the terrain grid's +y row axis maps to
    //world +z, so: azimuth = atan2(East, North) = atan2(dir.x, dir.z).
    sunAngles: function(dirToSun){
      var hx = dirToSun.x, hy = dirToSun.y, hz = dirToSun.z;
      var horiz = Math.sqrt(hx * hx + hz * hz);
      var az = Math.atan2(hx, hz); if(az < 0) az += TWO_PI;
      return { azimuth: az, altitude: Math.atan2(hy, horiz) };
    }
  };

  function _slice(atlas, k, u, v){
    var w = atlas.w, h = atlas.h;
    var ox = (k % atlas.cols) * w, oy = ((k / atlas.cols) | 0) * h;
    //Map u,v onto the slice's texel grid, clamped half a texel inside the borders so
    //the bilinear footprint never crosses into a neighbouring slice.
    var fx = u * w - 0.5, fy = v * h - 0.5;
    if(fx < 0) fx = 0; else if(fx > w - 1) fx = w - 1;
    if(fy < 0) fy = 0; else if(fy > h - 1) fy = h - 1;
    var x0 = fx | 0, y0 = fy | 0;
    var x1 = x0 < w - 1 ? x0 + 1 : x0, y1 = y0 < h - 1 ? y0 + 1 : y0;
    var tx = fx - x0, ty = fy - y0;
    var W = atlas.texW, d = atlas.data;
    var a = d[(oy + y0) * W + ox + x0], b = d[(oy + y0) * W + ox + x1];
    var c = d[(oy + y1) * W + ox + x0], e = d[(oy + y1) * W + ox + x1];
    return (a * (1 - tx) + b * tx) * (1 - ty) + (c * (1 - tx) + e * tx) * ty;
  }
})();

if(typeof exports !== 'undefined'){
  module.exports = ALand.runtime.terrain.HorizonShadow;
}
