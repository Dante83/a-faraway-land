//Registry for shader-chunk extensions. Sibling a-* components register GLSL
//fragments against named injection points in a-land's terrain shader; a-land
//also publishes reusable chunks (custom-mip mask sampling, height-blend) that
//siblings can borrow for their own materials.
//
//Phase B: registry surface. Phase D: terrain shader runs applyTo() to splice
//registered chunks into "// @inject:foo" lines at material-creation time.

ALand.core = ALand.core || {};

ALand.core.MaterialExtensions = function(){
  //injection point name → array of {glsl, source}
  this.chunks = {};
  //named chunks a-land publishes for siblings to borrow into their materials
  this.published = {};
};

//Register a GLSL chunk to be injected at "// @inject:<name>" in a-land's
//shaders. source: name of the registering component (e.g., 'a-starry-sky'),
//annotated into the spliced output for debugging.
ALand.core.MaterialExtensions.prototype.register = function(injectionPoint, glslChunk, source){
  if(!this.chunks[injectionPoint]) this.chunks[injectionPoint] = [];
  this.chunks[injectionPoint].push({glsl: glslChunk, source: source || 'unknown'});
  //LOAD ORDER IS NOT GUARANTEED. A sibling (a-starry-sky, a-water) can finish loading long
  //AFTER the objects in the scene have already compiled — their chunks were simply not in
  //existence at onBeforeCompile time, and nothing would ever ask again. So registration
  //itself announces: every listener (ObjectMaterial) marks its materials for recompile and
  //they pick the new chunk up on the next frame. Registering late must cost a recompile,
  //never a silent no-op.
  this._notify();
};

//Subscribe to registrations. cb() fires whenever a chunk is registered — after page load,
//mid-session, whenever.
ALand.core.MaterialExtensions.prototype.onChange = function(cb){
  if(typeof cb !== 'function') return;
  if(!this._listeners) this._listeners = [];
  this._listeners.push(cb);
};

ALand.core.MaterialExtensions.prototype._notify = function(){
  var l = this._listeners;
  if(!l) return;
  for(var i = 0; i < l.length; i++){
    try { l[i](); }
    catch(e){ console.warn('[MaterialExtensions] listener failed:', e); }
  }
};

ALand.core.MaterialExtensions.prototype.getChunksFor = function(injectionPoint){
  return this.chunks[injectionPoint] || [];
};

//Replace all "// @inject:foo" lines in a shader source with the concatenated
//registered chunks for each name. Lines with no registered chunks become a
//no-op comment so the shader stays syntactically valid + greppable.
ALand.core.MaterialExtensions.prototype.applyTo = function(shaderSource){
  var self = this;
  return shaderSource.replace(/\/\/ @inject:(\w+)/g, function(match, name){
    var chunks = self.getChunksFor(name);
    if(chunks.length === 0) return '// (no chunks injected at ' + name + ')';
    return chunks.map(function(c){
      return '// from: ' + c.source + '\n' + c.glsl;
    }).join('\n');
  });
};

//Publish a reusable chunk that siblings can borrow into their own materials.
ALand.core.MaterialExtensions.prototype.publish = function(name, glslChunk){
  this.published[name] = glslChunk;
};

ALand.core.MaterialExtensions.prototype.getPublished = function(name){
  return this.published[name] || null;
};
