//ObjectScatter — object-layer instance generator (STUB seam).
//
//Object layers have no compositing hierarchy; instead a layer scatters instances of an
//asset across painted regions, with slightly programmatic variation (placement density,
//height/slope limits, per-instance scale/rotation jitter). This file owns that scatter.
//
//THIS PASS: the variation param schema is real (so the layer model + future UI are
//stable) but scatter() returns an empty instance list — no instance rendering yet. The
//full implementation samples a painted mask + the composited heightfield and emits a
//deterministic (seeded) instance set. Kept here so all three chunks share one shape:
//terrain→TerrainCompositor, texture→TextureProgram, objects→ObjectScatter.
//
//Classic ES5. Pure data + a pure scatter(); no DOM, no side effects.

ALand.runtime = ALand.runtime || {};
ALand.runtime.layers = ALand.runtime.layers || {};

(function(){
  var L = ALand.runtime.layers;

  L.ObjectScatter = {
    //Variation controls for a scatter layer. density = instances per 100m²;
    //height/slope gate where instances may land; jitters add natural variety.
    PARAMS: {
      density:        { label: 'Density',        min: 0,   max: 50,  default: 4 },
      heightMin:      { label: 'Min height',     min: 0,   max: 1,   default: 0 },
      heightMax:      { label: 'Max height',     min: 0,   max: 1,   default: 1 },
      slopeMax:       { label: 'Max slope (deg)',min: 0,   max: 90,  default: 35 },
      scaleJitter:    { label: 'Scale jitter',   min: 0,   max: 1,   default: 0.2 },
      rotationJitter: { label: 'Rotation jitter',min: 0,   max: 1,   default: 1 },
      seed:           { label: 'Seed',           min: 0,   max: 65535, default: 1337 }
    },

    //A fresh default scatter config for a new object layer.
    defaults: function(){
      return { density: 4, heightMin: 0, heightMax: 1, slopeMax: 35,
               scaleJitter: 0.2, rotationJitter: 1, seed: 1337 };
    },

    //scatter(layer, region) -> [ { x, z, scale, rotation } ]. STUB: no instances yet.
    scatter: function(layer, region){
      return [];   // TODO: seeded placement over painted mask + height/slope gates.
    }
  };
})();
