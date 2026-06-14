//Brush-tool registry. Every paint tool (raise, lower, smooth, …) lives in its
//own file under runtime/tools/ and self-registers here at load time. The editor
//enumerates the registry to build its tool palette; the BrushEngine resolves the
//active tool by id and drives its kernel. This is the seam that lets each tool be
//a tiny, independent file — adding a tool means dropping in one more registrant,
//touching nothing else.
//
//A tool is a plain object:
//  { id, label, params?, prepare?(stroke), value(ctx) -> normalized [0,1] }
//See BrushEngine.js for the stroke/ctx contract and runtime/tools/raise.js for the
//canonical example.

ALand.runtime = ALand.runtime || {};
ALand.runtime.tools = ALand.runtime.tools || {};

ALand.runtime.tools.registry = {
  _byId: {},
  _order: [],

  register: function(tool){
    if(!tool || typeof tool.id !== 'string' || typeof tool.value !== 'function'){
      console.warn('[a-land tools] ignoring invalid tool (needs id + value()):', tool);
      return;
    }
    if(this._byId[tool.id]){
      console.warn('[a-land tools] duplicate tool id "' + tool.id + '" ignored');
      return;
    }
    this._byId[tool.id] = tool;
    this._order.push(tool.id);
  },

  get: function(id){
    return this._byId[id] || null;
  },

  //Tools in registration order (load order). The editor maps its own palette
  //layout; this is just "what exists".
  list: function(){
    var out = [];
    for(var i = 0; i < this._order.length; i++) out.push(this._byId[this._order[i]]);
    return out;
  }
};
