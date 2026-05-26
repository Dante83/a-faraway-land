//Single mutation surface for the scene's world state. Anything that changes
//world state (height at a point, material parameter, light intensity, future
//object position) routes through here so the streaming layer, editor preview,
//inter-component integration, and future sandboxed scripting all hook in
//through one well-defined surface.
//
//Phase B: event-emitter scaffold + canonical mutation method names.
//Phase C: routes mutations to real tile invalidation + scene state.
//Phase E: editor paint commands publish through here for live preview.
//Phase 0.3+: sandboxed scripts use this as their ONLY world I/O.

ALand.core = ALand.core || {};

ALand.core.WorldAuthority = function(){
  this.listeners = [];
};

ALand.core.WorldAuthority.prototype.subscribe = function(listener){
  this.listeners.push(listener);
  var self = this;
  return function unsubscribe(){
    var i = self.listeners.indexOf(listener);
    if(i !== -1) self.listeners.splice(i, 1);
  };
};

ALand.core.WorldAuthority.prototype._emit = function(event){
  for(var i = 0; i < this.listeners.length; i++){
    this.listeners[i](event);
  }
};

//Canonical mutation methods. Phase C wires these to real state; until then
//they just fan out events so subscribers can be developed in parallel.

ALand.core.WorldAuthority.prototype.setHeightAt = function(x, z, value){
  this._emit({type: 'heightChange', x: x, z: z, value: value});
};

ALand.core.WorldAuthority.prototype.setMaskAt = function(x, z, channel, value){
  this._emit({type: 'maskChange', x: x, z: z, channel: channel, value: value});
};

ALand.core.WorldAuthority.prototype.invalidateTile = function(lod, tileX, tileY, source){
  this._emit({type: 'tileInvalidate', lod: lod, x: tileX, y: tileY, source: source});
};
