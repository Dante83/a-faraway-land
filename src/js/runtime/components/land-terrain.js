//<a-land-terrain> wrapper component.
//Phase C: instantiates the TerrainDirector and forwards tick + api.

AFRAME.registerComponent('land-terrain', {
  schema: {
    src: {type: 'string', default: ''}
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

      self.director = new ALand.runtime.director.TerrainDirector({
        sceneEl: sceneEl,
        parentObject3D: self.el.object3D,
        camera: camera,
        mapUrl: self.data.src
      });

      //Public api surface for sibling a-* components (and the editor, which is
      //a sibling that happens to be the same project). All lookups are optional
      //and null-safe; a-land works standalone if no siblings are present.
      self.api = {
        isReady: function(){ return self.director.isReady(); },
        getHeightAt: function(x, z){ return self.director.getHeightAt(x, z); },
        getNormalAt: function(x, z){ return {x: 0, y: 1, z: 0}; }, //Phase C.2: real Sobel sample
        getMaterialMaskAt: function(){ return null; }, //Phase D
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
