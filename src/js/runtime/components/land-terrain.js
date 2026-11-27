//<a-land-terrain> wrapper component.
//Phase C: instantiates the TerrainDirector and forwards tick + api.

//One shared empty array for "no wind sources yet", so a per-frame caller that gets nothing
//allocates nothing. Frozen because it is handed out to callers: an empty array they could
//push into would silently become every future caller's answer too.
var EMPTY_SOURCES = Object.freeze([]);

AFRAME.registerComponent('land-terrain', {
  schema: {
    //May a visitor's torch cast shadows? One 1024 px shadow map, redrawn every frame while such a torch is on
    //(runtime/objects/DynamicLights.js, SHADOWS). Read once, when the first light is lent.
    dynamicShadows: {type: 'boolean', default: true},
    //Make room for visitors' lights (DynamicLights) FROM THE START, before the world's shaders first compile. Built on
    //the first torch instead, the new lights (and the shadow map they bring) changed every lit material's program at
    //once: the whole world recompiled on the frame the torch went on, seconds of frozen page in Firefox. Off: the
    //pool is built on the first request, as before (a world that will never host a torch pays nothing).
    dynamicLights: {type: 'boolean', default: true},
    //A visitor's footprints (runtime/terrain/ImpressionField): its contacts press real prints into soft
    //ground (in the shape of its own soles, when its avatar system bakes them) and a wet sole leaves water
    //on stone. Off: the contact bus still runs, nothing is printed.
    footprints: {type: 'boolean', default: true},
    //Seconds a print holds at most before it has faded (the material's own rebound when shorter: grass
    //springs back in ~20 s, mud and snow would hold for the whole visit). 0 = the material's law, uncapped.
    //Prints are kept as a list (up to 4096) and drawn wherever the visitor is, so a trail walked away
    //from is still there on the way back while it lasts.
    footprintHold: {type: 'number', default: 300},
    src: {type: 'string', default: ''},
    //LOD tuning. minLod: finest quadtree level (negative = sub-tile nodes;
    //each step halves near-camera vertex spacing). lodBands: max distance
    //per LOD ring, indexed from minLod, strictly ascending — prepend a band
    //when lowering minLod so only the near field densifies (shifting the
    //whole ladder ~4x-es the triangle count). patchResolution: shared vertex
    //grid per patch; global, so only the FIRST terrain entity can set it.
    //Pre-2026-07 behavior: minLod -3, patchResolution 64, lodBands 40,80,...
    minLod: {type: 'int', default: -4},
    lodBands: {type: 'array', default: ['20', '40', '80', '160', '320', '640', '1280', '2560', '5120']},
    patchResolution: {type: 'int', default: 128},
    //'auto' builds a directional+ambient pair from map.json's `sun` block when nothing else
    //in the scene authors one, and stands down if a sibling (a-starry-sky) later does.
    //'off' never touches the lights — for a page that authors its own.
    sun: {type: 'string', default: 'auto'},
    //Distance fades, "start,end" in metres. EMPTY = derive from the world, which is what
    //you want: the shipped constants were tuned for a 512 m test world and never moved, so
    //on a 4 km world everything past 700 m collapsed to one flat average colour per
    //material — the "splatting is super local" symptom. See _defaultFades.
    //  detailFade — material normal detail → flat macro normal
    //  repeatFade — tiled albedo → that material's average colour (kills visible repeats)
    //  pomFade    — parallax occlusion off (a COST decision, so it stays near)
    detailFade: {type: 'array', default: []},
    repeatFade: {type: 'array', default: []},
    pomFade:    {type: 'array', default: []},
    //WIND. 'auto' bakes the bend field whenever anything in the scene is set to sway;
    //'off' never allocates it. Assets opt in one at a time through config.wind, so a world
    //with no foliage ticked pays a couple of null checks and no texture.
    //  windResolution — texels per BAND edge; the atlas is twice that square. 512 is a 4 MB
    //  RG16F atlas and a ~15 m grass band, 1024 is 16 MB and ~31 m. That is the entire trade:
    //  grass draw distance against texture memory. See WindBendField's header for why the
    //  extent is resolution x height/10 and not a setting.
    wind:           {type: 'string', default: 'auto'},
    windResolution: {type: 'int',    default: 512},
    //Where the world clock starts, in hours. The gust field runs a diurnal cycle — surface wind
    //bottoms out before dawn and peaks around three in the afternoon — so a world whose clock
    //starts at midnight opens on a dead calm, which looks exactly like a broken shader. 14:00 is
    //a default, not a claim; a host with a real time of day should drive WindField.state
    //through opts.state instead.
    windHour:       {type: 'number', default: 14},
    //World seconds per real second — how fast the CALENDAR runs. Metaverses commonly run 8x or
    //more so a session can span a day.
    //
    //⚠ IT MUST NOT BE ZERO. It was briefly "hours of world time per second" defaulting to 0, so
    //the time of day would hold still while a shader was judged — but the same clock advects
    //the gust field under Taylor's hypothesis, so a frozen day was a frozen wind. The trees then
    //moved only when the CAMERA moved, because the bend field's origin is snapped to the camera
    //and that was the one thing still changing: "the trees only rotate when Liam runs".
    //
    //⚠ AND ACCELERATING IT MUST NOT ACCELERATE THE WIND. WindField is handed this as its own
    //`timeScale` and divides the advection by it, so an 8x day still blows at 5 m/s rather than
    //at 40. Getting that wrong is worse than the frozen case, because the wind would LOOK like a
    //hurricane while every consumer that reads speedMs is still told 5 m/s.
    windTimeScale:  {type: 'number', default: 1},
    //THE WEATHER, and all three are live: set them at any time and the field picks them up on
    //the next frame. Until now the only way to see a world in anything but a mild afternoon
    //was to edit `wind-field.js`, which meant nobody ever did — and wind character is very hard
    //to judge in a breeze that barely moves anything.
    //
    //  windSpeed — the MEAN wind on a windy afternoon, m/s, at the 10 m reference height. The
    //    diurnal shape is preserved around it: night still falls to the same FRACTION of the
    //    afternoon peak, so a stormy day is still calmer at 4 a.m. For scale — 5.5 is a gentle
    //    breeze (leaves in constant motion), 11 is a strong breeze (large branches moving),
    //    20+ is a gale.
    //
    //    ⚠ THE BAND EXTENTS DO NOT FOLLOW IT, DELIBERATELY — resizing the ground a band covers
    //    would rescale the whole field mid-flight and pop. The atlas therefore resolves the
    //    eddies BETTER as the wind rises, not worse: the texel is fixed and L = U/fn grows, so
    //    texels per eddy is 10 * U/5.5. A gale is the crisp case and a still morning is the
    //    soft one (3.6 texels per eddy at 2 m/s). See WindBendField's EXTENT_REF_SPEED_MS —
    //    that comment claimed the opposite for a month.
    //
    //  windGust — multiplier on the LARGE-SCALE band, the one you see as a wave crossing a
    //    meadow and as a whole treeline leaning together. 1 is the tuned default (a 15 m
    //    envelope over an incoherent per-blade carrier); push it up and the plants start moving
    //    as a rigid sheet, which is the failure mode at the other end.
    //
    //  windDir — the bearing the wind comes FROM, degrees. 270 is a westerly. It still wanders
    //    with the day around whatever this says.
    windSpeed:      {type: 'number', default: 5.5},
    windGust:       {type: 'number', default: 1},
    windDir:        {type: 'number', default: 270},
    //HOW A PLANT ANSWERS THE WIND — a LOOK, and the only attribute here that is taste rather
    //than physics. Both are live, so the two can be judged against each other in one session.
    //
    //  'physical'  the 16-tap plant-dynamics convolution: a real damped oscillator driven by
    //              a real turbulent field. Broadband and irregular, because the forcing is —
    //              measured, a tree's tip motion holds no periodicity past one cycle.
    //  'stylised'  one quasi-static tap times a travelling sinusoid at the band's own natural
    //              frequency. What SpeedTree/Crytek/Unreal ship, and what most people picture
    //              when they say "a tree swaying". Regular by construction.
    //
    //⚠ IT IS NOT THE PREVIEW'S STRAWMAN. That one hashes a phase per plant, which is the one
    //  thing this module has always refused: give every plant its own clock and a gust stops
    //  sweeping across a treeline. Here the phase is a plane wave travelling downwind at the
    //  wind speed, so the regularity is bought without losing the front. See _styleWave.
    //
    //windStyleAmp is the modulation depth. 0.30 is the measured overshoot of a real plant's
    //step response, which is where the strawman's 0.30 came from.
    windStyle:      {type: 'string', default: 'physical'},
    windStyleAmp:   {type: 'number', default: 0.30},
    //HOW MUCH THE WEATHER VARIES FROM DAY TO DAY, as a fraction of windSpeed. 0.4 means a windy
    //afternoon runs 0.6x to 1.4x depending on the weather system overhead — a breeze either way,
    //never a storm. 0 restores the exactly-repeating day the field had before this existed.
    //
    //It is one knob rather than four because the rest (how long a system lasts, how far the
    //bearing swings, how long before the pattern repeats) are physical constants an author has
    //no reason to hold an opinion about. They live in WindField.DEFAULTS if a world ever needs
    //them. See synopticAt() for why this is seeded noise and not a Markov chain.
    //
    //⚠ A HOLD-OVER. `the-cloud-factory` will supply real weather through WindField's `state`
    //seam, and this whole layer disappears when it does.
    windVariability: {type: 'number', default: 0.4},
    //HOW OFTEN A SWAYING TREE'S SHADOW IS REDRAWN, in updates per second. The sun's shadow
    //cascades are still pictures: they re-render when the sun turns, an object changes or the
    //camera drifts, and the wind is none of those, so without this a palm's shadow holds one
    //pose until the camera moves. Each update re-renders the object cascades, so this is a
    //GPU cost dial: 10 reads as continuous sway, 4-5 as a gentle flutter, 0 leaves shadows
    //still (what the editor uses, where nothing needs to sway). Only costs anything while
    //something wind-enabled is casting. Live.
    windShadowRate: {type: 'number', default: 10}
  },

  //The weather half of the schema, as WindField wants it. One function so the create call and
  //the live update cannot drift — they were two literals once and that is how a knob ends up
  //working only on the first frame.
  //
  //⚠ calmSpeedMs is derived, not authored. It is held at the same FRACTION of the afternoon
  //peak the built-in day uses (1.2/5.5), so raising windSpeed raises the whole diurnal curve
  //rather than flattening it into a constant gale that happens to dip.
  _windOptions: function(){
    var d = this.data;
    var speed = d.windSpeed > 0 ? d.windSpeed : 0;
    return {
      daySpeedMs:  speed,
      calmSpeedMs: speed * (1.2 / 5.5),
      dirDeg:      d.windDir,
      //0.9 is the tuned ratio; windGust scales it so the default of 1 changes nothing.
      gustIntensityRatio: 0.9 * (d.windGust >= 0 ? d.windGust : 1),
      timeScale:   d.windTimeScale,
      synopticAmp: d.windVariability >= 0 ? d.windVariability : 0
    };
  },

  //The look half. Lives on WindBendField rather than on WindField: it is a property of how the
  //bend is BAKED, not of the weather, and every CPU consumer (audio, physics) must keep reading
  //the physical field whatever the picture is doing.
  _applyWindStyle: function(){
    if(!this._windField) return;
    this._windField.style    = this.data.windStyle === 'stylised' ? 'stylised' : 'physical';
    this._windField.styleAmp = this.data.windStyleAmp;
  },

  //⚠ NARROWLY SCOPED ON PURPOSE. This component had no update handler at all, and the wind is
  //the only thing here that can be re-configured while the world runs — everything else is
  //read once at init or streamed. Widening it means auditing every other attribute for what
  //"changed" ought to mean, which is a separate job.
  update: function(oldData){
    if(oldData && this.director && oldData.windShadowRate !== this.data.windShadowRate){
      this.director.setWindShadowRate(this.data.windShadowRate);
    }
    if(!this._wind || !oldData) return;
    var d = this.data;
    var keys = ['windSpeed', 'windGust', 'windDir', 'windTimeScale', 'windVariability'], i;
    if(oldData.windStyle !== d.windStyle || oldData.windStyleAmp !== d.windStyleAmp){
      this._applyWindStyle();
    }
    for(i = 0; i < keys.length; i++){
      if(oldData[keys[i]] !== d[keys[i]]){
        //setOptions rather than assigning into `options`: the displacement table is cached and
        //a direct write leaves the field advecting at the OLD speed while every plant leans at
        //the new one. See WindField.setOptions.
        this._wind.setOptions(this._windOptions());
        return;
      }
    }
  },

  init: function(){
    var sceneEl = this.el.sceneEl;
    var self = this;

    //Defer director construction until the scene has a camera.
    var setup = function(){
      var camera = sceneEl.camera;
      if(!camera){
        sceneEl.addEventListener('camera-set-active', setup, {once: true});
        return;
      }

      //Heightmaps upload as R32F float textures (24-bit precision, no terracing)
      //and are sampled with LinearFilter. In WebGL2, linear filtering of a float
      //texture requires OES_texture_float_linear; enabling it here makes Three.js
      //honour the LinearFilter instead of reading the texture back as black.
      var renderer = sceneEl.renderer;
      if(renderer && renderer.getContext){
        var ext = renderer.getContext().getExtension('OES_texture_float_linear');
        if(!ext){
          console.warn('[a-land] OES_texture_float_linear unavailable; ' +
            'float heightmaps may not linear-filter on this device');
        }
      }

      //A-Frame array props parse to string arrays — convert and validate.
      //Invalid bands (non-finite / not strictly ascending) fall back to the
      //director's defaults rather than half-applying.
      var lodBands = (self.data.lodBands || []).map(Number);
      var bandsValid = lodBands.length > 0;
      for(var bi = 0; bi < lodBands.length; bi++){
        if(!isFinite(lodBands[bi]) || lodBands[bi] <= 0 ||
           (bi > 0 && lodBands[bi] <= lodBands[bi - 1])){ bandsValid = false; break; }
      }
      if(!bandsValid && self.data.lodBands && self.data.lodBands.length){
        console.warn('[a-land] land-terrain lodBands must be finite, positive, ' +
          'strictly ascending; using director defaults');
      }

      //The patch grid is a module-cached geometry shared by every patch, so
      //the resolution can only be set before the first patch is built. A
      //second terrain entity (or a late setAttribute) can't change it.
      if(self.data.patchResolution !== ALand.runtime.PATCH_RESOLUTION){
        if(ALand.runtime._patchGeometryCache){
          console.warn('[a-land] patchResolution ' + self.data.patchResolution +
            ' ignored: patch geometry already built at ' + ALand.runtime.PATCH_RESOLUTION);
        } else {
          ALand.runtime.PATCH_RESOLUTION = self.data.patchResolution;
        }
      }

      //"start,end" metres, both finite and ascending or the pair is ignored whole — a
      //half-applied fade (start past end) inverts the smoothstep and hard-cuts the detail.
      function fadePair(v, label){
        if(!v || !v.length) return undefined;
        var a = Number(v[0]), b = Number(v[1]);
        if(v.length !== 2 || !isFinite(a) || !isFinite(b) || a < 0 || !(b > a)){
          console.warn('[a-land] land-terrain ' + label + ' must be "start,end" metres with ' +
                       'end > start >= 0; deriving from the world instead');
          return undefined;
        }
        return [a, b];
      }

      self.director = new ALand.runtime.director.TerrainDirector({
        sceneEl: sceneEl,
        parentObject3D: self.el.object3D,
        camera: camera,
        mapUrl: self.data.src,
        minLod: self.data.minLod,
        lodBands: bandsValid ? lodBands : undefined,
        detailFade: fadePair(self.data.detailFade, 'detailFade'),
        repeatFade: fadePair(self.data.repeatFade, 'repeatFade'),
        pomFade:    fadePair(self.data.pomFade,    'pomFade')
      });

      //Everything the map has to say about the SCENE rather than the terrain — the sun and
      //the live half of the placed lights — lands here. Assigned synchronously after the
      //constructor, which only kicks the fetch off, so the hook can never be missed.
      self.director.setWindShadowRate(self.data.windShadowRate);
      self.director.onMapReady = function(mapJson){ self._onMapReady(mapJson); };
      if(self.director.isReady() && self.director.mapJson) self._onMapReady(self.director.mapJson);

      //Public api surface for sibling a-* components (and the editor, which is
      //a sibling that happens to be the same project). All lookups are optional
      //and null-safe; a-land works standalone if no siblings are present.
      //Contact bus — the avatar→world event seam (a-land-avatar-contract §5). The
      //avatar EMITS body/ground contacts (step/land/slide/sit/…); a-land systems
      //listen (footprint impressions) and so can siblings (echo-engine foley).
      //Dumb synchronous fan-out; a throwing listener never breaks the others.
      //
      //THE WATER UNDER A FOOTFALL rides on every contact (round 3 of the water sound, Dante,
      //2026-10-05): a-land owns the STEPPING CONTRACT, the avatar owns what a step sounds like.
      //echo used to turn a-water's limb impacts into its own foot splashes, and they came out as
      //a rat-tat-tat on the sea and a mud "splurk" in it. Instead, any contact without a `water`
      //field gets one here, from the same exported water tiles the navmesh wades by:
      //  water: null (dry, or not known yet) |
      //         { depth (m), level (surface y), flowX, flowZ, flowMS (m/s), energy (0..1),
      //           body: 'ocean'|'lake'|'river' (a channel has no body), bodyIndex, type (Jerlov
      //           index into simulation.waterTypes) }
      //so a footstep set can pick shallow-sea slosh vs river splash vs puddle from facts, with
      //the ground under the water still in animTag / materialMask.
      //
      //⚠ THE WATER MUST BE UNDER THE FOOT, NOT JUST UNDER THE POINT (David, 2026-11-27). The
      //tiles are 2-D: asked at (x, z) they answer for the river whatever stands over it, so every
      //step across a bridge reported the river 1.5 m deep and played as wading — the hiss under
      //the planks that outlived both deck-tag fixes. So the GROUND decides, not the contact's own
      //`y` (whose meaning — sole or hip — is the avatar's business): where a-land's getGroundAt
      //stands this contact on a deck or an object surface clear of the water (_waterForFoot),
      //the step is dry, whoever filled the field in. Wading or swimming you stand on the bed or
      //the water plane — surfaceId 'terrain' — and keep it; so does anyone walking UNDER a
      //bridge, whose step-up never reaches the deck.
      //
      //contacts.recent(n): the last steps, newest first — what each one CARRIED (kind, animTag,
      //surfaceId, water) beside what a-land's own getGroundAt says is underfoot there. When a
      //step sounds wrong, this says which side of the bus to look on.
      var _contactFns = [], _recent = [], RECENT_MAX = 24;
      function _groundOf(evt){
        try {
          return (self.director && self.director.getGroundAt && isFinite(evt.y))
            ? self.director.getGroundAt(evt.x, evt.z, { fromY: evt.y, profile: evt.profile || undefined }) : null;
        } catch(e){ return null; }
      }
      function _logContact(evt, g){
        _recent.unshift({
          t: evt.t, kind: evt.kind, x: evt.x, y: evt.y, z: evt.z,
          sent: { animTag: evt.animTag != null ? evt.animTag : null, surfaceId: evt.surfaceId != null ? evt.surfaceId : null,
                  movementTag: (evt.movement && evt.movement.animTag) || null,
                  water: evt.water ? { depth: evt.water.depth, level: evt.water.level, body: evt.water.body } : null },
          aland: g ? { animTag: g.animTag, surfaceId: g.surfaceId, y: g.y } : null,
          agree: !!(g && g.animTag === evt.animTag)
        });
        if(_recent.length > RECENT_MAX) _recent.length = RECENT_MAX;
      }
      var contacts = {
        on: function(fn){ if(_contactFns.indexOf(fn) === -1) _contactFns.push(fn); },
        off: function(fn){ var i = _contactFns.indexOf(fn); if(i !== -1) _contactFns.splice(i, 1); },
        recent: function(n){ return _recent.slice(0, n || 10); },
        emit: function(evt){
          var placed = evt && isFinite(evt.x) && isFinite(evt.z);
          if(placed && evt.water === undefined) evt.water = self._waterUnder(evt.x, evt.z);
          var g = placed ? _groundOf(evt) : null;
          if(placed && evt.water) evt.water = self._waterForFoot(evt.water, g);
          if(placed) _logContact(evt, g);
          self._footprint(evt);
          for(var i = 0; i < _contactFns.length; i++){
            try { _contactFns[i](evt); } catch(e){ console.error('[a-land] contact listener failed:', e); }
          }
        }
      };
      //ALand.debug.steps(n) — the same log from the console, beside roadFooting(): `sent` is what
      //the avatar's step carried, `aland` what getGroundAt says is underfoot, `agree` whether the
      //two foley tags match. A disagreeing tag is the avatar's to fix; a wrong `aland` is ours.
      if(typeof ALand !== 'undefined'){
        ALand.debug = ALand.debug || {};
        ALand.debug.steps = function(n){ return contacts.recent(n); };
        //ALand.debug.prints(n) — the last prints (soleWet: how wet the sole was, wet: the water it
        //left, now) and the last wet steps that left NO water, with why (in water, ground wet
        //already, sole too dry). null field: no contact has carried a print yet.
        ALand.debug.prints = function(n){
          var f = self._prints;
          return f ? { recent: f.recent(n || 6), skipped: (f.skipped || []).slice(0, n || 6) } : null;
        };
        //ALand.debug.instance(assetId, instanceId) — one placed object, for a collider with nothing
        //drawn where it stands (ALoveableAvatar.debug.wall() names both ids): where its record and
        //its matrix put it, whether ANY level drew it this frame (and which levels have geometry at
        //all), placed / ungrounded / floating, and its collision shape's world box beside the drawn
        //bounds: `colliderOffsetM` is how far the collider's centre sits from the drawn object's.
        ALand.debug.instance = function(assetId, instanceId){
          var d = self.director, oi = d && d._objectInstancer, e = oi && oi._byAsset && oi._byAsset[assetId];
          if(!e) return 'no asset "' + assetId + '" on the instancer';
          var i = -1, r3 = function(v){ return Math.round(v * 100) / 100; };
          for(var k = 0; k < e.insts.length; k++) if(e.insts[k].id === instanceId){ i = k; break; }
          if(i < 0) return 'no instance "' + instanceId + '" in ' + assetId + ' (' + e.insts.length + ' instances): a collider for it is stale';
          var inst = e.insts[i], drawn = [];
          for(var L = 0; L < e.levels.length; L++){
            var lv = e.levels[L];
            for(var sI = 0; sI < lv.count; sI++) if(lv.slotInst[sI] === inst){ drawn.push(L); break; }
          }
          var OP = ALand.runtime.ObjectPhysics, box = OP && OP.colliderBox ? OP.colliderBox(e, i) : null;
          var sph = e.sph ? [e.sph[i * 4], e.sph[i * 4 + 1], e.sph[i * 4 + 2], e.sph[i * 4 + 3]] : null;
          var cc = box ? [(box.min[0] + box.max[0]) / 2, (box.min[1] + box.max[1]) / 2, (box.min[2] + box.max[2]) / 2] : null;
          var a = e.assetRef || {};
          return {
            asset: { id: assetId, name: a.name || (a.config && a.config.name) || null, collider: (a.config && a.config.collider) || 'auto', uploadedCollisionMesh: !!a._colliderScene },
            record: { x: r3(inst.x), z: r3(inst.z), y: inst.y != null ? r3(inst.y) : null, scale: inst.scale != null ? inst.scale : 1, scaleXYZ: inst.scaleXYZ || null },
            matrixAt: e.xf ? [r3(e.xf[i * 16 + 12]), r3(e.xf[i * 16 + 13]), r3(e.xf[i * 16 + 14])] : null,
            placed: !!(e._xfSrc && e._xfSrc[i]), ungrounded: !!(e._ungrounded && e._ungrounded[i]), floating: !!(e._held && e._held[i]),
            drawnAtLevels: drawn.length ? drawn : 'NOT DRAWN this frame',
            levelsWithGeometry: e.levels.map(function(lv){ return lv.protos.length > 0; }),
            drawnBounds: sph ? { centre: [r3(sph[0]), r3(sph[1]), r3(sph[2])], radius: r3(sph[3]) } : null,
            colliderBox: box ? { min: box.min.map(r3), max: box.max.map(r3), kind: box.kind, source: box.source } : null,
            colliderOffsetM: cc && sph ? r3(Math.hypot(cc[0] - sph[0], cc[1] - sph[1], cc[2] - sph[2])) : null
          };
        };
        //ALand.debug.wallAt(x, z, fromY) — what stands at a point for a walker: the ground a-land
        //answers there (null = no navmesh data: a wall to an avatar), its zone, and whether a
        //placed object's collider pushes a 0.3 m body out of it (which asset).
        ALand.debug.wallAt = function(x, z, fromY){
          var d = self.director, ZN = ['walk', 'wade', 'swim', 'BLOCKED', 'deepsink'];
          if(!d) return null;
          var y0 = fromY != null ? fromY : d.getHeightAt(x, z, NaN);
          var g = d.getGroundAt ? d.getGroundAt(x, z, { fromY: y0 }) : null;
          var rb = d.resolveBody ? d.resolveBody(x, z, { radius: 0.3, fromY: y0, height: 1.75, stepUpM: 0.45 }) : null;
          return {
            terrainY: d.getHeightAt(x, z, NaN),
            ground: g ? { y: g.y, zone: ZN[g.zone] || g.zone, surfaceId: g.surfaceId, slideKind: g.slideKind } : 'NONE (no ground data: an avatar treats this as a wall)',
            object: rb && rb.hit ? { pushedTo: { x: rb.x, z: rb.z }, assetId: rb.assetId || null, instanceId: rb.instanceId != null ? rb.instanceId : null } : null
          };
        };
      }

      self.api = {
        isReady: function(){ return self.director.isReady(); },
        //HAS THE WORLD SETTLED — terrain, objects and roads, lighting — for a loading screen
        //(runtime/components/aland-loader.js) to hold the curtain on. `isReady` above only
        //means map.json parsed. See _loadState for what each item waits on.
        loadState: function(){ return self._loadState(); },
        //`miss` (optional) is what an unstreamed point answers; the default is 0, which is SEA
        //LEVEL in most worlds — a caller that must not invent ground there (echo's terrain
        //line of sight) passes NaN.
        getHeightAt: function(x, z, miss){ return self.director.getHeightAt(x, z, miss); },
        //THE DRAWN GROUND. getHeightAt is the smooth heightfield physics stands on; near the camera the
        //terrain is drawn with each material's own relief on top (stones up, mortar down, zero-mean).
        //getDisplacementAt is that relief in metres at (x,z) as drawn now (0 where none);
        //getDrawnHeightAt = getHeightAt + it. Plant FEET on the drawn height; keep bodies on the smooth one.
        getDisplacementAt: function(x, z){ return self.director.getDisplacementAt(x, z); },
        getDrawnHeightAt: function(x, z, miss){ return self.director.getDrawnHeightAt(x, z, miss); },
        getNormalAt: function(x, z){ return self.director.getNormalAt(x, z); },
        //Sound (echo-engine) read: painted material coverage at a world point,
        //{ materialName: weight } or null. Drives surface absorption + biome selection.
        getMaterialMaskAt: function(x, z){ return self.director.getMaterialMaskAt(x, z); },
        //THE WIND — the same two reads the component exposes, but on `api`, because `api` is
        //where a sibling actually looks: echo-engine's a-sound.js does
        //`comp.api` and never touches the component, so wind was unreachable from the one
        //consumer it was written for. getWind() is the mean state (⚠ speedMs is METRES PER
        //SECOND); getWindField() is the field itself, for anything wanting the vector at a
        //point. Both answer null until something in the world sways, because the field is
        //allocated lazily — a consumer must read that as "unknown", never as "calm".
        getWind: function(){ return self.getWind(); },
        getWindField: function(){ return self.getWindField(); },
        //'dawn' | 'day' | 'dusk' | 'night' from the sun (core/sun-cycle period), or null while
        //the sky cannot say yet. echo-engine's a-sound feeds it to every emitter / playlist
        //Situation; null must stay "unknown" (permissive), never be read as night.
        getTimeOfDay: function(){ return self._timeOfDay || null; },
        //The vector at a point — the read peaceful-island's liam-physics.js has had a dormant
        //seam for since it was written ("when a-land grows getWindAt(x, z), this function
        //starts with it"). Returns { x, z, speed } in METRES PER SECOND, blowing TOWARD the
        //vector, with terrain speed-up / lee shelter / valley channelling already folded in
        //by the field's own shelterAt. null when there is no field yet.
        //
        //⚠ THE CLOCK IS OURS, and that is the entire reason this convenience exists rather
        //than leaving every consumer to call windAt() off getWindField(). Taylor's hypothesis
        //ties the field's motion to the integral of the mean wind over time, so a consumer
        //passing its own seconds is not sampling the same field the trees are standing in —
        //it is sampling a different one that happens to have the same statistics. Cloth would
        //flutter out of step with the branch above it and nothing would say why.
        getWindAt: function(x, z){
          return self._wind ? self._wind.windAt(x, z, self._worldSeconds(self._windLastTime || 0)) : null;
        },
        //WHAT IS AUDIBLY BLOWING AROUND HERE — a bounded, spatialised list of wind sources,
        //for a host that wants to HEAR the wind rather than watch it. Returns
        //  [{ key, cls, tier, x, y, z, gain, speedMs, turbulence, fluctHz, nBands, count }]
        //where `cls` is a surface type (needleleaf, broadleaf, grass, sand, rock, …) and
        //`key` is stable across frames.
        //
        //⚠ THE KEY BEING STABLE IS THE CONTRACT. A consumer turns each of these into a running
        //synthesis voice with filter state; re-keying restarts it, and a restarted texture is
        //an audible click. Near voices are keyed by instance, cluster voices by their bin —
        //never by rank, which changes every time the listener moves.
        //
        //Empty (not null) when there is no wind field yet, so a caller can iterate without a
        //guard. See core/wind-voices for what the tiers mean and why a bed alone is not enough.
        getWindSourcesAt: function(x, z, opts){ return self._windSources(x, z, opts); },
        //This world's own wind recipes (map.json sound.windRecipes → wind-recipes.json from the
        //wind-breaker bench), or null: echo merges them over its defaults.
        getWindRecipes: function(){ return self._windRecipes || null; },
        //MOVING WATER near enough to hear: [{ key, cls ('trickle'|'creek'|'river'|'rapids'|
        //'fall'), tier, x, y, z, gain, Q, v, e, d (depth), H, A, dist }] — the drivers echo's
        //WaterRecipe reads — and STILL WATER'S EDGE: { key, cls: 'surf' (the sea) | 'lap' (a
        //lake, + fetch m), x, y, z, A (metres of shore), nx, nz (the way the bank faces,
        //waterward) }; the waves are a-water's (sea) or the wind's (lakes) to say, so echo
        //combines them. Clusters
        //come from the baked water environment (map.json sound.waterEnv → water-env.bin, ⌘B);
        //falls from it too, or from map.json's simulation.waterfalls before the first bake that
        //made one. Same stable-key contract as getWindSourcesAt (core/water-voices). Empty
        //(not null) for a world with no moving water.
        getWaterSourcesAt: function(x, z){ return self._waterSources(x, z); },
        //This world's own water recipes (map.json sound.waterRecipes), or null.
        getWaterRecipes: function(){ return self._waterRecipes || null; },
        //Navmesh/avatar reads (a-land-avatar-contract) — all null-safe: without the
        //relevant bake/export each answers null (or derives live) and the consumer
        //degrades. getGroundAt is THE query: multi-level (terrain + object surfaces),
        //profile-scaled (opts = { profile, fromY }).
        getWaterAt: function(x, z){ return self.director.getWaterAt(x, z); },
        getMovementAt: function(x, z){ return self.director.getMovementAt(x, z); },
        getNavmeshAt: function(x, z, profile){ return self.director.getNavmeshAt(x, z, profile); },
        getGroundAt: function(x, z, opts){ return self.director.getGroundAt(x, z, opts); },
        nearestSafePoint: function(x, z, opts){ return self.director.nearestSafePoint(x, z, opts); },
        //Placed objects are solid: call after moving, keep the returned (x,z), slide along (nx,nz).
        resolveBody: function(x, z, opts){ return self.director.resolveBody ? self.director.resolveBody(x, z, opts) : null; },
        getSpawnPoints: function(){ var nr = self.director.getNavmesh(); return nr ? nr.getSpawnPoints() : []; },
        getSpawnPoint: function(id){ var nr = self.director.getNavmesh(); return nr ? nr.getSpawnPoint(id) : null; },
        contacts: contacts,
        //The visitor's last prints, newest first, for the console: what pressed each (step,
        //footprint, land...), on what ground (its animTag), the body's mass, its depth then and
        //now in cm, its water, age and lifetime. [] before the first print.
        footprints: function(n){ return self._prints ? self._prints.recent(n || 10) : []; },
        //Shadow casters a sibling owns. a-land's own casters are all placed and all static;
        //an avatar or a vehicle registers here to appear in the sun's cascades at all, and
        //calls invalidateSunShadowMaps as it moves (the cheap re-render — see the director).
        //The layer the sun's cascade camera renders. Putting a mesh on it ALONE makes that
        //mesh a shadow caster the scene camera never draws — which is how you give an
        //expensive object a cheap stand-in for the shadow pass.
        shadowCasterLayer: function(){
          var CSM = ALand.runtime.terrain.TerrainSunCSM;
          return CSM ? CSM.CASTER_LAYER : 7;
        },
        //LIGHTS A VISITOR CARRIES (a torch, a lantern): lent from a fixed pool so the scene's light
        //count never changes (runtime/objects/DynamicLights.js says why that matters). Candela, like
        //every lamp here. null when the pool has none of that type left — a caller must cope.
        //  var h = api.addDynamicLight({ type: 'spot', candela: 1500, angle: 0.35, kelvin: 5600 });
        //  h.setPose(pos, dir) each frame · h.setOn(bool) · h.configure({...}) · h.release()
        addDynamicLight: function(opts){
          var DL = ALand.runtime.DynamicLights, sc = self.el.sceneEl;
          if(!DL || !sc || typeof THREE === 'undefined') return null;
          return self._ensureDynamicLights() ? self._dynamicLights.acquire(opts) : null;
        },
        //WHAT A RAY MEETS FIRST, the ground or a placed object's collision shape (what a visitor points a torch
        //at): origin, dir {x,y,z}, maxDist m → { x, y, z, distance, kind: 'terrain' | 'object', ... } | null.
        //See TerrainDirector.raycast.
        raycast: function(origin, dir, maxDist){ return self.director.raycast(origin, dir, maxDist); },
        dynamicLightStats: function(){ return self._dynamicLights ? self._dynamicLights.stats() : null; },
        addShadowCaster: function(mesh){ return self.director.addShadowCaster(mesh); },
        removeShadowCaster: function(mesh){ return self.director.removeShadowCaster(mesh); },
        //ONE character's self-shadow, in a cascade of his own. He must ALSO be registered with
        //addShadowCaster — this map is his self-shadow only, and his shadow on the ground still
        //comes from the ordinary cascades. Pass his STABLE ROOT (the object locomotion moves),
        //never an animated node: the box is centred on it, and that is the whole mechanism.
        //His material opts in separately, with
        //  ObjectMaterial.applyPhotometry(shader, {sunShadow: true, hero: true})
        //— the map without the define shadows nothing, the define without the map is inert.
        //Pass null to clear. See core/csm.DEFAULTS.hero for what it buys and why.
        setHeroShadowCaster: function(mesh, heightM){
          return self.director.setHeroShadowCaster(mesh, heightM);
        },
        sunShadowStats: function(){ return self.director.sunShadowStats(); },
        invalidateSunShadowMaps: function(through){
          return self.director.invalidateSunShadowMaps(through);
        },
        //RE-RENDER THE STALE CASCADES RIGHT NOW, for a caster that has just finished moving.
        //
        //WHY THIS HAS TO EXIST. A shadow map is a world-space product, exactly like the world
        //position a shader reads — so it has the same rule: it must be produced AFTER the
        //transform that owns it. The cascades are normally rendered from this component's own
        //tick, and A-Frame ticks components in the order their entities were attached. An
        //animated caster whose entity is attached AFTER the terrain therefore poses itself
        //every frame in the gap between the cascade being rendered and the scene being drawn:
        //the map holds pose N-1 while the main pass draws pose N.
        //
        //On a static prop that is invisible. On a SKINNED CHARACTER it is not: at a run his
        //limbs cross several of cascade 0's 1.17 cm texels per frame, so his own silhouette
        //lands beside his actual body and punches a shimmer of dark pixels across him that
        //scales with his speed and vanishes when he stands still. Nothing about that reads as
        //an ordering bug — it reads as shadow acne, and gets "fixed" with bias until the
        //shadow floats.
        //
        //⚠ THIS IS NOT AN EXTRA RENDER. Called at the END of the caster's own tick it makes the
        //cascade CLEAN before this component's next tick, which then finds nothing stale and
        //skips. The same one render per frame, moved to the point in the frame where the pose
        //it captures is the pose about to be drawn. Invalidating without calling this is the
        //arrangement that costs nothing and is always one frame wrong.
        refreshSunShadows: function(){
          if(!self.director || !self.director._tickSunShadows) return false;
          self.director._tickSunShadows();
          return true;
        },
        worldAuthority: self.director.worldAuthority,
        materialExtensions: self.director.materialExtensions,
        //Editor hook (Phase E). Returns the director so the editor can raycast,
        //apply brushes, and pull modified tiles back out for save.
        getDirector: function(){ return self.director; }
      };

      console.info('[a-land] land-terrain Phase C director initialized; src=' + self.data.src);

      //Placed objects, in a COMPILED build. objects.json sits next to map.json and holds the
      //folded instance list (compile.js writes it; see ObjectScene's header for why the build
      //ships answers rather than op logs). Absent in the editor — where layer-bridge owns the
      //instancer and drives it from the live layer stack — and absent in any world with no
      //objects, both of which this resolves to a quiet no-op.
      //
      //Deliberately NOT awaited: 30k instances across 40-odd GLBs takes seconds, and the
      //terrain must not wait on trees to appear. The instancer attaches itself when ready.
      //Its settling IS tracked, though, for loadState(): a loading screen waits on it even
      //though the terrain does not.
      if(ALand.runtime.ObjectScene && !self.director._objectInstancer){
        self._objectsLoad = 'loading';
        ALand.runtime.ObjectScene.load(self.director, self.data.src).then(
          function(){ self._objectsLoad = 'done'; },
          function(){ self._objectsLoad = 'done'; });
      }
    };

    if(sceneEl.hasLoaded) setup();
    else sceneEl.addEventListener('loaded', setup, {once: true});
  },

  //--- has the world settled? -------------------------------------------------------------
  //Each item is { key, label, done, frac } where frac (0..1) is a progress hint and `done` is
  //the honest answer. A loading screen is only worth having if it waits for what you would
  //otherwise watch pop in, so each one is the thing that pops:
  //  terrain  — every quadtree node the camera wants is built from real tiles (height + splat
  //             + morph parents), and no tile fetch is in flight.
  //  objects  — objects.json's assets downloaded, roads built, and every texture they use
  //             uploaded (the instancer's warm queue drained) so the first look is not a hitch.
  //  lighting — the photometry has metered, an environment exists, a sibling sky (if the page
  //             has one) is being captured, the horizon shadow rebuild has finished, and
  //             exposure has stopped adapting.
  _loadState: function(){
    var d = this.director, items = [];
    var ts = d && d.streamState ? d.streamState() : { settled: false, needed: 0, unbuilt: 0 };
    items.push({ key: 'terrain', label: 'Terrain', done: !!ts.settled,
                 frac: ts.needed ? 1 - ts.unbuilt / ts.needed : 0 });

    var inst = d && d._objectInstancer;
    var warm = (inst && inst._warmQueue) ? inst._warmQueue.length : 0;
    //Unset = no compiled objects load was started (the editor drives its own instancer).
    var objLoaded = this._objectsLoad !== 'loading';
    items.push({ key: 'objects', label: 'Objects & roads', done: objLoaded && warm === 0,
                 frac: objLoaded ? (warm ? 0.9 : 1) : 0.3 });

    var SE = ALand.runtime && ALand.runtime.SkyEnvironment;
    var sc = this.el.sceneEl;
    var wantsSky = !!document.querySelector('a-starry-sky');
    var lit = [
      !!this._budget,
      !!(sc && sc.object3D && sc.object3D.environment),
      !wantsSky || !!(SE && SE.isCapturing && SE.isCapturing()),
      !(d && d._horizonRebuild && d._horizonRebuild.state === 'running'),
      !!this._budget && typeof this._evShown === 'number' && Math.abs(this._evTarget - this._evShown) < 0.05
    ];
    var litN = lit.filter(Boolean).length;
    items.push({ key: 'lighting', label: 'Lighting', done: litN === lit.length, frac: litN / lit.length });
    return { done: items.every(function(it){ return it.done; }), items: items };
  },

  //While a loading screen is up nobody is watching, so let the backlog it is waiting on go
  //at full speed: exposure jumps straight to its target instead of adapting into it, and the
  //instancer uploads several textures a frame instead of one. aland-loader sets this.
  setCurtain: function(on){
    this._curtain = !!on;
    if(this.director) this.director._curtain = this._curtain;
  },

  //--- what the map says about the SCENE ---------------------------------------------------
  _onMapReady: function(mapJson){
    if(this._mapReadyDone) return;
    this._mapReadyDone = true;
    this._checkLodLadder(mapJson);
    this._installSun(mapJson);
    this._enableShadowMaps();
    this._loadLights();
  },

  //--- does the LOD ladder actually cover this world? --------------------------------------
  //It cannot be checked in init(): the ladder is compared against the height source's maxLod
  //and the world size, and neither exists until map.json lands.
  //
  //tileMath.lodForDistance returns lodBands.length when it SATURATES, so the ladder spans
  //lods minLod … minLod+lodBands.length, and everything past the last band lands in that one
  //saturating ring. A node there has no band to morph within — TerrainDirector's stage-2
  //morph reads bands[bandIdx] and bandIdx is off the end — so it renders permanently
  //collapsed onto its parent's grid and pops the moment you walk into a real band. On a 4 km
  //world with a ladder ending at 2560 m that ring IS the horizon, which is what "the terrain
  //jumps in the distance" was.
  _checkLodLadder: function(mapJson){
    var d = this.director;
    if(!d || !d.lodBands || !d.lodBands.length) return;
    var bands = d.lodBands, last = bands[bands.length - 1];
    var minLod = d.minLod;

    var src = mapJson.sources && mapJson.sources.height;
    var maxLod = src ? src.maxLod : null;
    if(maxLod != null && bands.length < (maxLod - minLod)){
      console.warn('[a-land] land-terrain lodBands has ' + bands.length + ' bands for render ' +
        'lods ' + minLod + '…' + maxLod + '; the ladder cannot reach the coarsest tile. ' +
        'Append ' + ((maxLod - minLod) - bands.length) + ' more (each roughly double the last).');
    }

    var size = mapJson.bounds && mapJson.bounds.size;
    if(size && size.length === 2){
      var diag = Math.sqrt(size[0] * size[0] + size[1] * size[1]);
      if(last < diag){
        console.warn('[a-land] land-terrain lodBands ends at ' + last + ' m but this world\'s ' +
          'far corner is ' + Math.round(diag) + ' m away, so the outermost ring saturates the ' +
          'ladder and gets no morph band — expect the horizon to pop. Extend the ladder past ' +
          Math.round(diag) + ' m (Compile Land emits a world-sized one).');
      }
    }
  },

  //--- the sun ----------------------------------------------------------------------------
  //A compiled build has to light itself. The editor authors #aland-sun / #aland-sky by hand
  //(editor/src/bridge/core.js) and drives them from core/sun-cycle.js — but that state used to
  //live only in the editor session, so every dist build shipped `defaultLightsEnabled: false`
  //and no light entity at all, and rendered black. map.json carries the sun now; this builds
  //the same pair from it.
  //
  //IT YIELDS. A sibling sky (a-starry-sky) is the better sun by every measure: it moves, it
  //owns the ambient, and its dome is real geometry SkyEnvironment can capture into a PMREM.
  //So ours is a fallback — and since that sibling adds its light many frames after load (its
  //assets and WASM worker have to come up first), "is one already there?" cannot be answered
  //once at boot. Build ours immediately so the first frames are lit, then stand down the
  //moment a foreign directional light appears.
  _installSun: function(mapJson){
    if(this.data.sun === 'off') return;
    var SC = ALand.core && ALand.core.SunCycle;
    if(!SC){
      console.warn('[a-land] core/sun-cycle.js is not loaded — no sun will be built ' +
        '(add it to the runtime script list)');
      return;
    }
    //No `sun` block = a map written before the sun was exported. SunCycle.DEFAULTS is a
    //perfectly good midday, and a lit world is a better default than a black one.
    this._sunParams = (mapJson && mapJson.sun) || {};
    var already = this._foreignSun();
    if(already){
      console.info('[a-land] scene already authors a directional light; leaving the sun to it');
      //THE OTHER HALF of _yieldSun's job, and the only place it can happen on this path: we
      //never build _sunEl here, and tick's poll is guarded on `if(this._sunEl)`, so _yieldSun
      //can never fire for a sibling that was up before us. Without this line a scene where
      //a-starry-sky wins the race keeps the skewed rig forever.
      this._anchorForeignSun(already);
      return;
    }

    var sceneEl = this.el.sceneEl, self = this;
    //castShadow stays off, exactly as in the editor: the terrain shadows itself analytically
    //from the horizon map, and object casters get their own cascades from TerrainSunCSM.
    var sunEl = document.createElement('a-entity');
    sunEl.setAttribute('id', 'aland-sun');
    sunEl.setAttribute('light', 'type: directional; castShadow: false');
    var skyEl = document.createElement('a-entity');
    skyEl.setAttribute('id', 'aland-sky');
    skyEl.setAttribute('light', 'type: ambient');
    sceneEl.appendChild(sunEl);
    sceneEl.appendChild(skyEl);
    this._sunEl = sunEl;
    this._skyEl = skyEl;

    //The light object3Ds don't exist until the entities initialize, so the sun can't be
    //placed at mount — place it the moment it can be.
    var place = function(){ self._applySun(); };
    if(sunEl.hasLoaded) place(); else sunEl.addEventListener('loaded', place, {once: true});
    if(skyEl.hasLoaded) place(); else skyEl.addEventListener('loaded', place, {once: true});
  },

  //Evaluate the state and push it at three. Colours go in as LINEAR rgb (setRGB), never as
  //the hex — the hex is sRGB, and confusing the two is a two-stop brightness error you can't
  //see coming.
  _applySun: function(){
    var SC = ALand.core && ALand.core.SunCycle;
    if(!SC) return null;
    var e = SC.evaluate(this._sunParams || {});
    this._sunState = e;

    if(this._sunEl && this._sunEl.object3D){
      //A directional light's direction is (position − target), and its target sits at the
      //world origin — so position = direction × 10 km IS the direction, independent of where
      //the terrain happens to live in world space.
      this._sunEl.object3D.position.set(e.direction.x * 1e4, e.direction.y * 1e4, e.direction.z * 1e4);
      var sun = this._sunEl.getObject3D('light');
      if(sun){ sun.color.setRGB(e.color.r, e.color.g, e.color.b); sun.intensity = e.intensity; }
    }
    if(this._skyEl){
      var sky = this._skyEl.getObject3D('light');
      if(sky){ sky.color.setRGB(e.ambient.r, e.ambient.g, e.ambient.b); sky.intensity = e.ambientIntensity; }
    }
    //Background + fog take the same state, so the horizon can never disagree with the light.
    //Poked directly rather than through setAttribute — re-initing the fog component rebuilds
    //every material in the scene.
    var so = this.el.sceneEl.object3D;
    if(so){
      if(so.background && so.background.isColor) so.background.setRGB(e.bg.r, e.bg.g, e.bg.b);
      if(so.fog && so.fog.color) so.fog.color.setRGB(e.bg.r, e.bg.g, e.bg.b);
    }
    return e;
  },

  //Any directional light in the scene that is not the one we built. Index 0 matters — the
  //cascades fit ONE direction and terrain.frag applies them to directionalLights[0] only —
  //so two suns is not "slightly wrong", it is the terrain shading against a sun the sky is
  //not drawing.
  _foreignSun: function(){
    var root = this.el.sceneEl && this.el.sceneEl.object3D;
    if(!root) return null;
    var ours = this._sunEl && this._sunEl.getObject3D && this._sunEl.getObject3D('light');
    var found = null;
    root.traverse(function(o){ if(!found && o.isDirectionalLight && o.visible && o !== ours) found = o; });
    return found;
  },

  //RE-ANCHOR A SIBLING'S SUN, or every shadow in the world points somewhere else.
  //
  //three.js has exactly one way to say where a directional light is: direction =
  //normalize(worldPos − target.worldPos). _applySun above relies on that — our target sits
  //at the origin, so position = direction × 10 km IS the direction, wherever the terrain
  //happens to live in world space.
  //
  //a-starry-sky breaks the invariant. Its LightingManager writes an ORIGIN-relative position
  //(a 5000 m sphere: `sourceLight.position.x = -RADIUS_OF_SKY * dominantPos.z`, and so on)
  //but sets `sourceLight.target = skyDirector.camera`. Subtracting a moving camera from an
  //origin-centred sphere only gives the sun back if the camera is AT the origin — true for
  //a demo scene built around 0,0,0, false for every a-land world, which spans 0..size. The
  //shipped greenfield build starts the camera 4193 m out against that 5000 m sphere: the
  //direction handed to the shader is off by 22–56°, and it SWINGS AS YOU FLY.
  //
  //That lands on the terrain self-shadow hardest. The horizon atlas is 24 azimuth bins of
  //15°, so a 30–56° azimuth error reads the skyline two to four bins away from the real sun
  //— shadows fall in a direction the sky is visibly not lit from. TerrainDirector._findSun
  //subtracts the same two world positions for the cascades, so objects get it too.
  //
  //Fix: give the light a target of our own, pinned at the world origin and never moved.
  //Order-independent (nothing per-frame to lose a race with) and camera-independent by
  //construction. A plain Object3D, so _foreignSun's isDirectionalLight traverse and the
  //director's _findSun both step straight over it.
  //
  //a-starry-sky has since fixed its rig (2026-09-26, branch camera-anchored-sun-light): it
  //owns a camera-following target named 'starry-sky-source-light-target'. That rig is
  //recognised below and left alone; the origin anchor is only for older builds.
  _anchorForeignSun: function(light){
    if(!light || light.userData.alandSunAnchored) return;
    var root = this.el.sceneEl && this.el.sceneEl.object3D;
    if(!root) return;

    //a-starry-sky after the fix (branch camera-anchored-sun-light): the light has a target of
    //its own that follows the camera, with the light kept 5000 m from it along the sun, so
    //position − target is already the exact direction. Pinning THAT target at the origin
    //would break it again (the position is camera-relative now), so keep the rig and only
    //take the shadow map, for the same reason as below.
    var t0 = light.target;
    if(t0 && t0.name === 'starry-sky-source-light-target'){
      light.castShadow = false;
      light.userData.alandSunAnchored = true;
      console.info('[a-land] sibling sun follows the camera correctly — keeping its rig, ' +
                   'dropping its shadow map');
      return;
    }

    //ONLY the broken rig. A light aimed at a static object is aimed there on purpose, and
    //re-pointing it at the origin would be us breaking someone else's scene. A camera is the
    //one target that cannot mean what it says, because it moves — so that, and only that, is
    //what we take over.
    //
    //Two ways to be the camera, and we need both. a-starry-sky assigns
    //`skyDirector.camera = self.parentComponent.el.sceneEl.camera`, so the usual case is
    //identity against the ACTIVE camera or one of its ancestors (A-Frame nests the three
    //camera under the entity's object3D, and either could be what a sibling grabbed). But
    //A-Frame also swaps sceneEl.camera as entities load, and a sibling that captured the
    //earlier one would then match nothing — so fall back on "is the target a camera at all",
    //which is the property that actually makes the rig wrong.
    var cam = this.el.sceneEl.camera, t = light.target, onCamera = !!(t && t.isCamera);
    for(var o = cam; o && !onCamera; o = o.parent){ if(o === t) onCamera = true; }
    if(!onCamera){
      console.info('[a-land] sibling sun aims at a fixed target — leaving its rig alone');
      light.userData.alandSunAnchored = true;
      return;
    }

    if(!this._sunAnchor){
      this._sunAnchor = new THREE.Object3D();
      this._sunAnchor.name = 'aland-sun-anchor';
      root.add(this._sunAnchor);        //must be in the graph, or matrixWorld never updates
    }
    light.target = this._sunAnchor;

    //And drop its shadow map. a-land shadows terrain from the horizon bake and objects from
    //TerrainSunCSM; a-starry-sky's own pass is 4096² framing a 100 m box around a moving
    //camera, which on a 4 km world is a wasted render that can also double-shadow whatever
    //is near the player through the stock lights_fragment_begin. Flipping castShadow bumps
    //three's lights-state hash and recompiles materials once — adoption is the moment for it.
    light.castShadow = false;
    light.userData.alandSunAnchored = true;
    console.info('[a-land] sibling sun re-anchored to the world origin ' +
                 '(its target was the camera, which skews the sun direction off-origin)');
  },

  _yieldSun: function(){
    if(!this._sunEl) return;
    //Once, not twice: _foreignSun is a full scene traverse, which is exactly why the caller
    //beats on it at 4 Hz rather than per frame.
    var foreign = this._foreignSun();
    if(!foreign) return;
    console.info('[a-land] a sibling authored a directional light — standing down the built-in sun');
    this._anchorForeignSun(foreign);
    var sceneEl = this.el.sceneEl;
    if(this._sunEl.parentNode === sceneEl) sceneEl.removeChild(this._sunEl);
    if(this._skyEl && this._skyEl.parentNode === sceneEl) sceneEl.removeChild(this._skyEl);
    this._sunEl = this._skyEl = null;
    //Drop the state too: with a real dome present SkyEnvironment should CAPTURE it, and a
    //non-null sun would keep steering it back to the synthesised path.
    this._sunState = null;
  },

  //TURN THE SHADOW MAP ON. Nothing else does.
  //
  //A-Frame's shadow system only calls setShadowMapEnabled(true) when one of ITS light or
  //shadow COMPONENTS registers a caster. Every caster in a-land is a raw three object —
  //LightInstancer builds PointLight/SpotLight directly, ObjectInstancer builds InstancedMeshes
  //directly — so A-Frame never learns a caster exists and renderer.shadowMap.enabled stays
  //false. `shadow="type: pcfsoft"` on the scene only configures the TYPE; it does not switch
  //the map on. The symptom is maddeningly specific: every part of the chain correct, rendering
  //into a shadow map that was never allocated, and no error anywhere.
  //
  //ON DEMAND, though. autoUpdate re-rasterizes every caster into every shadow-map face on
  //every frame forever, and a-land's casters are placed objects at every LOD with frustum
  //culling deliberately off, into up to two shadow lights (a PointLight being six cube faces).
  //Nothing in an a-land scene animates, and the director already has the invalidation signals
  //TerrainSunCSM needed for exactly the same reason.
  //The visitors' light pool, built (lights in the scene, shadow maps on). See the dynamicLights property.
  _ensureDynamicLights: function(){
    var DL = ALand.runtime.DynamicLights, sc = this.el.sceneEl, self = this;
    if(this._dynamicLights) return this._dynamicLights;
    if(!DL || !sc || !sc.renderer || !this.director || typeof THREE === 'undefined') return null;
    this._enableShadowMaps();
    this._dynamicLights = DL.create(THREE, sc.object3D, { shadows: this.data.dynamicShadows,
      renderer: function(){ return sc.renderer; } });
    this._dynamicLights.prepare();
    this.director.onLightShadowsDirty = function(){ if(self._dynamicLights) self._dynamicLights.othersDirty(); };
    return this._dynamicLights;
  },

  _enableShadowMaps: function(){
    var sceneEl = this.el.sceneEl;
    var r = sceneEl && sceneEl.renderer;
    if(!r || this._shadowsOn) return;
    this._shadowsOn = true;
    r.shadowMap.enabled = true;
    if(typeof THREE !== 'undefined') r.shadowMap.type = THREE.PCFSoftShadowMap;
    r.shadowMap.autoUpdate = false;
    //Whatever is already in the scene has never been rendered into the map — ask for one pass.
    r.shadowMap.needsUpdate = true;
    if(this.director && this.director.invalidateLightShadows) this.director.invalidateLightShadows();
    //Materials compiled before the map existed carry a program built without USE_SHADOWMAP.
    //Three rebuilds on a lights-state change but not on this one, so ask explicitly.
    sceneEl.object3D.traverse(function(o){
      if(!o.material) return;
      var m = Array.isArray(o.material) ? o.material : [o.material];
      for(var i = 0; i < m.length; i++) if(m[i]) m[i].needsUpdate = true;
    });
  },

  //--- the live half of the placed lights ---------------------------------------------------
  //lights.json sits next to map.json and is written by the light bake, which DECIDES the
  //live/baked split rather than leaving it to be re-derived (the rule needs the bake's own
  //state — see core/lights.bakeRole). Until now the compiler copied the file and nothing
  //read it, so a world's lamps simply did not exist in a dist build.
  //
  //`lights` are the ones to instantiate. `bakedAway` are ALREADY in tiles/light-gi and
  //lighting-probes.bin, and instantiating one double-counts it — the manifest says so in its
  //own `note`, and the mistake is invisible until it isn't. bakedBounce:true means only the
  //INDIRECT half was baked; that light stays at full intensity here and is not scaled down.
  _loadLights: function(){
    var LI = ALand.runtime && ALand.runtime.LightInstancer;
    if(!LI || !this.director) return;
    var self = this, base = String(this.data.src || '').replace(/[?#].*$/, '');
    var cut = base.lastIndexOf('/');
    var url = (cut === -1 ? '' : base.slice(0, cut + 1)) + 'lights.json';

    fetch(url).then(function(r){
      //404 is the ordinary case: a world with no lights, or one never light-baked.
      return r.ok ? r.json() : null;
    }, function(){ return null; }).then(function(doc){
      if(!doc || !doc.lights || !doc.lights.length) return;
      LI.sync(self.director, [{layerId: 'lights.json', instances: doc.lights}], {});
      //RE-SEAT ONCE THE GROUND EXISTS. A light with yMode 'relative' sits at ground height +
      //yOffset, and at map-ready the terrain has streamed nothing — getHeightAt answers for a
      //world that isn't there yet, so every relative light would hang at the wrong altitude
      //for the life of the page. redrop() is the same call the editor makes after a terrain
      //edit and re-resolves exactly those positions (plus their shadows).
      [800, 2500, 6000].forEach(function(ms){
        setTimeout(function(){ LI.redrop(self.director); }, ms);
      });
      console.info('[a-land] lights.json: ' + doc.lights.length + ' live, ' +
                   ((doc.bakedAway && doc.bakedAway.length) || 0) + ' baked away');
    })['catch'](function(err){
      console.warn('[a-land] lights.json load failed; continuing without placed lights', err);
    });
  },

  //--- wind -------------------------------------------------------------------------------
  //Bake the bend field around the camera, once per frame, and publish it to ObjectMaterial's
  //shared uniform bus so every adopted material reads the same one.
  //
  //ALLOCATED LAZILY, on the first frame something is actually set to sway. A world with no
  //foliage ticked — which is every world today, since config.wind has never been true — costs
  //one property read per frame and no GPU memory at all.
  //The sunlit water as a light source for the reflected-sun shimmer (ObjectMaterial's
  //WaterLightField; a-water WATER-TYPES Phase 9b). Nothing is built until a sibling has handed
  //caustics over and bound its water field, and nothing is baked while the viewer is under the
  //water: the shimmer is the map's only reader and it is an above-water effect.
  _tickWaterLight: function(){
    var R = ALand.runtime, sc = this.el.sceneEl;
    if(!sc || !sc.renderer || !R.WaterLightField || !R.TerrainMaterial || !R.TerrainMaterial.sharedWaterUniforms) return;
    var wc = R.waterCaustics;
    if(!wc) return;
    var W = R.TerrainMaterial.sharedWaterUniforms();
    if(!(W.caustics.u_causticsOn.value > 0.5)) return;
    //Above the water its reader is the glow; under it, a-water's light volume (the shadow of
    //islands, cliffs and objects on the water column, read at each point's surface crossing).
    var under = W.caustics.u_causticsUnder.value > 0.5;
    if(under ? !wc.volumeLight : !(wc.shimmer || wc.waterShadow)) return;
    if(!(W.field.u_waterFieldOn.value > 0.5)) return;
    if(!this._waterLight) this._waterLight = new R.WaterLightField({renderer: sc.renderer});
    this._waterLight.update();
  },

  _tickWind: function(time){
    if(this.data.wind === 'off') return;
    var sc = this.el.sceneEl;
    var R  = ALand.runtime, C = ALand.core;
    if(!sc || !sc.renderer || !C || !C.WindField || !R.WindBendField || !R.ObjectMaterial) return;

    if(!this._wind){
      //Nothing sways yet? Then build nothing. Checked on a throttle rather than every frame:
      //it is a scene traverse, and the answer changes only when someone ticks a checkbox.
      this._windScanT = (this._windScanT || 0) + 1;
      if(this._windScanT % 30 !== 0) return;
      if(!this._anythingSways()) return;

      var self = this;
      var wopts = this._windOptions();
      this._wind = C.WindField.create({
        seed: 1337,
        //The authored weather — mean speed, direction, gustiness. See _windOptions.
        daySpeedMs:  wopts.daySpeedMs,
        calmSpeedMs: wopts.calmSpeedMs,
        dirDeg:      wopts.dirDeg,
        gustIntensityRatio: wopts.gustIntensityRatio,
        //⚠ THE FIELD IS TOLD HOW FAST THE CALENDAR RUNS, so it can keep the wind real. At 8x the
        //sun crosses the sky eight times faster and the day's breeze builds eight times faster —
        //those are calendar things — but gusts still sweep past at the speed the air is actually
        //moving. Without this, an 8x world's 5 m/s breeze looks like a hurricane while still
        //reporting 5 m/s to every consumer that reads it. See WindField DEFAULTS.timeScale.
        timeScale: this.data.windTimeScale,
        //Terrain speed-up on ridges, shelter in the lee, channelling along valleys — all from
        //the injected height sampler, so this file never learns how the ground is stored. The
        //field is baked per texel, so shelterAt() runs on the GPU's side of nothing: it is the
        //CPU consumers (audio, physics) that will use it. See WIND.md's stashed section for
        //why the same socket takes a baked mean-flow solve later without changing anything.
        sampleHeight: function(x, z){
          return (self.director && self.director.getHeightAt) ? self.director.getHeightAt(x, z, 0) : 0;
        }
      });
      this._windField = new R.WindBendField({
        renderer: sc.renderer,
        wind: this._wind,
        resolution: this.data.windResolution,
        style: this.data.windStyle,
        styleAmp: this.data.windStyleAmp
      });
      //Publish by REFERENCE onto the bus, so one bake reaches every adopted material with no
      //per-material bookkeeping — the same trick the probe volume and the sun cascade use.
      var bus = R.ObjectMaterial.uniforms, u = this._windField.uniforms, k;
      for(k in u) if(bus[k]) bus[k].value = u[k].value;
    }

    var cam = sc.camera;
    var cx = 0, cz = 0;
    if(cam){ cam.getWorldPosition(this._windCam = this._windCam || new THREE.Vector3());
             cx = this._windCam.x; cz = this._windCam.z; }
    //One clock for everything — see _worldSeconds.
    this._windLastTime = time;
    this._windField.update(this._worldSeconds(time), cx, cz);
    var bus2 = ALand.runtime.ObjectMaterial.uniforms;
    if(bus2.u_alandWindOn) bus2.u_alandWindOn.value = 1;
  },

  //THE WIND, for anything on the CPU that needs it. Nothing in a-land hosts echo-engine — the
  //HOST page does — so the audio integration is one line on the host's side and this is the
  //half a-land owes it:
  //
  //    var w = document.querySelector('a-land-terrain').components['land-terrain'].getWind();
  //    if(w) echo.setContext({ wind: w.speedMs });        // ⚠ METRES PER SECOND
  //
  //echo's emitter gates (windEnabled/windMin/windMax) are m/s, and so is this — see
  //AmbienceLibrary.WIND_UNIT. Nothing errors if the units disagree, which is exactly why both
  //ends now say so out loud.
  //
  //Returns null until something in the world is set to sway, because the field is allocated
  //lazily; a host should treat that as "unknown" and leave echo permissive, not as "calm".
  getWind: function(){
    if(!this._wind) return null;
    return this._wind.state(this._worldSeconds(this._windLastTime || 0));
  },

  //THE ONE CLOCK. Everything about the wind reads from it: the diurnal state, the advection
  //phases, the convolution's tap offsets. They cannot be separate clocks — Taylor's hypothesis
  //ties the field's motion to the integral of the mean wind over time, so a field advancing on
  //a different clock from the wind that carries it is not a field of anything.
  _worldSeconds: function(msSinceStart){
    return this.data.windHour * 3600 + (msSinceStart / 1000) * this.data.windTimeScale;
  },

  //THE SOURCE LIST. Three pieces, each of which lives where it belongs: WindSourceScan reads
  //the world (it knows the instancer and the splat), WindVoices decides which of them get a
  //voice and where (pure rules, node-testable), and the caller turns those into sound (it
  //knows echo). This method is only the wiring.
  //
  //Built lazily on first ask, like the field itself — a world nobody listens to allocates
  //nothing.
  _windSources: function(x, z, opts){
    if(!this._wind || !this.director) return EMPTY_SOURCES;
    var R = ALand.runtime, C = ALand.core;
    if(!R.WindSourceScan || !C.WindVoices) return EMPTY_SOURCES;
    if(!this._windScan){
      this._windScan = R.WindSourceScan.create(this.director, this._windEnv || null);
      this._loadWindEnv();
      this._windVoices = C.WindVoices.create(opts && opts.voices);
      this._windCreak = C.WindCreak ? C.WindCreak.create() : null;
      this._windPlants = {};
    }
    var vo = this._windVoices.options;
    var self = this;
    var t = this._worldSeconds(this._windLastTime || 0);
    var dt = (this._windLastTime - (this._windSrcT || this._windLastTime)) / 1000;
    this._windSrcT = this._windLastTime;

    //With a baked wind environment, the live instance sweep only has to find the NEAR trees
    //(the clusters come from the bake), so it need not reach out to clusterRadiusM.
    var cells = this._windScan.scanCells ? this._windScan.scanCells(x, z, vo.clusterRadiusM) : null;
    var reach = (cells && cells.length) ? vo.nearRadiusM * (1 + vo.hysteresis) + 2 : vo.clusterRadiusM;
    var cands = this._windScan.scanObjects(x, z, reach, false);
    var ground = this._windScan.scanGround(x, z, dt > 0 ? dt : 0, vo.sectors);
    //Walls, if the listener is in a gorge: they ride the ground tier as 'canyon' sources.
    var st0 = this._wind.state(t);
    var walls = this._windScan.scanTerrain ? this._windScan.scanTerrain(x, z, dt > 0 ? dt : 0, vo.sectors, st0.dirDeg) : null;
    if(walls && walls.length){
      var all = this._windGroundAll || (this._windGroundAll = []);
      all.length = 0;
      for(var gi = 0; gi < ground.length; gi++) all.push(ground[gi]);
      for(var wi = 0; wi < walls.length; wi++) all.push(walls[wi]);
      ground = all;
    }

    var voices = this._windVoices.update({
      listener: { x: x, y: 0, z: z },
      candidates: cands,
      cells: cells,
      ground: ground,
      state: st0,
      //⚠ THE LOCAL FIELD, SAMPLED AT EACH EMITTER — not the free stream. This is what makes a
      //hollow quiet and a ridge roar (shelterAt is folded into windAt), and it is also, for
      //nothing extra, why the upwind treeline sings before the downwind one: a gust front is a
      //real structure crossing the world at the wind speed, and forty metres apart is several
      //seconds apart. A single free-stream number could not produce that at any price.
      windAt: function(wx, wz){ return self._wind.windAt(wx, wz, t); },
      //…and the local MEAN at the same point: shelter without the gust, so echo can keep a
      //hollow-vs-ridge difference at full strength while softening each recipe's gusts.
      meanAt: function(wx, wz){
        var sh = self._wind.shelterAt ? self._wind.shelterAt(wx, wz, st0.dirDeg) : null;
        return st0.speedMs * (sh && sh.speedScale >= 0 ? sh.speedScale : 1);
      },
      //The plant's own response rate, from the fitted law rather than from a guess — grass
      //near 3 Hz, a 15 m tree near 0.35 Hz. Same law the shader's sway is built on, so what
      //you hear and what you see fluctuate together.
      fluctHzFor: C.WindField.naturalHzForHeight
    });

    //THE CREAK, stamped onto the near, tall voices. This is the only consumer of
    //WindField.createOscillator() — a stateless bend cannot say that a trunk has just turned
    //over, and turning over is what a creak IS. See core/wind-creak.
    if(this._windCreak){
      var wf = this._wind, plants = this._windPlants;
      this._windCreak.step(voices, dt > 0 ? dt : 0.016, function(px, pz, h){
        //`plant` is per HEIGHT, not per instance — every 12 m tree has the same dynamics — so
        //they are cached by rounded height rather than rebuilt per tree per frame.
        var key = Math.round(h * 4);
        var p = plants[key] || (plants[key] = wf.plantForHeight(h, 4));
        return wf.bendAt(px, pz, t, p);
      }, wf);
    }
    return voices;
  },

  //FOOTPRINTS. The world's own listener on its contact bus (a-land-avatar-contract §5a): one
  //ImpressionField (a list of prints, drawn on the GPU into a 5 mm window and a 3 cm one round the
  //visitor), made on the first contact that could print and handed to the director. Steps without a baked sole press the old ellipse; an avatar that bakes its
  //soles (a-loveable-avatar FootprintBake) sends 'footprint' contacts carrying them, and its wet soles
  //leave water on stone (ImpressionField's banner). Someone else's field on the director (the editor's
  //walk-test capsule brings its own) is left alone.
  _footprint: function(evt){
    if(!evt || !this.data.footprints || !this.director) return;
    var IF = ALand.runtime.terrain && ALand.runtime.terrain.ImpressionField;
    if(!IF || !isFinite(evt.x) || !isFinite(evt.z)) return;
    var f = this._prints;
    var held = this.director._impressionField;
    if(held && held !== f) return;
    if(!f){
      if(!evt.movement && !evt.print) return;
      f = this._prints = new IF({ maxHoldS: this.data.footprintHold });
      f.center(evt.x, evt.z);
    }
    if(!held && this.director.setImpressionField) this.director.setImpressionField(f);
    var px = evt.print && isFinite(evt.print.x) ? evt.print.x : evt.x;
    var pz = evt.print && isFinite(evt.print.z) ? evt.print.z : evt.z;
    f.follow(px, pz);
    f.stamp(evt);
  },
  //The water a footfall actually stands in: `water` (the tiles' answer at its x, z) unless a-land's
  //ground `g` (getGroundAt) put the foot on a deck or object surface clear of the surface — a
  //bridge over a river is dry underfoot. Terrain footing (the bed, the water plane) keeps it.
  //See the `contacts` bus above.
  WATER_CLEAR_M: 0.15,
  _waterForFoot: function(water, g){
    if(!water || !g || !g.surfaceId || g.surfaceId === 'terrain') return water || null;
    if(!isFinite(water.level) || !isFinite(g.y)) return water;
    return g.y > water.level + this.WATER_CLEAR_M ? null : water;
  },
  //The water under a point, in the contact bus's shape (see `contacts` above). null = dry or
  //not streamed yet.
  _waterUnder: function(x, z){
    var w = this.director && this.director.getWaterAt ? this.director.getWaterAt(x, z) : null;
    if(!w) return null;
    var sim = this.director.mapJson && this.director.mapJson.simulation;
    var B = sim && sim.bodies, bi = w.body, kind = 'river';
    if(bi !== null && bi !== undefined && B && B[bi]) kind = B[bi].kind === 'ocean' ? 'ocean' : 'lake';
    var vx = +w.vx || 0, vz = +w.vz || 0;
    return { depth: w.depth, level: w.level, flowX: vx, flowZ: vz, flowMS: Math.sqrt(vx * vx + vz * vz),
             energy: +w.energy || 0, body: kind, bodyIndex: bi == null ? null : bi, type: w.type };
  },

  //THE WATER SOURCE LIST. WaterEnv holds the baked noisy cells, WaterVoices picks and bins
  //them (pure rules), echo's WaterLayer plays them. Built lazily on first ask, like wind.
  //
  //Gated on movement: the list only changes when the listener moves (the water itself is a
  //steady state), so it is recomputed after 1.5 m of travel or half a second, and the same
  //array is handed back in between — the per-frame cost is a distance check.
  _waterSources: function(x, z){
    if(!this.director) return EMPTY_SOURCES;
    var C = ALand.core, WE = ALand.runtime.terrain && ALand.runtime.terrain.WaterEnv;
    if(!C.WaterVoices || !WE) return EMPTY_SOURCES;
    if(!this._waterVoices){
      this._waterVoices = C.WaterVoices.create();
      var sim = this.director.mapJson && this.director.mapJson.simulation;
      this._waterFallGroups = C.WaterVoices.groupFalls(WE.fallsFromSimulation(sim),
                                                       this._waterVoices.options.fallMergeM,
                                                       this._waterVoices.options.fallSpanM);
      this._loadWaterEnv();
    }
    var now = (typeof performance !== 'undefined' ? performance.now() : Date.now());
    var last = this._waterAsk;
    if(last && this._waterList && last.env === this._waterEnv &&
       (x - last.x) * (x - last.x) + (z - last.z) * (z - last.z) < 2.25 && now - last.t < 500){
      return this._waterList;
    }
    this._waterAsk = { x: x, z: z, t: now, env: this._waterEnv };
    var list = this._waterVoices.update({
      listener: { x: x, z: z }, env: this._waterEnv || null, fallGroups: this._waterFallGroups
    });
    //PRIORITY ORDER, because echo's adapter hands out voice ids first come first served and
    //skips the rest without a word: falls (few, loud, the landmark), then the sea and lakes,
    //then the river clusters.
    var shore = this._shoreSources(x, z, now), falls = [], rest = [];
    for(var i = 0; i < list.length; i++) (list[i].cls === 'fall' ? falls : rest).push(list[i]);
    this._waterList = falls.concat(shore, rest);
    return this._waterList.length ? this._waterList : EMPTY_SOURCES;
  },

  //STILL WATER'S EDGE: cls 'surf' where the terrain crosses the ocean's level, cls 'lap' where a
  //lake body's water tiles meet dry ground (core/shore-voices), scanned live — no bake. Its own,
  //slower gate (3 m or a second): a few thousand samples a scan. Empty for a world with neither.
  _shoreSources: function(x, z, now){
    var SV = ALand.core.ShoreVoices, dir = this.director;
    if(!SV || !dir || !dir.getHeightAt) return EMPTY_SOURCES;
    var sim = dir.mapJson && dir.mapJson.simulation;
    if(this._shoreSea === undefined){
      this._shoreSea = SV.seaLevelOf(dir.mapJson);
      var B = (sim && sim.bodies) || [];
      this._shoreHasLakes = B.some(function(b){ return b && b.kind === 'lake' && b.areaM2 >= SV.DEFAULTS.minLakeAreaM2; });
    }
    if(this._shoreSea === null && !this._shoreHasLakes) return EMPTY_SOURCES;
    var last = this._shoreAsk;
    if(last && this._shoreList && (x - last.x) * (x - last.x) + (z - last.z) * (z - last.z) < 9 && now - last.t < 1000){
      return this._shoreList;
    }
    if(!this._shoreVoices) this._shoreVoices = SV.create();
    this._shoreAsk = { x: x, z: z, t: now };
    var bodies = (sim && sim.bodies) || [];
    this._shoreList = this._shoreVoices.update({
      listener: { x: x, z: z }, seaLevel: this._shoreSea === null ? NaN : this._shoreSea,
      heightAt: function(px, pz){ return dir.getHeightAt(px, pz, NaN); },
      lakes: bodies,
      lakeAt: this._shoreHasLakes && dir.getWaterAt && dir.waterKnownAt ? function(px, pz){
        var w = dir.getWaterAt(px, pz);
        if(w) return (w.body !== null && w.body !== undefined && bodies[w.body] && bodies[w.body].kind === 'lake') ? w.body : -1;
        return dir.waterKnownAt(px, pz) ? -1 : NaN;
      } : null
    });
    return this._shoreList;
  },

  //map.json `sound.waterEnv` → water-env.bin, fetched once on first ask. Its falls replace the
  //simulation-derived ones (same source data, but baked together with the cells).
  _loadWaterEnv: function(){
    if(this._waterEnvAsked) return;
    this._waterEnvAsked = true;
    var WE = ALand.runtime.terrain && ALand.runtime.terrain.WaterEnv;
    var snd = this.director && this.director.mapJson && this.director.mapJson.sound;
    var spec = snd && snd.waterEnv;
    var self = this, base = String(this.data.src || '').replace(/[?#].*$/, '');
    var cut = base.lastIndexOf('/'), dir = cut === -1 ? '' : base.slice(0, cut + 1);
    var rel = function(u){ return /^https?:|^\//.test(u) ? u : dir + u; };
    if(snd && snd.waterRecipes){
      fetch(rel(snd.waterRecipes)).then(function(r){ return r.ok ? r.json() : null; }, function(){ return null; })
        .then(function(doc){ if(doc && doc.recipes) self._waterRecipes = doc; }, function(){});
    }
    if(!WE || !spec || !spec.url) return;
    fetch(rel(spec.url)).then(function(r){ return r.ok ? r.arrayBuffer() : null; }, function(){ return null; })
      .then(function(buf){
        var env = buf ? WE.parse(buf) : null;
        if(!env){ if(buf) console.warn('[a-land] ' + spec.url + ' is not a water environment this runtime reads'); return; }
        self._waterEnv = env;
        if(env.falls && env.falls.length && ALand.core.WaterVoices){
          var vo = self._waterVoices.options;
          self._waterFallGroups = ALand.core.WaterVoices.groupFalls(env.falls, vo.fallMergeM, vo.fallSpanM);
        }
        console.info('[a-land] water sound environment: ' + env.n + ' moving-water cells of ' +
                     env.header.cellM + ' m, ' + (env.falls || []).length + ' falls');
      });
  },

  //The baked wind environment (runtime/terrain/WindEnv), named by map.json's
  //`sound.windEnv` and written by ⌘B beside it. Fetched ONCE, the first time anything asks for
  //wind sources — a world nobody listens to never downloads it. Absent, unreadable or a
  //version this runtime does not know: the scan simply keeps reading the world live.
  _loadWindEnv: function(){
    if(this._windEnvAsked) return;
    this._windEnvAsked = true;
    var WE = ALand.runtime.terrain && ALand.runtime.terrain.WindEnv;
    var spec = this.director && this.director.mapJson && this.director.mapJson.sound &&
               this.director.mapJson.sound.windEnv;
    var self = this, base = String(this.data.src || '').replace(/[?#].*$/, '');
    var cut = base.lastIndexOf('/');
    //The world's own recipes ride the same lazy moment, independent of the env.
    var rspec = this.director && this.director.mapJson && this.director.mapJson.sound &&
                this.director.mapJson.sound.windRecipes;
    if(rspec){
      var rurl = /^https?:|^\//.test(rspec) ? rspec : (cut === -1 ? '' : base.slice(0, cut + 1)) + rspec;
      fetch(rurl).then(function(r){ return r.ok ? r.json() : null; }, function(){ return null; })
        .then(function(doc){
          if(doc && doc.recipes){ self._windRecipes = doc; console.info('[a-land] world wind recipes: ' + Object.keys(doc.recipes).join(', ')); }
        }, function(){ console.warn('[a-land] ' + rspec + ' is not valid JSON; using echo\'s default wind recipes'); });
    }
    if(!WE || !spec || !spec.url) return;
    var url = /^https?:|^\//.test(spec.url) ? spec.url : (cut === -1 ? '' : base.slice(0, cut + 1)) + spec.url;
    fetch(url).then(function(r){ return r.ok ? r.arrayBuffer() : null; }, function(){ return null; })
      .then(function(buf){
        var env = buf ? WE.parse(buf) : null;
        if(!env){ if(buf) console.warn('[a-land] ' + spec.url + ' is not a wind environment this runtime reads; reading the world live'); return; }
        self._windEnv = env;
        if(self._windScan && self._windScan.setEnv) self._windScan.setEnv(env);
        console.info('[a-land] wind environment: ' + env.header.nx + '×' + env.header.nz + ' cells of ' + env.header.cellM + ' m');
      });
  },

  //The field itself, for a host that wants the vector at a point (footsteps, cloth, a sail)
  //rather than the mean. Same object the GPU bake is driven from, so the two cannot disagree.
  getWindField: function(){ return this._wind || null; },

  //Does anything in this world sway? Asked of the INSTANCER's asset table rather than of the
  //scene graph or of the whole library: the graph can carry tens of thousands of instances of
  //assets that all say no, and the library can hold assets that were never placed. What the
  //instancer holds is exactly "assets this world actually uses", which is the question.
  _anythingSways: function(){ return this._swayingAssets().length > 0; },

  //Which of them, and how tall — the height is what decides everything else about a plant, so
  //it is the number worth printing next to the name.
  _swayingAssets: function(){
    var inst = this.director && this.director._objectInstancer;
    var by = inst && inst._byAsset, out = [];
    if(!by) return out;
    for(var id in by){
      if(!by.hasOwnProperty(id)) continue;
      var e = by[id], a = e && e.assetRef;
      if(a && a.config && a.config.wind)
        out.push(id + ' (' + (e.spanY * (e.baseScale || 1)).toFixed(1) + ' m)');
    }
    return out;
  },

  tick: function(time, timeDelta){
    if(this.data.dynamicLights && !this._dynamicLights && this.director) this._ensureDynamicLights();
    if(this.director) this.director.tick(time, timeDelta);
    if(this._prints){
      this._prints.maxHoldS = Math.max(0, +this.data.footprintHold || 0);
      this._prints.tick((timeDelta || 0) / 1000);
    }
    this._tickWind(time);
    //The underwater current's clock (ObjectMaterial.setCurrent). Not behind data.wind: kelp
    //sways in a world with the wind switched off.
    var OMc = ALand.runtime.ObjectMaterial;
    if(OMc && OMc.setCurrentTime) OMc.setCurrentTime((time || 0) / 1000);
    this._tickWaterLight();

    //Keep the reflected sky in step with the real one. SkyEnvironment finds a sibling's sky
    //dome by itself (a-starry-sky adds its atmosphere to the scene only once its assets and
    //WASM worker are up, which is many frames after load) and captures it into the PMREM that
    //terrain and objects reflect.
    //
    //Ticking it here rather than off a sun-change callback is deliberate: a captured sky runs
    //on ITS OWN clock — a-starry-sky has its own time, moon phase and weather, and a-land is
    //not told when any of them move. The recapture is throttled inside SkyEnvironment, so the
    //cost of asking every frame is one comparison; without a sky source present it is a
    //couple of null checks and nothing else.
    var SE = ALand.runtime && ALand.runtime.SkyEnvironment;
    var sc = this.el.sceneEl;
    if(!SE || !sc || !sc.renderer || !sc.object3D) return;

    //~4 Hz. A cubemap render of the atmosphere plus a PMREM pass is far too much to spend
    //every frame, and a sky changes visibly over minutes, not milliseconds. Between ticks of
    //this timer update() early-outs on its own throttle, so calling it every frame costs a
    //handful of null checks — which is also what keeps the dome DETECTION alive for the many
    //frames before a-starry-sky has finished loading.
    //
    //ONLY invalidate while actually capturing. A forced rebuild is the capture path's change
    //signal because it has no other one; the synthesised path already throttles on the sun
    //signature. Forcing it unconditionally would leave the flag stuck true whenever no dome
    //is present (update() cannot clear it without a sun to build from), and the editor's
    //setSun — which passes a real sun — would then rebuild on EVERY frame of a slider drag.
    this._skyT = (this._skyT || 0) + (timeDelta || 0);
    if(this._skyT > 250){
      this._skyT = 0;
      if(SE.isCapturing()) SE.invalidate();

      //SWEEP FOR MATERIALS THAT MISSED THE SI MAGNITUDES. Every ~2 s, not every beat: this is a
      //full scene traverse and the graph can carry tens of thousands of instances.
      //
      //A one-shot at load is not enough. Materials arrive late — merged hair built after a
      //character loads, a decimated shadow stand-in, a streamed prop, a variant cloned on first
      //use — and every one that misses this is lit at a-starry-sky's ~4 units while being
      //exposed for ~100,000 lux. That is not "a bit dark", it is a black silhouette that
      //mysteriously reappears at night. Cheap insurance against a failure mode with no error.
      this._sweepT = (this._sweepT || 0) + 250;
      if(this._sweepT >= 2000){
        this._sweepT = 0;
        var OM2 = ALand.runtime.ObjectMaterial;
        if(OM2 && OM2.sweepPhotometry && sc.object3D){
          var got = OM2.sweepPhotometry(sc.object3D);
          if(got) console.info('[a-land] SI magnitudes handed to ' + got + ' newly-seen material(s)');
        }
      }
      //Same 4 Hz beat: a sibling's directional light can arrive at any frame, and a full
      //scene traverse is not something to do per frame with 30k instances in the graph.
      if(this._sunEl) this._yieldSun();
    }

    //The SUN, not null. update() bails immediately without one unless a real dome is present
    //to capture (SkyEnvironment.js: `if(!sun) return false`, twice), so passing null here made
    //the synthesised-environment fallback UNREACHABLE from the runtime path — a compiled build
    //with no sibling sky got no scene.environment and u_envOn stayed 0. Null is still the
    //right answer once we have yielded to a dome: that path captures, and does not want a sun
    //steering it back to synthesis.
    SE.update(sc.renderer, sc.object3D, this._sunState || null);

    this._applyPhotometry(sc, SE);
  },

  //TIME OF DAY, for sound: 'dawn' | 'day' | 'dusk' | 'night', or null while unknown. echo's
  //a-sound reads it off api.getTimeOfDay() into the condition context, so a playlist or
  //emitter limited to Night is silent at noon — before this nothing in a shipped world told
  //echo the time, and every time-limited sound played around the clock.
  //
  //Whether the sun is RISING is what splits Dawn from Dusk. Our own sun knows exactly (its
  //`time` climbs to 0.5 at culmination). A sibling sky on its own clock only shows us an
  //altitude, so the trend is read off that: the direction is decided once the altitude has
  //moved TOD_TREND_RAD from where it was last decided, and held between decisions. A paused
  //sky never moves, so its trend stays unknown and twilight answers null (permissive).
  _trackTimeOfDay: function(alt){
    var SC = ALand.core && ALand.core.SunCycle;
    if(!SC) return;
    var rising = null;
    if(this._sunState && typeof this._sunState.altitude === 'number'){
      var t = this._sunParams && this._sunParams.time;
      rising = (typeof t === 'number' ? t : SC.DEFAULTS.time) < 0.5;
    } else {
      var TOD_TREND_RAD = 0.05 * Math.PI / 180;
      var tr = this._todTrend || (this._todTrend = { alt: alt, rising: null });
      if(Math.abs(alt - tr.alt) > TOD_TREND_RAD){ tr.rising = alt > tr.alt; tr.alt = alt; }
      rising = tr.rising;
    }
    this._timeOfDay = SC.period(alt, rising);
  },

  //--- a-land as the photometric authority ----------------------------------------------------
  //
  //Everything in an a-land scene is already SI except the sun and the sky. `core/lights.js:9-13`
  //is explicit that authored point/spot intensity IS candela and area IS nits, handed to three
  //untouched; LightBake works in lux and terrain.frag reads `bakedIrr` in lux. Only
  //a-starry-sky's directional light is different — it carries an intensity of a few units picked
  //to look right against a fixed `exposure: 1`, which is why a default 100 cd bulb has always
  //out-lit the noon sun by about 25x.
  //
  //WE DO NOT WRITE THE SIBLING'S LIGHT. The obvious fix is to overwrite sourceLight.intensity
  //with lux, and it is wrong: a-water reads that same object
  //(a-water/src/js/ocean-system/components/ocean-grid.js:2123, :3407) and grades it with its own
  //frozen ACES — ocean-grid.js:892 is a raw ShaderMaterial that never includes
  //<tonemapping_fragment> — so it cannot expose-compensate and a 10^4 change turns the sea
  //white. Instead a-land substitutes its own lux for directionalLights[0].color INSIDE ITS OWN
  //shaders (terrain.frag's dlColor, ObjectMaterial's _sunLitChunk). Direction still comes from
  //the sky, re-anchored by _anchorForeignSun; only magnitude is ours.
  //
  //THAT ALSO REMOVES THE ORDERING PROBLEM. a-starry-sky rewrites its light's intensity and its
  //hemispheres every tick, so anything we wrote into them would have to be re-applied after it,
  //and A-Frame's tick order across two libraries is not contractual. Uniforms are read at draw
  //time, so there is no race to lose.
  //
  //EXPOSURE IS SAFE TO DRIVE, for the same reason the sea is not: nothing outside a-land's own
  //surfaces goes through three's tone mapping. The dome bakes its own sRGB+ACES with no exposure
  //term, the sun and moon discs are toneMapped:false, the fog chunk is hand-rolled, and a-water
  //grades itself. So renderer.toneMappingExposure moves a-land and nothing else.
  _applyPhotometry: function(sc, SE){
    var SP = ALand.runtime && ALand.runtime.SkyPhotometry;
    if(!SP) return;

    //The sun's altitude. Our own state when we have one; otherwise a-starry-sky's clock, because
    //a captured scene runs on its time and not ours.
    //
    //⚠ ASK SkyEnvironment, DO NOT CALL getSunPosition() HERE. Before a-starry-sky's renderers
    //come up, StarrySky.Methods.getSunPosition is a placeholder that reads
    //`() => new Vector3` — a bare Vector3, not THREE.Vector3 — so it does not return a bad
    //value, it THROWS ReferenceError out of the middle of our tick. That is a defect in the
    //shipped v1.2.0 build, it is not ours to fix, and `typeof ... === 'function'` does not
    //detect it because the stub is a function too. SkyEnvironment.skyAltitude() owns the
    //try/catch and the readiness check; keeping a second copy here is how the two drift.
    var alt = null;
    if(this._sunState && typeof this._sunState.altitude === 'number'){
      alt = this._sunState.altitude;
    } else if(SE && typeof SE.skyAltitude === 'function'){
      alt = SE.skyAltitude();
    }
    //Null means "nobody can say yet" — and it must not become 0, which is a real altitude
    //(sunset) and would meter the whole world for dusk while the sky is still loading.
    if(alt === null) return;
    this._trackTimeOfDay(alt);

    //THE MOON IS NOT OPTIONAL, and leaving it out did not merely lose moonlight — it DELETED it.
    //a-starry-sky shares one shadow-casting directional light between the sun and the moon and
    //switches which one it represents after dark (LightingManager's dominantLightIsSun). We
    //substitute our own lux into directionalLights[0], so with no moon term evaluate() reports
    //directIsSun forever, directLuxRGB goes to (0,0,0) at night, and we write that zero over
    //what is actually the moon. The result is a night with no direct light at all.
    var moon = (SE && typeof SE.skyMoon === 'function') ? SE.skyMoon() : null;
    var b = SP.evaluate({
      sunAltitude: alt,
      moonAltitude: moon ? moon.altitude : -1,
      moonPhase: moon ? moon.phase : Math.PI
    });
    if(!b || !isFinite(b.exposure) || b.exposure <= 0) return;
    this._budget = b;

    var TM = ALand.runtime.TerrainMaterial, OM = ALand.runtime.ObjectMaterial;
    if(TM && TM.setSunLux) TM.setSunLux(b.directLuxRGB);
    if(OM && OM.setSunLux) OM.setSunLux(b.directLuxRGB);

    //EVERY FRAME, not once. A-Frame's renderer system applies `exposure` from the scene
    //attribute in its own update(), so a single write is silently reverted the next time
    //anything calls setAttribute('renderer', ...) — which the editor does. One float assignment
    //is free and idempotent.
    //
    //Smoothed in EV, not in exposure: exposure is 1/2^EV, so a linear ramp between two exposures
    //spends most of its time near the dark end and reads as a lurch rather than an adaptation.
    var target = b.ev100;
    //One exposure for ground and sky: never draw the ground brighter than the captured dome that
    //lights it (SkyPhotometry.skyMatchFloorEV — binds only at twilight). Only with a real,
    //un-graded dome: the synthesised editor sky has no exposure of its own to disagree with.
    if(SE && SE.isCapturing && SE.isCapturing() && SE.isUngraded && SE.isUngraded() && SP.skyMatchFloorEV){
      var es = SE.envScale();
      var floorEV = es ? SP.skyMatchFloorEV(0.2126 * es[0] + 0.7152 * es[1] + 0.0722 * es[2]) : null;
      if(floorEV !== null && target < floorEV) target = floorEV;
      this._skyMatchEV = floorEV;
    }
    //A visitor's torch is part of what the eye sees (DynamicLights, EXPOSURE): its light is ADDED to the sky's in the
    //meter, by how much of the view it fills. A small bright patch barely closes the eye and the moonlit night round
    //it stays; a beam that fills the view closes it, or everything in it is white.
    //First the torch is drawn as an eye adapted to this night sees it (DynamicLights, PERCEIVED), then metered as drawn.
    if(this._dynamicLights && this._dynamicLights.adapt) this._dynamicLights.adapt(target);
    var torchEV = this._dynamicLights && this._dynamicLights.exposureEV ? this._dynamicLights.exposureEV() : null;
    if(torchEV !== null && isFinite(torchEV)){
      var DLX = ALand.runtime.DynamicLights && ALand.runtime.DynamicLights.EXPOSURE, keep = DLX && DLX.LOCAL >= 0 ? DLX.LOCAL : 1;
      target += keep * (Math.log(1 + Math.pow(2, torchEV - target)) / Math.LN2);
    }
    this._torchEV = torchEV;
    this._evTarget = target;
    if(typeof this._evShown !== 'number' || !isFinite(this._evShown) || this._curtain) this._evShown = target;
    else this._evShown += (target - this._evShown) * 0.08;

    var e = 1 / (1.2 * Math.pow(2, this._evShown));
    //Last-ditch: a NaN here is a black frame with no error message anywhere.
    if(isFinite(e) && e > 1e-9 && e < 1e4) sc.renderer.toneMappingExposure = e;
  },

  //The photometric state a-land is currently lighting itself with. Deliberately the same field
  //names a-starry-sky's own getLightingBudget() publishes on its unmerged branches, so the
  //calibration rig can read either source without knowing which one it got.
  lightingBudget: function(){ return this._budget || null; }
});
