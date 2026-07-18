//NavmeshTileExport — slice the NavmeshBake traction field into per-tile RGBA payloads.
//
//One payload per tile, edge-aligned and box-filtered per lod exactly like Water/Light
//tiles (LOD-coherence v2: every lod samples THE SAME bake-resolution field with a
//footprint matched to its texel spacing):
//
//  navmesh  R = traction              (linear byte: 1 = full grip, 0 = none)
//           G = slide magnitude       (linear byte over [0,1] g; 0 = rests)
//           B = sink depth            (sqrt-encoded over `maxSinkM` — resolution at
//                                      footprint depths, the water-depth trick)
//           A = zone | flags          (bits 0-2 zone enum: walk/wade/swim/blocked/
//                                      deepsink; bits 3-6 flags: painted/path/stairs/
//                                      deckAbove — NavmeshBake.ZONE / .FLAG)
//
//SCALARS AVERAGE, ENUMS VOTE. Traction/slide/sink box-average per the coherence rule;
//the zone byte is a MAJORITY VOTE over the footprint (ties → the cell nearest the texel
//centre) and flags OR together — a coarse texel over a stair run still says "stairs",
//and an enum is never blended into a meaningless in-between.
//
//DEFAULT TILES ARE OMITTED: buildTile returns null when every texel is plain open
//ground (full traction, no slide, no sink, WALK, no flags). A MISSING TILE IS NEVER
//"UNKNOWN": the runtime derives the same values live from getNormalAt slope +
//getMovementAt friction through the same movement.js laws — one law, two data sources.
//
//PURE COMPUTE: typed arrays in/out, no canvas — PNG encoding is the caller's job (and
//MUST be the byte-exact writer: A carries data, canvas premultiply corrupts it).

ALand.runtime = ALand.runtime || {};
ALand.runtime.terrain = ALand.runtime.terrain || {};

(function(){
  var T = ALand.runtime.terrain;

  var E = {
    //Sink depth (m) → sqrt-encoded byte over maxSinkM; 0 stays exactly 0 (rigid ground).
    sinkByte: function(sinkM, maxSinkM){
      if(!(sinkM > 0)) return 0;
      var t = Math.sqrt(Math.min(1, sinkM / maxSinkM));
      var b = Math.round(t * 255);
      return b < 1 ? 1 : b;                    //any real softness must survive encoding
    },
    sinkFromByte: function(b, maxSinkM){
      var t = b / 255;
      return t * t * maxSinkM;
    },
    zoneFromByte: function(b){ return b & 7; },
    flagsFromByte: function(b){ return b & 0xF8; }
  };

  var _S = { traction: 0, slideMag: 0, sinkM: 0, zone: 0, flags: 0 };
  function _sample(F, wx, wz, halfX, halfZ){
    var n = F.n, worldX = F.worldX, worldZ = F.worldZ;
    var cellX = worldX / n, cellZ = worldZ / n;
    _S.traction = 0; _S.slideMag = 0; _S.sinkM = 0; _S.zone = 0; _S.flags = 0;

    if(halfX >= cellX * 0.5 || halfZ >= cellZ * 0.5){
      var x0 = Math.max(0, Math.floor((wx - halfX) / worldX * n));
      var x1 = Math.min(n - 1, Math.floor((wx + halfX) / worldX * n));
      var z0 = Math.max(0, Math.floor((wz - halfZ) / worldZ * n));
      var z1 = Math.min(n - 1, Math.floor((wz + halfZ) / worldZ * n));
      var count = 0, votes = [0, 0, 0, 0, 0];
      for(var iz = z0; iz <= z1; iz++) for(var ix = x0; ix <= x1; ix++){
        var i = iz * n + ix;
        _S.traction += F.traction[i]; _S.slideMag += F.slideMag[i]; _S.sinkM += F.sinkM[i];
        votes[F.zone[i]]++;
        _S.flags |= F.flags[i];
        count++;
      }
      if(count > 0){ _S.traction /= count; _S.slideMag /= count; _S.sinkM /= count; }
      //Majority zone; ties → the cell nearest the texel centre (deterministic).
      var cx = Math.max(0, Math.min(n - 1, Math.round(wx / worldX * n - 0.5)));
      var cz = Math.max(0, Math.min(n - 1, Math.round(wz / worldZ * n - 0.5)));
      var centerZone = F.zone[cz * n + cx];
      var best = centerZone, bestV = votes[centerZone];
      for(var zi = 0; zi < 5; zi++) if(votes[zi] > bestV){ best = zi; bestV = votes[zi]; }
      _S.zone = best;
      return _S;
    }

    //Bilinear for the scalars; zone/flags from the nearest cell (enums never blend).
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
      _S.traction += F.traction[ii] * w; _S.slideMag += F.slideMag[ii] * w; _S.sinkM += F.sinkM[ii] * w;
    }
    var ni = (Math.round(fz) * n) + Math.round(fx);
    _S.zone = F.zone[ni]; _S.flags = F.flags[ni];
    return _S;
  }

  T.NavmeshTileExport = {
    encode: E,

    //Default maxSinkM for the sqrt companding — rides in navmesh.json so decode always
    //matches. 2 m keeps cm resolution at footprint depths.
    DEFAULT_MAX_SINK_M: 2.0,

    //A texel is "interesting" when it differs from plain open ground by at least these.
    MIN_TRACTION_LOSS: 5 / 255,
    MIN_SLIDE: 2 / 255,
    MIN_SINK: 0.005,

    //Build one tile's RGBA payload, or null when its footprint is default open ground.
    //  field — NavmeshBake.run() result
    //  opts  — { texels, tileMinX, tileMinZ, tileSpan, maxSinkM? }
    buildTile: function(field, opts){
      var t = opts.texels | 0;
      var span = +opts.tileSpan, minX = +opts.tileMinX, minZ = +opts.tileMinZ;
      var maxSink = +opts.maxSinkM || this.DEFAULT_MAX_SINK_M;
      var step = span / (t - 1);                 //edge-aligned: texel 0 ON the min edge
      var half = step * 0.5;

      var out = new Uint8ClampedArray(4 * t * t);
      var interesting = 0;

      for(var ty = 0; ty < t; ty++){
        var wz = minZ + ty * step;
        for(var tx = 0; tx < t; tx++){
          var wx = minX + tx * step;
          var o = 4 * (ty * t + tx);
          var s = _sample(field, wx, wz, half, half);

          out[o]     = Math.round(Math.max(0, Math.min(1, s.traction)) * 255);
          out[o + 1] = Math.round(Math.max(0, Math.min(1, s.slideMag)) * 255);
          out[o + 2] = E.sinkByte(s.sinkM, maxSink);
          out[o + 3] = (s.zone & 7) | (s.flags & 0xF8);

          if(s.zone !== 0 || (s.flags & 0xF8) !== 0 ||
             (1 - s.traction) > this.MIN_TRACTION_LOSS ||
             s.slideMag > this.MIN_SLIDE || s.sinkM > this.MIN_SINK) interesting++;
        }
      }
      if(!interesting) return null;
      return { navmesh: out, texels: interesting, maxSinkM: maxSink };
    },

    //Same job enumeration as the water/light/height stacks, so the pyramids line up.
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

  if(typeof module !== 'undefined' && module.exports) module.exports = T.NavmeshTileExport;
})();
