//core/wind-voices — what the wind is blowing over, near enough to hear, as a bounded
//list of spatialised sources.
//
//THE PROBLEM THIS SOLVES. A world holds 32,804 placed instances and a bed holds none of
//them: an ambient wash has no direction, so an isolated tree twenty metres to your left
//sounds like it is inside your head, and a single rock in a sand flat sounds like nothing at
//all. But one voice per instance is thirty thousand voices. The answer is the answer graphics
//already gave: a LOD LADDER, where the near things are themselves and the far things are
//grouped, and where the grouping is by DIRECTION so that what you lose is detail rather than
//the sense of where anything is.
//
//  near     one voice per instance. The lone tree, the boulder, the tuft at your feet.
//  cluster  the rest, binned by (surface class × azimuth sector × distance ring), one voice
//           at each bin's contribution-weighted centroid. A treeline becomes a LINE of
//           sources and a copse becomes a direction; a forest becomes diffuse, which is what
//           a forest is.
//  ground   the painted surface, sampled on a ring of azimuths, so sand hisses from your
//           left. Not an object at all — the caller hands these in already sectored.
//
//WHAT IS AND IS NOT HERE. This module is PURE: no THREE, no director, no echo, no DOM. It is
//handed a list of candidates and it returns a list of voices. Finding the candidates is the
//runtime's job (it owns the instancer and the splat), and turning a voice into sound is
//echo's job (it owns the synthesis and the panner). Three halves, and this is the one that
//can be reasoned about in a node test.
//
//⚠ THE KEYS ARE STABLE BY CONSTRUCTION AND THAT IS LOAD-BEARING. A voice is a running
//filter bank with an envelope generator that has state; re-keying it restarts it, and a
//texture that restarts is an audible click. So a near voice is keyed by its instance and a
//cluster voice by its BIN, never by its rank in a sorted list — sort order changes every
//time the listener moves a metre.

ALand.core = ALand.core || {};

(function(){

  var WV = {};

  WV.DEFAULTS = {
    //Where "that thing over there" stops and "that direction" begins. 25 m is about where a
    //tree stops being a source and starts being part of a wood.
    nearRadiusM: 25,
    //The far edge. Beyond this a canopy contributes to the diffuse bed, not to a direction —
    //and the wind field's own canopy band is only 360 m wide anyway.
    clusterRadiusM: 140,
    sectors: 8,               //azimuth bins. 8 is 45° — about the width of a confident "over there"
    rings: 2,                 //distance bins inside clusterRadiusM
    maxNear: 6,
    maxCluster: 8,
    maxGround: 8,                //surfaces (two per boundary sector) + canyon walls share this
    //⚠ HYSTERESIS, OR THE LADDER CLICKS. An instance sitting exactly at nearRadiusM would
    //otherwise promote and demote every time the listener breathes, and each transition is a
    //voice starting or stopping. Promoted at nearRadiusM, demoted only at nearRadiusM×(1+h).
    hysteresis: 0.25,
    //Below this a voice is inaudible and spending a filter bank on it is waste. Not zero:
    //exactly zero would let a voice flicker in and out at the threshold.
    minGain: 0.02,
    //Band counts per tier. ⚠ VESTIGIAL: they sized the retired statistical wind voice, and
    //echo's recipe voices ignore them (a recipe costs the same at every tier — a few biquads).
    //Kept on the source records so an older echo still reads a sane number.
    bandsNear: 24,
    bandsCluster: 10,
    bandsGround: 12,
    //Distance at which a source is "at" the listener. Without a floor, an instance you are
    //standing inside divides by ~0 and deafens you.
    minDistM: 1.5
  };

  //Amplitude contribution of one source. Sound POWER from a body in a flow scales with its
  //frontal area, and amplitude is the square root of power, so amplitude goes as its linear
  //size — the height, which in this repo is already the number that decides everything about
  //a plant. Then 1/d for spherical spreading.
  //
  //⚠ HEIGHT, NOT VOLUME, and not instance count. A 15 m tree is fifty times the source a
  //0.3 m tuft is, not fifty cubed; getting that wrong makes a meadow inaudible next to one
  //sapling, which is the reverse of standing in a meadow.
  WV.contribution = function(heightM, distM, minDistM){
    var d = distM < minDistM ? minDistM : distM;
    return (heightM > 0 ? heightM : 0.01) / d;
  };

  //Which azimuth bin a point falls in, as seen from the listener. Bin 0 straddles NORTH
  //(+z is south in this repo's world axes, so north is -z) and bins run clockwise, which is
  //only a convention — what matters is that it is the SAME convention every frame, or every
  //cluster re-keys and every cluster voice restarts.
  WV.sectorOf = function(dx, dz, sectors){
    var a = Math.atan2(dx, -dz);                       //0 = north, +x = east
    var t = a / (2 * Math.PI); t -= Math.floor(t);     //0..1
    var s = Math.floor(t * sectors + 0.5) % sectors;   //+0.5 so bin 0 is CENTRED on north
    return s < 0 ? s + sectors : s;
  };

  WV.ringOf = function(dist, nearR, farR, rings){
    if(farR <= nearR) return 0;
    var t = (dist - nearR) / (farR - nearR);
    if(t < 0) t = 0; else if(t >= 1) t = 0.999999;
    return Math.floor(t * rings);
  };

  WV.create = function(opts){
    var o = {}, k;
    for(k in WV.DEFAULTS) o[k] = WV.DEFAULTS[k];
    if(opts) for(k in opts) if(opts[k] != null) o[k] = opts[k];

    //Which instances are CURRENTLY near. The hysteresis state, and the only state this
    //module keeps — everything else is a pure function of the frame's inputs.
    var nearNow = {};

    //⚠ BINS ARE FLAT ARRAYS ON AN INTERNED CLASS INDEX, NOT AN OBJECT ON A STRING KEY, and
    //that is a measured 8× not a style preference. The obvious version built a key like
    //'c:needleleaf:3:1' per candidate and looked it up in an object: at 14,737 candidates in
    //range that is 14,737 string concatenations and hash probes per scan, and it measured
    //8367 µs against 394 µs for the bare distance loop underneath it — twenty times the cost
    //of the arithmetic it was there to organise, in a scan that runs on a movement gate where
    //a hitch is exactly what you would notice.
    //
    //A class is one of a dozen surface types, so intern it once and the bin becomes
    //arithmetic: cls*sectors*rings + sector*rings + ring. `touched` keeps the reset O(bins
    //used) instead of O(bins possible), and nothing is deleted — `delete` puts an object into
    //dictionary mode and it never comes back out.
    var clsIdx = {}, clsList = [], nBins = 0;
    var binP2 = null, binWX = null, binWY = null, binWZ = null, binWS = null, binH = null,
        binN = null, binSeen = null, touched = [];

    function internCls(name){
      var i = clsIdx[name];
      if(i === undefined){ i = clsIdx[name] = clsList.length; clsList.push(name); grow(); }
      return i;
    }
    function grow(){
      var need = clsList.length * o.sectors * o.rings;
      if(need <= nBins) return;
      nBins = need;
      binP2 = new Float64Array(need); binWX = new Float64Array(need);
      binWY = new Float64Array(need); binWZ = new Float64Array(need);
      binWS = new Float64Array(need); binH  = new Float64Array(need);
      binN  = new Int32Array(need);   binSeen = new Uint8Array(need);
      touched.length = 0;             //the old indices no longer mean the same bins
    }

    var api = {};

    api.options = o;

    //THE FRAME. `input`:
    //  listener    {x, y, z}
    //  candidates  [{ id, cls, x, y, z, heightM }] — every instance the runtime found in
    //              range, already filtered to things that make a sound at all
    //  ground      [{ cls, x, y, z, weight }] — pre-sectored painted-surface samples
  //  cells       optional [{ cell:true, cls, x, z, hEq, heightM }] — BAKED canopy (WindEnv).
  //              When present these are binned as the clusters INSTEAD of the candidates,
  //              and the candidates only compete for near voices.
    //  state       { speedMs, turbulenceIntensity } — the free-stream wind
    //  windAt      optional (x, z) -> { speed } — the LOCAL wind, with terrain shelter and
    //              the gust band already in it. This is what makes a hollow quiet, a ridge
    //              roar, and the upwind treeline sing before the downwind one.
    //  meanAt      optional (x, z) -> m/s — the local MEAN (free stream × shelter, no gust)
  //  fluctHzFor  optional (heightM) -> Hz — the source's own response rate
    //              (a-land: WindField.naturalHzForHeight). Defaults to 1 Hz.
    api.update = function(input){
      input = input || {};
      var L = input.listener || { x: 0, y: 0, z: 0 };
      var cands = input.candidates || [];
      var st = input.state || {};
      var U0 = st.speedMs > 0 ? st.speedMs : 0;
      var I0 = st.turbulenceIntensity >= 0 ? st.turbulenceIntensity : 0.2;
      var windAt = input.windAt || null;
      var meanAt = input.meanAt || null;
      var fhz = input.fluctHzFor || null;
      var farR = o.clusterRadiusM, nearR = o.nearRadiusM;
      var demoteR = nearR * (1 + o.hysteresis);

      var voices = [], i, k, c, dx, dz, d;
      var nearList = [];

      //--- ① sort out who is near ----------------------------------------------------------
      //⚠ THE MEMBERSHIP LOOKUP IS GATED BEHIND THE DISTANCE TEST, and that ordering is the
      //difference between 4 ms and nothing. `nearNow[c.id]` is a string-keyed read on an
      //object holding a handful of properties, which V8 serves off the slow generic path:
      //measured at 3938 µs across 30,300 candidates against 65 µs for the whole distance loop
      //it was sitting inside — sixty times the cost of the arithmetic it was guarding. Only
      //candidates already inside demoteR can possibly be near, and there are a few hundred of
      //those, so the numeric test goes first and the map is barely touched.
      for(i = 0; i < cands.length; i++){
        c = cands[i];
        if(c.cell) continue;
        dx = c.x - L.x; dz = c.z - L.z;
        d = Math.sqrt(dx * dx + dz * dz);
        if(d > demoteR) continue;
        //ASYMMETRIC ON PURPOSE — see `hysteresis`. Already near? then it takes the LONGER
        //radius to lose the promotion.
        var wasNear = nearNow[c.id] === 1;
        if(d <= (wasNear ? demoteR : nearR)){
          nearList.push({ c: c, i: i, d: d, was: wasNear,
                          w: WV.contribution(c.heightM, d, o.minDistM) });
        }
      }
      //⚠ HYSTERESIS ON RANK TOO, NOT ONLY ON RADIUS. Only `maxNear` of these get a voice, so
      //two instances of similar contribution sitting either side of the cut would swap places
      //every time the listener shifts — both well inside nearRadiusM, so the radius
      //hysteresis above never sees it, and each swap is one voice stopping and another
      //starting. An incumbent keeps its place unless it is beaten by a clear margin.
      var stick = 1 + o.hysteresis;
      nearList.sort(function(a, b){
        return (b.w * (b.was ? stick : 1)) - (a.w * (a.was ? stick : 1));
      });

      //--- ② near voices, and the losers fall through to their bins ------------------------
      var nearCount = nearList.length < o.maxNear ? nearList.length : o.maxNear;
      nearNow = {};
      for(i = 0; i < nearCount; i++) nearNow[nearList[i].c.id] = 1;

      //--- ③ bin everything not promoted ---------------------------------------------------
      var t;
      for(t = 0; t < touched.length; t++){
        var z0 = touched[t];
        binP2[z0] = binWX[z0] = binWY[z0] = binWZ[z0] = binWS[z0] = binH[z0] = 0;
        binN[z0] = 0; binSeen[z0] = 0;
      }
      touched.length = 0;

      //⚠ NO MEMBERSHIP TEST IN THIS LOOP EITHER. Bin EVERYTHING in range, then subtract the
      //handful that got a near voice — see ③b. Testing `promoted[c.id]` here cost as much
      //again as ① did, for the sake of excluding at most six candidates out of fifteen
      //thousand. Adding and subtracting is exact (these are plain sums) and it is free.
      var SR = o.sectors * o.rings;
      var accum = function(c2, dx2, dz2, d2, sign){
        var ci = clsIdx[c2.cls]; if(ci === undefined) ci = internCls(c2.cls);
        var bi = ci * SR + WV.sectorOf(dx2, dz2, o.sectors) * o.rings + WV.ringOf(d2, 0, farR, o.rings);
        if(!binSeen[bi]){ binSeen[bi] = 1; touched.push(bi); }
        var w = WV.contribution(c2.heightM, d2, o.minDistM) * sign;
        binP2[bi] += w * w * sign;      //sign² is 1, so re-apply it: energy must come off too
        binWX[bi] += c2.x * w; binWZ[bi] += c2.z * w; binWY[bi] += (c2.y || 0) * w;
        binWS[bi] += w; binH[bi] += c2.heightM * w; binN[bi] += sign;
      };
      //⚠ BAKED CELLS REPLACE THE LIVE INSTANCES HERE, never add to them. A cell already holds
      //the ENERGY of every instance in it (WindEnv bakes Σh²), so binning the live instances as
      //well would count each tree twice. The live list still decides who is NEAR (①), and ③b
      //still subtracts those few — from the cells' bins, which do contain them.
      var binSrc = (input.cells && input.cells.length) ? input.cells : cands;
      for(i = 0; i < binSrc.length; i++){
        c = binSrc[i];
        dx = c.x - L.x; dz = c.z - L.z;
        d = Math.sqrt(dx * dx + dz * dz);
        if(d > farR) continue;
        var ci = clsIdx[c.cls]; if(ci === undefined) ci = internCls(c.cls);
        var bi = ci * SR + WV.sectorOf(dx, dz, o.sectors) * o.rings + WV.ringOf(d, 0, farR, o.rings);
        if(!binSeen[bi]){ binSeen[bi] = 1; touched.push(bi); }
        //A baked cell carries its energy as an equivalent height √Σh² (`hEq`); an instance is
        //its own height.
        var w = WV.contribution(c.hEq > 0 ? c.hEq : c.heightM, d, o.minDistM);
        //⚠ POWERS ADD, NOT AMPLITUDES. Two trees rustling are not one tree twice as loud —
        //they are incoherent sources, so it is the ENERGY that sums and the amplitude is the
        //root of it. Summing amplitudes makes a wood roughly √n too loud, which at n = 400
        //is twenty times, and it would read as "the bed is too hot" rather than as an error.
        binP2[bi] += w * w;
        binWX[bi] += c.x * w; binWZ[bi] += c.z * w; binWY[bi] += (c.y || 0) * w; binWS[bi] += w;
        binH[bi] += c.heightM * w;
        binN[bi]++;
      }
      //(① runs over `cands` only, and a cell is flagged — it is a whole patch of canopy, never
      //"that tree over there".)

      //③b take the promoted ones back out of the bins they were counted into, so a near tree
      //is not also part of the cluster behind it.
      for(i = 0; i < nearCount; i++){
        var nc = nearList[i].c, ndx = nc.x - L.x, ndz = nc.z - L.z;
        accum(nc, ndx, ndz, nearList[i].d, -1);
      }

      //--- ④ emit ---------------------------------------------------------------------------
      function local(x, z){
        if(!windAt) return U0;
        var w = windAt(x, z);
        return (w && w.speed >= 0) ? w.speed : U0;
      }
      //The local MEAN — free stream × terrain shelter, no gust. echo separates the two: shelter
      //keeps its full physical effect, the second-to-second gust is softened per recipe.
      function localMean(x, z){
        if(!meanAt) return U0;
        var m = meanAt(x, z);
        return (m >= 0) ? m : U0;
      }

      for(i = 0; i < nearCount; i++){
        c = nearList[i].c;
        var uNear = local(c.x, c.z);
        voices.push({
          key: 'n:' + c.id, cls: c.cls, tier: 'near',
          x: c.x, y: c.y || 0, z: c.z,
          gain: nearList[i].w,
          speedMs: uNear, speedMeanMs: localMean(c.x, c.z), turbulence: I0,
          fluctHz: fhz ? fhz(c.heightM) : 1,
          nBands: o.bandsNear, count: 1, heightM: c.heightM
        });
      }

      //Only the touched bins become voices, so the string key — the expensive part — is built
      //a couple of dozen times per scan rather than fifteen thousand.
      var clusters = [];
      for(t = 0; t < touched.length; t++){
        var bi2 = touched[t], ws = binWS[bi2];
        //⚠ AN EPSILON, NOT `> 0`. A bin whose every member was promoted to a near voice is
        //emptied by SUBTRACTION (③b), and float subtraction leaves grit rather than zero —
        //so `ws > 0` lets through a ghost cluster with a gain around 1e-16, standing at a
        //centroid of 0/0. It would be culled by minGain in almost every frame, which is worse
        //than never: it would appear only when it happened to be the loudest thing left.
        if(!(ws > 1e-9)) continue;
        var cx = binWX[bi2] / ws, cz = binWZ[bi2] / ws, cy = binWY[bi2] / ws;
        var hAvg = binH[bi2] / ws;
        var ci2 = (bi2 / SR) | 0, rem = bi2 - ci2 * SR;
        clusters.push({
          key: 'c:' + clsList[ci2] + ':' + ((rem / o.rings) | 0) + ':' + (rem % o.rings),
          cls: clsList[ci2], tier: 'cluster',
          x: cx, y: cy, z: cz,
          //Clamped: subtracting a near tree from a CELL's bin can overshoot when the tree's own
          //position falls in a neighbouring bin to its cell's centre. Grit, never NaN.
          gain: Math.sqrt(binP2[bi2] > 0 ? binP2[bi2] : 0),
          speedMs: local(cx, cz), speedMeanMs: localMean(cx, cz), turbulence: I0,
          fluctHz: fhz ? fhz(hAvg) : 1,
          nBands: o.bandsCluster, count: binN[bi2], heightM: hAvg
        });
      }
      clusters.sort(function(a, b){ return b.gain - a.gain; });
      for(i = 0; i < clusters.length && i < o.maxCluster; i++) voices.push(clusters[i]);

      //--- ⑤ the ground, already sectored by the caller --------------------------------------
      var g = input.ground || [], gs = [];
      for(i = 0; i < g.length; i++){
        var gc = g[i];
        if(!(gc.weight > 0)) continue;
        gs.push({
          key: 'g:' + gc.cls + ':' + (gc.sector == null ? i : gc.sector), cls: gc.cls, tier: 'ground',
          x: gc.x, y: gc.y || 0, z: gc.z,
          gain: gc.weight,
          speedMs: local(gc.x, gc.z), speedMeanMs: localMean(gc.x, gc.z), turbulence: I0,
          //The ground does not sway, so it has no natural frequency of its own. What it does
          //have is the rate the eddies that scour it arrive at, which for a near-surface
          //boundary layer is fast — a hiss that flickers, not one that heaves.
          fluctHz: 6,
          nBands: o.bandsGround, count: 1, heightM: 0.05
        });
      }
      gs.sort(function(a, b){ return b.gain - a.gain; });
      for(i = 0; i < gs.length && i < o.maxGround; i++) voices.push(gs[i]);

      //--- ⑥ normalise and cull -------------------------------------------------------------
      //Gains so far are in "metres of source per metre of distance", which is a real ratio but
      //not a level. Scale by the loudest so the layer is self-normalising: walking from a
      //meadow into a wood changes the BALANCE between voices, and the master gain (the
      //caller's) decides how loud wind is in this world at all. That separation is deliberate
      //— otherwise every world would need its own re-tune of this file.
      var peak = 0;
      for(i = 0; i < voices.length; i++) if(voices[i].gain > peak) peak = voices[i].gain;
      var out = [];
      if(peak > 0){
        for(i = 0; i < voices.length; i++){
          voices[i].gain /= peak;
          if(voices[i].gain >= o.minGain) out.push(voices[i]);
        }
      }
      return out;
    };

    //For a test or a read-out: which instance ids currently hold a near voice.
    api.nearIds = function(){ var a = [], k; for(k in nearNow) if(nearNow.hasOwnProperty(k)) a.push(k); return a; };

    return api;
  };

  ALand.core.WindVoices = WV;

})();

if(typeof module !== 'undefined' && module.exports){ module.exports = ALand.core.WindVoices; }
