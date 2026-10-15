//param-map — translate the UI's tool values into BrushEngine stroke opts.
//
//The React tool options (leftrail.jsx TOOL_OPTS) speak UI units: size in world metres,
//strength/flow in %, level in 0..255, material as a palette index. (Falloff shape
//is the Brush Tip's Hardness, resolved in the bridge, not here.) The engine speaks
//world units + normalized [0,1]. This is the one
//place that conversion lives, so the bridge and tools never sprinkle magic numbers.
//
//Pure functions on a namespace; no DOM, no state. Classic script (no build step)
//so it loads beside the runtime <script>s, ahead of the UI module.

window.ALandEditor = window.ALandEditor || {};

window.ALandEditor.paramMap = {
  //Brush radius (world metres) from the "size" slider. Size is a world-space DIAMETER
  //in metres (1..512) — NOT pixels, despite history — which we halve to a radius, so the
  //on-terrain footprint matches the cursor ring the viewport draws.
  radius: function(toolValues){
    var size = (toolValues && typeof toolValues.size === 'number') ? toolValues.size : 64;
    return Math.max(1, size * 0.5);
  },

  //Base stroke strength, normalized [0,1], from "strength" % (default 60).
  //
  //RAW slider position only — flow is deliberately NOT folded in here any more. For
  //sculpt tools the engine maps this position LOGARITHMICALLY to metres, so multiplying
  //it would slide along the curve rather than scale the result: flow 80% would mean
  //"a bit lower on the log ramp", not "80% as much". Flow rides separately (below) and
  //the engine applies it linearly to the amplitude, which is what it means.
  strength: function(toolValues){
    var s = (toolValues && typeof toolValues.strength === 'number') ? toolValues.strength : 60;
    return s / 100;
  },

  //"flow" % → linear per-application deposit scale, photoshop-style. Absent → 1.
  flow: function(toolValues){
    var flow = (toolValues && typeof toolValues.flow === 'number') ? toolValues.flow : 100;
    return flow / 100;
  },

  //Per-tool kernel params, normalized. Only the fields a kernel actually reads
  //need mapping; everything else is ignored by the kernel's defaults.
  params: function(toolId, toolValues){
    var v = toolValues || {};
    var out = {};
    switch(toolId){
      case 'flatten':
        //Target: "Average" (the mean under the brush, the default) or "Height" — an absolute
        //height in METRES (typed, or Shift-click the ground to pick it). Direction: both ways,
        //or one-way to shave peaks / fill hollows. (Replaces the old 0..255 "Target Level",
        //which mapped onto the whole encoding envelope — 32 meant ~327 m — and silently switched
        //Flatten from average to absolute the first time the slider was touched.)
        out.mode = (v.flatTarget === 'Height') ? 'height' : 'mean';
        if(out.mode === 'height') out.levelM = (typeof v.levelM === 'number') ? v.levelM : 0;
        out.direction = v.flatDir === 'Lower only' ? 'lower' : (v.flatDir === 'Raise only' ? 'raise' : 'both');
        break;
      case 'smooth':
        //"Iterations" → real box-blur passes (1..32). More passes = wider, softer
        //smoothing; strength still controls how far the result eases toward it.
        if(typeof v.iter === 'number') out.passes = Math.max(1, Math.min(32, Math.round(v.iter)));
        break;
      case 'ridge':
        //"sharpness" 0..100 % → kernel's 0..1 amplification.
        if(typeof v.sharpness === 'number') out.sharpness = v.sharpness / 100;
        break;
      case 'erode':
        //"sediment" 0..100 % → fraction of excess slope moved per dab.
        if(typeof v.sediment === 'number') out.sediment = v.sediment / 100;
        break;
      case 'noise':
        //Frequency (cells per 256 m), Octaves (1..8) and Seed straight to the kernel. Without this
        //the sliders were inert on the 3D terrain (only the World painter forwarded them), so every
        //stroke ran on the kernel defaults.
        if(typeof v.frequency === 'number') out.frequency = v.frequency;
        if(typeof v.octaves === 'number') out.octaves = v.octaves;
        if(typeof v.seed === 'number') out.seed = v.seed;
        break;
      //stamp (Clone) has no kernel params: its Size and Strength ride the generic
      //radius/strength above, and its source travels on the stroke (stamp.js).
      default: break;
    }
    return out;
  },

  //Brush-tip hardness + the imported/uploaded tip registry now live in the bridge
  //(it owns the canonical tip list so a brushIdx resolves identically for painting,
  //the picker, and uploads). See bridge.js B.tips / _strokeOpts.

  //Which splat channel a material index paints. Real mapping comes from the
  //director's channelMap (map.json layers[].channelMap → r/g/b/a); until splat
  //CPU data is wired this is a stable placeholder so the field abstraction is
  //exercisable. 4 channels → wrap the 0..10 palette index.
  splatChannel: function(matIdx){
    return (matIdx || 0) % 4;
  }
};
