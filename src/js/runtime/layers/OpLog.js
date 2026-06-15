//OpLog — a single layer's ordered list of Operations.
//
//Thin wrapper over an array so the replay/history logic has one place to reason about
//"the ops on this layer". Ops stay sorted by their global action number (append-only in
//normal use; deleteByAction punches a hole that LayerReplay then re-folds).
//
//Classic ES5. Pure data.

ALand.runtime = ALand.runtime || {};
ALand.runtime.layers = ALand.runtime.layers || {};

(function(){
  var L = ALand.runtime.layers;

  L.OpLog = function(ops){
    this.ops = ops || [];
  };

  L.OpLog.prototype.append = function(op){
    this.ops.push(op);
    return op;
  };

  L.OpLog.prototype.indexOfAction = function(action){
    for(var i = 0; i < this.ops.length; i++){
      if(this.ops[i].action === action) return i;
    }
    return -1;
  };

  //Remove the op with this action number. Returns the removed op (or null).
  L.OpLog.prototype.deleteByAction = function(action){
    var i = this.indexOfAction(action);
    if(i < 0) return null;
    return this.ops.splice(i, 1)[0];
  };

  //Drop the most recent op (layer-scoped Ctrl+Z's authoring-truth side). Returns it.
  L.OpLog.prototype.pop = function(){
    return this.ops.length ? this.ops.pop() : null;
  };

  L.OpLog.prototype.last = function(){
    return this.ops.length ? this.ops[this.ops.length - 1] : null;
  };

  //Ops strictly after the given action number (for scoped replay).
  L.OpLog.prototype.after = function(action){
    var out = [];
    for(var i = 0; i < this.ops.length; i++){
      if(this.ops[i].action > action) out.push(this.ops[i]);
    }
    return out;
  };

  L.OpLog.prototype.clear = function(){ this.ops.length = 0; };

  L.OpLog.prototype.toJSON = function(){ return this.ops.slice(); };
})();
