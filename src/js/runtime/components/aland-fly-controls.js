//Tiny vertical-fly companion to A-Frame's wasd-controls. WASD handles
//horizontal motion locked to the XZ plane; this adds E/Space = ascend
//and Q = descend. Shift is deliberately NOT bound here: the editor uses it
//as the brush-invert modifier (Shift-drag = lower/carve), and having it also
//descend the camera meant every inverted stroke flew you into the ground.
//Attach to the same entity as wasd-controls + look-controls.
//
//Reads the actual key codes (`KeyE`, `Space`, etc) so it works regardless
//of locale layout. Space is preventDefault'd so the browser doesn't try
//to scroll the page underneath the WebGL canvas.

(function(){
  if(typeof AFRAME === 'undefined'){
    console.warn('[a-land] aland-fly-controls: AFRAME not loaded; skipping');
    return;
  }

  AFRAME.registerComponent('aland-fly-controls', {
    schema: {
      speed:   {type: 'number',  default: 30.0},   //world units per second
      enabled: {type: 'boolean', default: true}
    },

    init: function(){
      this.keys = {up: false, down: false};
      this.onKeyDown = this.onKeyDown.bind(this);
      this.onKeyUp   = this.onKeyUp.bind(this);
      this.onReset   = this.onReset.bind(this);
      window.addEventListener('keydown', this.onKeyDown);
      window.addEventListener('keyup',   this.onKeyUp);
      //If focus or pointer-lock leaves mid-press (clicking a panel, alt-tab, the brush
      //grabbing the canvas), the keyup never arrives and the camera flies on with no way
      //to stop. Clear held keys on blur / tab-hide, the same guard wasd-controls uses.
      window.addEventListener('blur', this.onReset);
      document.addEventListener('visibilitychange', this.onReset);
    },

    remove: function(){
      window.removeEventListener('keydown', this.onKeyDown);
      window.removeEventListener('keyup',   this.onKeyUp);
      window.removeEventListener('blur', this.onReset);
      document.removeEventListener('visibilitychange', this.onReset);
    },

    onReset: function(){ this.keys.up = false; this.keys.down = false; },

    isUp:   function(code){ return code === 'KeyE' || code === 'Space'; },
    isDown: function(code){ return code === 'KeyQ'; },

    onKeyDown: function(e){
      //Don't capture typing in input fields.
      if(e.target.tagName === 'INPUT' || e.target.tagName === 'TEXTAREA') return;
      if(this.isUp(e.code)){
        this.keys.up = true;
        if(e.code === 'Space') e.preventDefault();
      } else if(this.isDown(e.code)){
        this.keys.down = true;
      }
    },

    onKeyUp: function(e){
      if(this.isUp(e.code))        this.keys.up = false;
      else if(this.isDown(e.code)) this.keys.down = false;
    },

    tick: function(time, timeDelta){
      if(!this.data.enabled || !timeDelta) return;
      var dy = 0;
      var dt = timeDelta / 1000;
      if(this.keys.up)   dy += this.data.speed * dt;
      if(this.keys.down) dy -= this.data.speed * dt;
      if(dy !== 0) this.el.object3D.position.y += dy;
    }
  });
})();
