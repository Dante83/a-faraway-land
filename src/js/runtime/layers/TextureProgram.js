//TextureProgram — procedural texture-layer evaluator (STUB seam).
//
//A texture layer is either painted (manual splat) or PROGRAM-driven: its weight at a
//point is computed from terrain properties (slope, height, sunlight/AO). This file owns
//that rule evaluation. The full implementation samples the composited heightfield to
//derive slope/height/AO and folds the result into the splat/control maps at bake time.
//
//THIS PASS: the param schema is real (so the layer model + future UI are stable) but
//evaluate() is a no-op (returns 0 weight). The actual sampling + splat fold lands once
//the SplatField GPU CPU-readback seam is wired. Kept here so the three chunks share one
//consistent shape: terrain→TerrainCompositor, texture→TextureProgram, objects→ObjectScatter.
//
//Classic ES5. Pure data + a pure evaluate(); no DOM, no side effects.

ALand.runtime = ALand.runtime || {};
ALand.runtime.layers = ALand.runtime.layers || {};

(function(){
  var L = ALand.runtime.layers;

  L.TextureProgram = {
    //Procedural inputs a program layer can key off. Each is a [min,max] band in its
    //natural unit (degrees for slope, normalized 0..1 for height, 0..1 for sunlight/AO);
    //a point's weight is the product of how well it falls inside every enabled band.
    PARAMS: {
      slope:    { label: 'Slope (deg)', min: 0, max: 90,  default: [0, 90],  enabled: false },
      height:   { label: 'Height',      min: 0, max: 1,   default: [0, 1],   enabled: false },
      sunlight: { label: 'Sunlight/AO', min: 0, max: 1,   default: [0, 1],   enabled: false }
    },

    //A fresh default program config for a new program-mode texture layer.
    defaults: function(){
      return { slope: [0, 90], height: [0, 1], sunlight: [0, 1], enabled: {} };
    },

    //evaluate(layer, ctx) -> weight in [0,1]. ctx supplies { slope, height, sunlight }
    //sampled at a texel. STUB: no programmatic contribution yet (manual paint only).
    evaluate: function(layer, ctx){
      return 0;   // TODO: fold band tests once SplatField CPU readback is wired.
    }
  };
})();
