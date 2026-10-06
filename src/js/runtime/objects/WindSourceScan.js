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

  //Canyon detection (scanTerrain). Radii the horizon is sampled at; the horizon angle that
  //starts to count as a wall and the one that is fully one; the mean wallness all round at
  //which "some slopes" becomes "enclosed". Ear height, because the angle is seen from the head.
  //⚠ The WALL geometry itself (radii, horizon angles, ear height) lives in
  //runtime/terrain/WindEnv.wallsAt, shared with the ⌘B bake so a baked gorge and a live one
  //are the same gorge. Only the enclosure thresholds are here.
  WSS.ENCLOSED_MIN = 0.15;
  WSS.ENCLOSED_FULL = 0.5;
  WSS.TERRAIN_PERIOD_S = 0.5;
  function WE(){ return ALand.runtime.terrain && ALand.runtime.terrain.WindEnv; }
  WSS.smoothstep = function(a, b, x){
    if(!(x === x)) return 0;
    var t = (x - a) / (b - a);
    t = t < 0 ? 0 : (t > 1 ? 1 : t);
    return t * t * (3 - 2 * t);
  };

  //Ground under more water than this is not a wind surface: wind cannot reach sand on a river
  //bed, and the sea floor does not hiss. Its sound is the water's (echo's WaterLayer).
  WSS.WET_DEPTH_M = 0.03;

  //A sector's runner-up surface gets its own voice above this share of the sector.
  WSS.SECOND_MIN = 0.25;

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
  //`env` (optional) is a parsed WindEnv — the ⌘B bake. With it, the ground, the canopy beyond
  //arm's reach and the gorge walls come from the bake; without it (or where the bake did not
  //know a cell), everything is read live exactly as before. setEnv() can supply it later —
  //it arrives by fetch, after the scanner already exists.
  WSS.create = function(director, env){
    var self = {};
    self.env = env || null;
    self.setEnv = function(e){ self.env = e || null; groundT = terrT = 1e9; return self; };
    var cands = [];
    var ground = [];
    var lastX = Infinity, lastZ = Infinity, groundT = 1e9, bakedScratch = {};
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
      var we = WE();
      if(!director || (!director.getMaterialMaskAt && !self.env)) return ground;
      var liveMask = director.getMaterialMaskAt ? function(x, z){ return director.getMaterialMaskAt(x, z); }
                                                : function(){ return null; };
      var waterAt = director.getWaterAt ? function(x, z){ return director.getWaterAt(x, z); }
                                        : function(){ return null; };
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
          var rad = WSS.GROUND_RADII_M[r], px = lx + sx * rad, pz = lz + sz * rad;
          //UNDER WATER, NO WIND ON IT. Skipped like a miss, so a sector that is all river or
          //sea has no ground voice at all, and a shore sector is only its dry half.
          var wat = waterAt(px, pz);
          if(wat && wat.depth > WSS.WET_DEPTH_M) continue;
          //Baked first: already in SURFACE TYPES. Live where the bake did not know.
          var baked = (self.env && we) ? we.surfaceAt(self.env, px, pz, bakedScratch) : null;
          var mask = baked || liveMask(px, pz);
          if(!mask) continue;                          //tile not resident yet — not "bare rock"
          for(var name in mask){
            if(!mask.hasOwnProperty(name)) continue;
            var w = mask[name];
            if(!(w > 0)) continue;
            var t = baked ? name : (byName[name] || 'default');
            if(!acc) acc = {};
            acc[t] = (acc[t] || 0) + w;
            total += w;
          }
        }
        if(!acc || total <= 0) continue;
        //THE TOP TWO TYPES, each its OWN voice — never a blend of their parameters. Halfway
        //between a 1 mm needle and a 40 mm boulder is a 20 mm branch, which sings at a pitch
        //neither surface makes. Two recipe voices at two gains IS hearing two surfaces, and a
        //recipe voice is cheap enough (a few biquads) that a boundary can afford it. Below
        //SECOND_MIN of the sector the runner-up is not worth a voice.
        var best = null, bestW = 0, second = null, secondW = 0;
        for(var k in acc){
          if(!acc.hasOwnProperty(k)) continue;
          if(acc[k] > bestW){ second = best; secondW = bestW; bestW = acc[k]; best = k; }
          else if(acc[k] > secondW){ secondW = acc[k]; second = k; }
        }
        if(!best) continue;
        var gx2 = lx + sx * WSS.GROUND_RADII_M[WSS.GROUND_RADII_M.length - 1];
        var gz2 = lz + sz * WSS.GROUND_RADII_M[WSS.GROUND_RADII_M.length - 1];
        var gy2 = director.getHeightAt ? director.getHeightAt(gx2, gz2, NaN) : NaN;
        //⚠ NaN, not 0, as the miss value. getHeightAt defaults `miss` to 0 — "a lie that
        //looks like data", as its own header puts it — and a sector whose tile has not
        //streamed would put its voice at sea level under the listener's feet.
        var gy = isFinite(gy2) ? gy2 : (director.getHeightAt ? director.getHeightAt(lx, lz, NaN) : 0) || 0;
        ground.push({ cls: best, sector: s, x: gx2, y: gy, z: gz2, weight: bestW / total });
        if(second && secondW / total >= WSS.SECOND_MIN)
          ground.push({ cls: second, sector: s, x: gx2, y: gy, z: gz2, weight: secondW / total });
      }
      return ground;
    };

    //--- the terrain: walls that make a gorge howl ---------------------------------------------
    //The painted surface cannot say "you are in a canyon": that is GEOMETRY. So, per azimuth
    //sector, how high does the ground rise as seen from the ear? A sector whose horizon stands
    //well above you is a WALL; enough walls around you is an ENCLOSURE; and wind spilling over
    //a wall rim separates and resonates there, which is the howl. One 'canyon' source per wall
    //sector, at its rim, weighted by:
    //    wallness  (horizon angle, WALL_MIN_DEG → WALL_FULL_DEG)
    //  × enclosure (the mean wallness all round — one boulder is not a gorge)
    //  × upwind    (a wall the wind comes OVER sings; the lee wall far less)
    //Twenty-four height reads every half second. ⚠ A height miss (NaN: tile not streamed) is
    //skipped, never read as 0 — a missing tile at sea level would look like a cliff edge.
    var walls = [], terrT = 1e9, wallScratch = { wall: [], rim: [] };
    self.scanTerrain = function(lx, lz, dt, sectors, dirDeg){
      terrT += (dt || 0);
      if(terrT < WSS.TERRAIN_PERIOD_S) return walls;
      terrT = 0;
      walls.length = 0;
      var we = WE();
      if(!we || !director || !director.getHeightAt) return walls;
      var S = sectors || we.SECTORS;
      var heightAt = function(x, z){ return director.getHeightAt(x, z, NaN); };
      //The bake when it covers this spot (and agrees on the sector count), the live ring if not.
      var wr = (self.env && self.env.header.sectors === S) ? we.wallsFromEnv(self.env, lx, lz, wallScratch) : null;
      if(!wr) wr = we.wallsAt(heightAt, lx, lz, S, wallScratch);
      if(!wr) return walls;
      var wall = wr.wall, s;
      //⚠ OPPOSED walls, not merely many: a hill filling a third of one side's horizon is a
      //hillside, not a gorge. Pair each sector with the one facing it and keep the lower.
      var opposed = 0, half = Math.floor(S / 2);
      for(s = 0; s < S; s++) opposed += Math.min(wall[s], wall[(s + half) % S]);
      var enclosed = WSS.smoothstep(WSS.ENCLOSED_MIN, WSS.ENCLOSED_FULL, opposed / S);
      if(!(enclosed > 0)) return walls;
      var from = (+dirDeg || 0) * Math.PI / 180;
      for(s = 0; s < S; s++){
        if(!(wall[s] > 0)) continue;
        var a = (s / S) * Math.PI * 2, R = we.WALL_RADII_M[wr.rim[s]] || we.WALL_RADII_M[0];
        var rx = lx + Math.sin(a) * R, rz = lz - Math.cos(a) * R;
        var ry = heightAt(rx, rz);
        if(!isFinite(ry)) ry = heightAt(lx, lz);
        var up = Math.cos(a - from);                    //sector bearing vs wind-FROM bearing
        var weight = wall[s] * enclosed * (0.35 + 0.65 * Math.max(0, up));
        walls.push({ cls: 'canyon', sector: s, x: rx, y: isFinite(ry) ? ry : 0, z: rz, weight: weight });
      }
      return walls;
    };

    //--- the canopy beyond arm's reach, from the bake ---------------------------------------
    //Baked canopy cells within radiusM, as `cell` candidates for core/wind-voices (which bins
    //them as clusters and never promotes them). Empty without a bake — the caller then bins
    //the live instances as before.
    var cellList = [];
    self.scanCells = function(lx, lz, radiusM){
      cellList.length = 0;
      var we = WE();
      if(self.env && we) we.canopyCells(self.env, lx, lz, radiusM, cellList);
      return cellList;
    };

    self.stats = function(){
      return { candidates: cands.length, ground: ground.length, walls: walls.length, ids: nextBase };
    };

    return self;
  };

  ALand.runtime.WindSourceScan = WSS;

})();

if(typeof module !== 'undefined' && module.exports){ module.exports = ALand.runtime.WindSourceScan; }
