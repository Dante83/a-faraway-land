//Render-debug toggle for terrain patches. Press the bound key to flip
//between normal shading and wireframe so we can see triangle density.
//
//Usage: <a-entity aland-debug-render> in the scene (after the runtime scripts
//and after a-land-terrain). Default key: backtick (`).
//
//Wireframe runs through the patch material's own shader, so vertex
//displacement is respected — the lines you see ARE where the rendered
//triangles sit, not a flat-plane projection.

(function(){
  if(typeof AFRAME === 'undefined'){
    console.warn('[a-land] aland-debug-render: AFRAME not loaded; skipping');
    return;
  }

  AFRAME.registerComponent('aland-debug-render', {
    schema: {
      selector: {type: 'string', default: 'a-land-terrain'},
      key:      {type: 'string', default: '`'}
    },

    init: function(){
      this._mode = 0;
      this._lastPatchCount = 0;

      //Each mode pairs a wireframe flag with a shader u_debugView value. View 0
      //is normal shading; the rest isolate one stage of the terrain shader so
      //we can see the pieces instead of guessing through the lit (often blown-
      //out) result. Order is the cycle order.
      this._modes = [
        {label: 'off',             wire: false, view: 0},
        {label: 'wireframe',       wire: true,  view: 0},
        {label: 'albedo',          wire: false, view: 1},
        {label: 'terrain normal',  wire: false, view: 2},
        {label: 'final normal',    wire: false, view: 3},
        {label: 'ORM (ao/rgh/met)',wire: false, view: 4},
        {label: 'material height', wire: false, view: 5},
        {label: 'neutral-lit',     wire: false, view: 6},
        {label: 'triplanar wts',   wire: false, view: 7},
        {label: 'POM offset',      wire: false, view: 8},
        {label: 'wet ground (bank/film/under)', wire: false, view: 11},
        {label: 'water glow (x20)', wire: false, view: 12},
        {label: 'water glow factors (sun/falloff/facing)', wire: false, view: 13},
        {label: 'surf (territory/memory wet/near-far)', wire: false, view: 14},
        {label: 'sun shadow terms (land/objects/clouds)', wire: false, view: 15},
        {label: 'sun shadow: three shadow map', wire: false, view: 16}
      ];

      var chip = document.createElement('div');
      chip.id = 'aland-debug-render-chip';
      chip.style.cssText = [
        'position: fixed',
        'bottom: 10px',
        'right: 10px',
        'padding: 4px 8px',
        'background: rgba(0, 0, 0, 0.6)',
        'color: #cfe8ff',
        'font: 11px ui-monospace, Menlo, Consolas, monospace',
        'border-radius: 3px',
        'pointer-events: none',
        'z-index: 9999'
      ].join(';');
      this._chip = chip;
      document.body.appendChild(chip);
      this._updateChip();

      this._onKey = this._onKey.bind(this);
      window.addEventListener('keydown', this._onKey);
    },

    _onKey: function(ev){
      var t = ev.target;
      if(t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA')) return;
      if(ev.key !== this.data.key) return;
      this._mode = (this._mode + 1) % this._modes.length;
      this._applyMode();
      this._updateChip();
    },

    _updateChip: function(){
      this._chip.textContent = 'debug-render: ' + this._modes[this._mode].label + '  (' + this.data.key + ' to cycle)';
    },

    _getDirector: function(){
      var land = document.querySelector(this.data.selector);
      var comp = land && land.components && land.components['land-terrain'];
      return comp && comp.api && comp.api.getDirector && comp.api.getDirector();
    },

    _applyOne: function(material, wire, view){
      if(!material) return;
      material.wireframe = wire;
      if(material.uniforms && material.uniforms.u_debugView){
        material.uniforms.u_debugView.value = view;
      }
    },

    _applyMode: function(){
      var director = this._getDirector();
      if(!director || !director.patches) return;
      var mode = this._modes[this._mode];
      for(var i = 0; i < director.patches.length; i++){
        this._applyOne(director.patches[i].material, mode.wire, mode.view);
      }
      //Also touch pooled (currently-hidden) patches so they don't snap back to
      //their old state when the director reuses them.
      if(director.patchPool){
        for(var j = 0; j < director.patchPool.length; j++){
          this._applyOne(director.patchPool[j].material, mode.wire, mode.view);
        }
      }
    },

    //Director acquires + releases patches continuously as the camera moves.
    //Cheap to re-apply only when patch count changes.
    tick: function(){
      if(this._mode === 0) return;
      var director = this._getDirector();
      if(!director || !director.patches) return;
      if(director.patches.length === this._lastPatchCount) return;
      this._applyMode();
      this._lastPatchCount = director.patches.length;
    },

    remove: function(){
      window.removeEventListener('keydown', this._onKey);
      if(this._chip && this._chip.parentNode){
        this._chip.parentNode.removeChild(this._chip);
      }
      this._mode = 0;
      this._applyMode();
    }
  });
})();
