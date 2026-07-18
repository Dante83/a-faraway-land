//<a-land-terrain> wrapper component.
//Phase C: instantiates the TerrainDirector and forwards tick + api.

AFRAME.registerComponent('land-terrain', {
  schema: {
    src: {type: 'string', default: ''},
    //LOD tuning. minLod: finest quadtree level (negative = sub-tile nodes;
    //each step halves near-camera vertex spacing). lodBands: max distance
    //per LOD ring, indexed from minLod, strictly ascending — prepend a band
    //when lowering minLod so only the near field densifies (shifting the
    //whole ladder ~4x-es the triangle count). patchResolution: shared vertex
    //grid per patch; global, so only the FIRST terrain entity can set it.
    //Pre-2026-07 behavior: minLod -3, patchResolution 64, lodBands 40,80,...
    minLod: {type: 'int', default: -4},
    lodBands: {type: 'array', default: ['20', '40', '80', '160', '320', '640', '1280', '2560']},
    patchResolution: {type: 'int', default: 128}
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

      self.director = new ALand.runtime.director.TerrainDirector({
        sceneEl: sceneEl,
        parentObject3D: self.el.object3D,
        camera: camera,
        mapUrl: self.data.src,
        minLod: self.data.minLod,
        lodBands: bandsValid ? lodBands : undefined
      });

      //Public api surface for sibling a-* components (and the editor, which is
      //a sibling that happens to be the same project). All lookups are optional
      //and null-safe; a-land works standalone if no siblings are present.
      //Contact bus — the avatar→world event seam (a-land-avatar-contract §5). The
      //avatar EMITS body/ground contacts (step/land/slide/sit/…); a-land systems
      //listen (footprint impressions) and so can siblings (echo-engine foley).
      //Dumb synchronous fan-out; a throwing listener never breaks the others.
      var _contactFns = [];
      var contacts = {
        on: function(fn){ if(_contactFns.indexOf(fn) === -1) _contactFns.push(fn); },
        off: function(fn){ var i = _contactFns.indexOf(fn); if(i !== -1) _contactFns.splice(i, 1); },
        emit: function(evt){
          for(var i = 0; i < _contactFns.length; i++){
            try { _contactFns[i](evt); } catch(e){ console.error('[a-land] contact listener failed:', e); }
          }
        }
      };

      self.api = {
        isReady: function(){ return self.director.isReady(); },
        getHeightAt: function(x, z){ return self.director.getHeightAt(x, z); },
        getNormalAt: function(x, z){ return self.director.getNormalAt(x, z); },
        //Sound (echo-engine) read: painted material coverage at a world point,
        //{ materialName: weight } or null. Drives surface absorption + biome selection.
        getMaterialMaskAt: function(x, z){ return self.director.getMaterialMaskAt(x, z); },
        //Navmesh/avatar reads (a-land-avatar-contract) — all null-safe: without the
        //relevant bake/export each answers null (or derives live) and the consumer
        //degrades. getGroundAt is THE query: multi-level (terrain + object surfaces),
        //profile-scaled (opts = { profile, fromY }).
        getWaterAt: function(x, z){ return self.director.getWaterAt(x, z); },
        getMovementAt: function(x, z){ return self.director.getMovementAt(x, z); },
        getNavmeshAt: function(x, z, profile){ return self.director.getNavmeshAt(x, z, profile); },
        getGroundAt: function(x, z, opts){ return self.director.getGroundAt(x, z, opts); },
        nearestSafePoint: function(x, z, opts){ return self.director.nearestSafePoint(x, z, opts); },
        getSpawnPoints: function(){ var nr = self.director.getNavmesh(); return nr ? nr.getSpawnPoints() : []; },
        getSpawnPoint: function(id){ var nr = self.director.getNavmesh(); return nr ? nr.getSpawnPoint(id) : null; },
        contacts: contacts,
        worldAuthority: self.director.worldAuthority,
        materialExtensions: self.director.materialExtensions,
        //Editor hook (Phase E). Returns the director so the editor can raycast,
        //apply brushes, and pull modified tiles back out for save.
        getDirector: function(){ return self.director; }
      };

      console.info('[a-land] land-terrain Phase C director initialized; src=' + self.data.src);
    };

    if(sceneEl.hasLoaded) setup();
    else sceneEl.addEventListener('loaded', setup, {once: true});
  },

  tick: function(time, timeDelta){
    if(this.director) this.director.tick(time, timeDelta);
  }
});
