//LightTileExport — slice the LightBake surface field into the terrain's light tiles.
//
//Two RGBA payloads per tile, both edge-aligned and box-filtered per lod exactly like
//WaterTileExport (LOD-coherence v2: every lod samples THE SAME solve-resolution float
//field with a footprint matched to its texel spacing, so coarse tiles agree with fine
//ones and shared edge texels of neighbouring tiles are identical by construction):
//
//  light    R = ambient occlusion        (contact shadow: 1 = open, 0 = buried)
//           G = bent normal X            (signed, ×0.5+0.5)
//           B = bent normal Z            (signed, ×0.5+0.5)
//           A = sky visibility           (how much of the dome this texel sees)
//         → modulates the REAL-TIME sky/ambient term, so it stays valid at every hour.
//           A missing tile means "fully open": ao 1, bent = up, skyVis 1.
//
//  lightgi  RGB = baked irradiance, sqrt-encoded over `irradianceRange` lux
//           A   = 255 (reserved)
//         → the light the runtime CANNOT produce: shadowed direct from static area/GI
//           sources, plus the bounce every static light throws. Added to the shader's
//           direct term, not multiplied — it is irradiance, not a mask.
//
//WHY SQRT ENCODING. Irradiance is long-tailed: a lamp's pool of light is a few hundred
//lux at the centre and hundredths of a lux at its edge, and the EYE cares about that dim
//tail (it is the whole gradient of the falloff). A linear byte would quantise the tail to
//nothing and spend all 256 steps on the hotspot. sqrt puts the resolution where the
//perceptual work happens, the same trick WaterTileExport plays with depth at the
//shoreline. The shader squares it back on read; `irradianceRange` rides in map.json so
//the decode always matches the bake that wrote it.
//
//EMPTY TILES ARE OMITTED. buildTile returns null when a footprint has no baked light AND
//no occlusion worth storing (open flat ground under no lamps) — the common case on a big
//map, and a missing tile costs the runtime nothing.
//
//PURE COMPUTE: typed arrays in/out, no canvas — PNG encoding is the caller's job.

ALand.runtime = ALand.runtime || {};
ALand.runtime.terrain = ALand.runtime.terrain || {};

(function(){
  var T = ALand.runtime.terrain;

  var E = {
    //Irradiance (lx) → sqrt-encoded byte over range. 0 stays exactly 0 (unlit).
    irrByte: function(lx, range){
      if(!(lx > 0)) return 0;
      var t = Math.sqrt(Math.min(1, lx / range));
      var b = Math.round(t * 255);
      return b < 1 ? 1 : b;                    //any real light must survive the encoding
    },
    irrFromByte: function(b, range){
      var t = b / 255;
      return t * t * range;
    },
    //Signed unit component → byte (bent normal XZ).
    sn8: function(v){ return Math.round((Math.max(-1, Math.min(1, v)) * 0.5 + 0.5) * 255); },
    snFromByte: function(b){ return (b / 255) * 2 - 1; }
  };

  //Box/bilinear hybrid over the surface field — the WaterTileExport._sample contract.
  //Cell i is centred at (i+0.5)/n·world. When the texel footprint spans at least a cell we
  //box-average (a coarse lod is the fine lod's honest average); finer than a cell we
  //bilerp. That single rule is what makes lod N and lod N+1 agree.
  var _S = {irrR: 0, irrG: 0, irrB: 0, ao: 0, bentX: 0, bentZ: 0, skyVis: 0};
  function _sample(S, wx, wz, halfX, halfZ){
    var n = S.n, worldX = S.worldX, worldZ = S.worldZ;
    var cellX = worldX / n, cellZ = worldZ / n;
    var k;
    for(k in _S) _S[k] = 0;

    if(halfX >= cellX * 0.5 || halfZ >= cellZ * 0.5){
      //Box filter over every cell the texel footprint touches.
      var x0 = Math.max(0, Math.floor((wx - halfX) / worldX * n));
      var x1 = Math.min(n - 1, Math.floor((wx + halfX) / worldX * n));
      var z0 = Math.max(0, Math.floor((wz - halfZ) / worldZ * n));
      var z1 = Math.min(n - 1, Math.floor((wz + halfZ) / worldZ * n));
      var count = 0;
      for(var iz = z0; iz <= z1; iz++) for(var ix = x0; ix <= x1; ix++){
        var i = iz * n + ix;
        _S.irrR += S.irrR[i]; _S.irrG += S.irrG[i]; _S.irrB += S.irrB[i];
        _S.ao += S.ao[i]; _S.bentX += S.bentX[i]; _S.bentZ += S.bentZ[i];
        _S.skyVis += S.skyVis[i];
        count++;
      }
      if(count > 0) for(k in _S) _S[k] /= count;
      return _S;
    }

    //Bilinear on cell centres.
    var fx = wx / worldX * n - 0.5, fz = wz / worldZ * n - 0.5;
    fx = Math.max(0, Math.min(n - 1, fx));
    fz = Math.max(0, Math.min(n - 1, fz));
    var ax = fx | 0, az = fz | 0;
    var bx = ax < n - 1 ? ax + 1 : ax, bz = az < n - 1 ? az + 1 : az;
    var tx = fx - ax, tz = fz - az;
    var idx = [az * n + ax, az * n + bx, bz * n + ax, bz * n + bx];
    var wt  = [(1 - tx) * (1 - tz), tx * (1 - tz), (1 - tx) * tz, tx * tz];
    for(var j = 0; j < 4; j++){
      var ii = idx[j], w = wt[j];
      _S.irrR += S.irrR[ii] * w; _S.irrG += S.irrG[ii] * w; _S.irrB += S.irrB[ii] * w;
      _S.ao += S.ao[ii] * w; _S.bentX += S.bentX[ii] * w; _S.bentZ += S.bentZ[ii] * w;
      _S.skyVis += S.skyVis[ii] * w;
    }
    return _S;
  }

  T.LightTileExport = {
    encode: E,

    //A tile is worth writing when SOMETHING in it is not the default open-and-unlit state.
    MIN_IRRADIANCE: 0.01,      //lx — below this a texel is simply unlit
    MIN_OCCLUSION:  0.02,      //1−ao / 1−skyVis below this is not worth a tile

    //Build one tile's two RGBA payloads, or null when its footprint is open and unlit.
    //  surface — LightBake.run().surface
    //  opts    — { texels, tileMinX, tileMinZ, tileSpan, irradianceRange? }
    buildTile: function(surface, opts){
      var t = opts.texels | 0;
      var span = +opts.tileSpan, minX = +opts.tileMinX, minZ = +opts.tileMinZ;
      var range = +opts.irradianceRange || surface.irradianceRange || 64;
      var step = span / (t - 1);                 //edge-aligned: texel 0 sits ON the min edge
      var half = step * 0.5;

      var light = new Uint8ClampedArray(4 * t * t);
      var gi    = new Uint8ClampedArray(4 * t * t);
      var interesting = 0;

      for(var ty = 0; ty < t; ty++){
        var wz = minZ + ty * step;
        for(var tx = 0; tx < t; tx++){
          var wx = minX + tx * step;
          var o = 4 * (ty * t + tx);
          var s = _sample(surface, wx, wz, half, half);

          light[o]     = Math.round(Math.max(0, Math.min(1, s.ao)) * 255);
          light[o + 1] = E.sn8(s.bentX);
          light[o + 2] = E.sn8(s.bentZ);
          light[o + 3] = Math.round(Math.max(0, Math.min(1, s.skyVis)) * 255);

          gi[o]     = E.irrByte(s.irrR, range);
          gi[o + 1] = E.irrByte(s.irrG, range);
          gi[o + 2] = E.irrByte(s.irrB, range);
          gi[o + 3] = 255;

          if(s.irrR > this.MIN_IRRADIANCE || s.irrG > this.MIN_IRRADIANCE || s.irrB > this.MIN_IRRADIANCE ||
             (1 - s.ao) > this.MIN_OCCLUSION || (1 - s.skyVis) > this.MIN_OCCLUSION) interesting++;
        }
      }
      if(!interesting) return null;
      return {light: light, gi: gi, texels: interesting, irradianceRange: range};
    },

    //Same job enumeration as the water/height stacks, so the three pyramids line up.
    tileJobs: function(worldX, worldZ, tileSize, maxLod){
      return T.WaterTileExport
        ? T.WaterTileExport.tileJobs(worldX, worldZ, tileSize, maxLod)
        : _jobs(worldX, worldZ, tileSize, maxLod);
    }
  };

  //Standalone fallback (Node tests load this file without the water exporter).
  function _jobs(worldX, worldZ, tileSize, maxLod){
    var jobs = [];
    for(var lod = 0; lod <= maxLod; lod++){
      var span = tileSize * Math.pow(2, lod);
      var nx = Math.max(1, Math.ceil(worldX / span));
      var ny = Math.max(1, Math.ceil(worldZ / span));
      for(var y = 0; y < ny; y++) for(var x = 0; x < nx; x++){
        jobs.push({lod: lod, x: x, y: y, minX: x * span, minZ: y * span, span: span});
      }
    }
    return jobs;
  }

  if(typeof module !== 'undefined' && module.exports) module.exports = T.LightTileExport;
})();
