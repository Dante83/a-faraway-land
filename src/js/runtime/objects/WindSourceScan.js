//runtime/objects/WindSourceScan — what is standing around the listener, and what the ground
//under it is painted as.
//
//The bridge between the world (which a-land owns) and the aggregation rules (core/wind-voices,
//which are pure). This file knows about the instancer and the splat; wind-voices knows about
//neither. Nothing here knows about echo.
//
//TWO SCANS, ON DIFFERENT CLOCKS, because they cost different things:
//
//  objects  a numeric sweep of every asset's cached bounding-sphere array. Cheap per instance
//           and enormous in count (greenfield: 32,804), so it runs on a MOVEMENT gate — the
//           answer only changes when the listener goes somewhere.
//  ground   sixteen getMaterialMaskAt calls on a ring of azimuths. Each is a tile read, so
//           this runs on a slow timer instead, and the result is held between ticks.
//
//⚠ THE SPHERE ARRAY IS IN ORIGIN SPACE, not world space — ObjectInstancer keeps its instances
//relative to a group origin so a 4 km world does not lose float precision at its far corner.
//Reading `sph` as if it were world coordinates puts every source at an offset that is zero at
//the origin and grows with distance, which looks correct exactly where you would test it.

ALand.runtime = ALand.runtime || {};

(function(){

  var WSS = {};

  //Azimuth ring for the painted ground. Two radii: one under your feet and one out at the
  //edge of "nearby", so walking from grass onto sand crosses a boundary you can hear rather
  //than stepping through a hard switch.
  WSS.GROUND_RADII_M = [4, 22];

  //How often the ground ring is re-read, in seconds. A tile read is not free and the ground
  //does not move; 0.25 s is four times faster than anyone walks out of a material.
  WSS.GROUND_PERIOD_S = 0.25;

  //How far the listener must move before the object sweep re-runs. The instancer uses the
  //same idea for its LOD rebin and for the same reason.
  WSS.RESCAN_M = 2.0;

  //Resolve an asset's wind class ONCE per entry and cache it on the entry. windVoiceOf reads
  //config and may warn; doing it per instance would do that thirty thousand times a scan.
  function classOf(entry){
    if(entry._windVoiceCls !== undefined) return entry._windVoiceCls;
    var cfg = entry.assetRef && entry.assetRef.config;
    var OL = ALand.runtime.ObjectLibrary;
    return (entry._windVoiceCls = (OL && OL.windVoiceOf) ? OL.windVoiceOf(cfg) : null);
  }

  //`director` is a TerrainDirector. Returns an object with update(listener, opts) -> candidates.
  WSS.create = function(director){
    var self = {};
    var cands = [];
    var ground = [];
    var lastX = Infinity, lastZ = Infinity, groundT = 1e9;
    //Stable per-instance ids WITHOUT building a string per instance. `nearNow[c.id]` is a map
    //read, and a string key there measured sixty times the cost of the arithmetic around it —
    //see core/wind-voices' note. A number keeps the map fast and keeps the scan allocation-free
    //for the ~99.9% of instances that never become a near voice.
    var idBase = {}, nextBase = 1;

    function baseFor(assetId, n){
      var b = idBase[assetId];
      if(b === undefined){ b = idBase[assetId] = nextBase; nextBase += Math.max(n, 1) + 1; }
      return b;
    }

    //--- objects ---------------------------------------------------------------------------
    self.scanObjects = function(lx, lz, radiusM, force){
      var dx = lx - lastX, dz = lz - lastZ;
      if(!force && (dx * dx + dz * dz) < WSS.RESCAN_M * WSS.RESCAN_M) return cands;
      lastX = lx; lastZ = lz;

      cands.length = 0;
      var inst = director && director._objectInstancer;
      var by = inst && inst._byAsset;
      if(!by) return cands;
      //The group origin. Before the instancer's first frustum update there is none, and the
      //spheres are then already world-space — _toOriginSpace documents that no-op.
      var g = inst._groupPos, gx = g ? g.x : 0, gy = g ? g.y : 0, gz = g ? g.z : 0;
      var R2 = radiusM * radiusM;

      for(var id in by){
        if(!by.hasOwnProperty(id)) continue;
        var e = by[id];
        var cls = classOf(e);
        if(!cls) continue;                       //does not sway, or authored windVoice:'none'
        var sph = e.sph, hgt = e.hgt;
        if(!sph || !hgt) continue;
        //`insts` can run ahead of the transforms while an asset is still being built; the
        //instancer's own binning takes the same min, and reading past it gives zeros — which
        //would put a phantom source at the world origin.
        var n = Math.min(e.insts ? e.insts.length : 0, e._xfSrc ? e._xfSrc.length : 0);
        if(n > hgt.length) n = hgt.length;
        var base = baseFor(id, n);
        for(var i = 0; i < n; i++){
          var o = i * 4;
          var wx = sph[o] + gx, wz = sph[o + 2] + gz;
          var ddx = wx - lx, ddz = wz - lz;
          if(ddx * ddx + ddz * ddz > R2) continue;
          cands.push({ id: base + i, cls: cls, x: wx, y: sph[o + 1] + gy, z: wz, heightM: hgt[i] });
        }
      }
      return cands;
    };

    //--- the painted ground ------------------------------------------------------------------
    //One virtual source per azimuth sector, at the sector's dominant surface type. This is how
    //"a patch of sand off to the left" becomes a direction rather than part of a wash.
    self.scanGround = function(lx, lz, dt, sectors){
      groundT += (dt || 0);
      if(groundT < WSS.GROUND_PERIOD_S) return ground;
      groundT = 0;
      ground.length = 0;
      if(!director || !director.getMaterialMaskAt) return ground;
      var mats = (director.mapJson && director.mapJson.materials) || [];
      //name -> surfaceType, rebuilt only when the material list itself changes. Same cache
      //shape getMovementAt uses, for the same reason.
      var byName = director._windMatType;
      if(!byName || director._windMatTypeSrc !== mats){
        byName = director._windMatType = {};
        director._windMatTypeSrc = mats;
        for(var m = 0; m < mats.length; m++)
          if(mats[m] && mats[m].name) byName[mats[m].name] = mats[m].surfaceType || 'default';
      }

      var S = sectors || 8;
      for(var s = 0; s < S; s++){
        var a = (s / S) * Math.PI * 2;
        var sx = Math.sin(a), sz = -Math.cos(a);       //0 = north (-z), clockwise
        var acc = null, total = 0;
        for(var r = 0; r < WSS.GROUND_RADII_M.length; r++){
          var rad = WSS.GROUND_RADII_M[r];
          var mask = director.getMaterialMaskAt(lx + sx * rad, lz + sz * rad);
          if(!mask) continue;                          //tile not resident yet — not "bare rock"
          for(var name in mask){
            if(!mask.hasOwnProperty(name)) continue;
            var w = mask[name];
            if(!(w > 0)) continue;
            var t = byName[name] || 'default';
            if(!acc) acc = {};
            acc[t] = (acc[t] || 0) + w;
            total += w;
          }
        }
        if(!acc || total <= 0) continue;
        //THE DOMINANT TYPE, not a blend. Blending two wind voices' PARAMETERS is not the same
        //as hearing two surfaces: halfway between a 1 mm needle and a 40 mm boulder is a 20 mm
        //branch, which sings at a frequency neither surface produces. Mixing belongs at the
        //VOICE level (two sources, two gains), and the sector ring is already how that happens
        //— adjacent sectors carry different types where a boundary runs between them.
        var best = null, bestW = 0;
        for(var k in acc) if(acc.hasOwnProperty(k) && acc[k] > bestW){ bestW = acc[k]; best = k; }
        if(!best) continue;
        var gx2 = lx + sx * WSS.GROUND_RADII_M[WSS.GROUND_RADII_M.length - 1];
        var gz2 = lz + sz * WSS.GROUND_RADII_M[WSS.GROUND_RADII_M.length - 1];
        var gy2 = director.getHeightAt ? director.getHeightAt(gx2, gz2, NaN) : NaN;
        ground.push({
          cls: best, sector: s, x: gx2,
          //⚠ NaN, not 0, as the miss value. getHeightAt defaults `miss` to 0 — "a lie that
          //looks like data", as its own header puts it — and a sector whose tile has not
          //streamed would put its voice at sea level under the listener's feet.
          y: isFinite(gy2) ? gy2 : (director.getHeightAt ? director.getHeightAt(lx, lz, NaN) : 0) || 0,
          z: gz2,
          weight: bestW / total
        });
      }
      return ground;
    };

    self.stats = function(){
      return { candidates: cands.length, ground: ground.length, ids: nextBase };
    };

    return self;
  };

  ALand.runtime.WindSourceScan = WSS;

})();

if(typeof module !== 'undefined' && module.exports){ module.exports = ALand.runtime.WindSourceScan; }
