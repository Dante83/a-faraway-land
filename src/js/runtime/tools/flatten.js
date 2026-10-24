//Flatten — the canonical AGGREGATE tool. Copy this shape for any tool that needs
//a value computed once over the whole brush footprint before per-pixel work
//(level/plateau tools, stamp anchoring, …).
//
//The plateau target is decided ONCE in prepare(stroke) and stashed on the stroke,
//so every pixel eases toward the same level (computing it per-pixel from live data
//would drift as the stroke writes).
//
//TARGET (params.mode):
//  'mean'   — the average height under the brush (snapshot.mean). The default.
//  'height' — an absolute height IN METRES (params.levelM): typed in the tool panel, or picked
//             by Shift-clicking the ground. Metres, so it means the same thing on any world and
//             survives a re-encode of the height envelope.
//DIRECTION (params.direction):
//  'both'   — pull the ground to the target from above AND below (plain flatten).
//  'lower'  — only ever cut DOWN to the target: shave peaks, never fill (plateaus, terraces).
//  'raise'  — only ever fill UP to the target: fill hollows, never cut.
//
//ON A REPLACE / RAISE / LOWER LAYER an absolute target (Height, or legacy `level`) means "set
//the ground to this level", not "pull toward it": stroke.levelSet (from the layer's blend, see
//BrushEngine opts.absolute). Strength and direction step aside — the layer's blend already says
//how it meets the ground below (Replace: to the level; Raise: only fill up; Lower: only cut), and
//the brush falloff feathers it through the fold's coverage.
//  'set'  — the layer's own isolated replay: write the level. The replay runs over PRISTINE
//           ground, so pulling from "current" there pulled from the world's floor and the fold
//           then replaced the real land with that — the stroke plunged.
//  'pull' — live, over the composite: ease by falloff alone, the fold's own a + (T − a)·coverage.
//Legacy params, kept so existing op logs replay exactly: params.level (a stored-height
//fraction in [0,1] — what the old 0..255 "Target Level" slider produced) and mode 'center'
//(the height at the brush centre).

ALand.runtime.tools = ALand.runtime.tools || {};
(function(){
  ALand.runtime.tools.registry.register({
    id: 'flatten',
    label: 'Flatten',
    //prepare() reads stroke.snapshot (sample/mean) → the BrushEngine must build one.
    needsSnapshot: true,
    params: { mode: 'mean', direction: 'both' },
    prepare: function(stroke){
      var p = stroke.params;
      if(p.mode === 'height' && typeof p.levelM === 'number'){
        //metres → stored [0,1] through the stroke's own encoding envelope
        stroke.target = (p.levelM - (stroke.verticalOffset || 0)) / (stroke.verticalScale || 1);
      } else if(typeof p.level === 'number'){
        stroke.target = p.level;                           //legacy absolute (stored units)
      } else if(p.mode === 'center'){
        stroke.target = stroke.snapshot.sample(stroke.worldX, stroke.worldZ);
      } else {
        stroke.target = stroke.snapshot.mean;
      }
      stroke.flatDir = p.direction === 'lower' ? -1 : (p.direction === 'raise' ? 1 : 0);
      var absTarget = (p.mode === 'height' && typeof p.levelM === 'number') || typeof p.level === 'number';
      stroke.levelSet = (absTarget && stroke.absolute) ? stroke.absolute : null;
    },
    value: function(ctx){
      var cur = ctx.current, s = ctx.stroke;
      if(s.levelSet === 'set') return s.target;
      if(s.levelSet === 'pull') return cur + (s.target - cur) * ctx.falloff;
      var nv = cur + (s.target - cur) * ctx.strength * ctx.falloff;
      //One-way modes: never move against the chosen direction.
      if(s.flatDir < 0 && nv > cur) return cur;
      if(s.flatDir > 0 && nv < cur) return cur;
      return nv;
    }
  });
})();
