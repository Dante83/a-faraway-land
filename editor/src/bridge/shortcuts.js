//bridge/shortcuts.js — Undo / redo / save and the editor keyboard shortcuts.
//
//One of the editor/src/bridge/*.js parts (load order: editor/index.html). Names shared between
//parts go through the private namespace P (= ALandEditor._bridge); see bridge/core.js.

window.ALandEditor = window.ALandEditor || {};

(function(){
  var B = window.ALandEditor;
  var P = B._bridge = B._bridge || {};

  //--- undo / redo / save -----------------------------------------------------
  //File a completed stroke into history. DEFAULT (no layer system): one global stack,
  //mode-agnostic. The layer-bridge installs its own filer (B.setStrokeFiler) that records
  //the Operation in the active layer's op log + that layer's per-layer history instead.
  var _strokeFiler = null;
  B.setStrokeFiler = function(fn){ _strokeFiler = fn; };
  B._fileStroke = function(command, meta, dabs){
    if(_strokeFiler) return _strokeFiler(command, meta, dabs);
    if(B.history) B.history.push(command);
  };

  //Undo ROUTES. Ctrl+Z means different things depending on what you are doing: in the World
  //workspace it undoes the workspace's strokes, while editing a mask it undoes the mask,
  //otherwise it undoes the active layer — or, with no layer system, the global history. Each
  //owner registers a route; the highest-priority route that is active() takes the press.
  //  30 world workspace (world-painter.js) · 20 mask edit (mask-edit.js)
  //  10 active layer (layer-bridge/core.js) ·  0 global history (here)
  //This replaces a chain of B.undo wrappers whose order was decided by <script> tag order.
  var _undoRoutes = [{
    name: 'history', priority: 0,
    active: function(){ return true; },
    undo: function(){ if(B.history && B.history.undo() && B.onChange) B.onChange(); },
    redo: function(){ if(B.history && B.history.redo() && B.onChange) B.onChange(); }
  }];
  B.addUndoRoute = function(route){
    _undoRoutes.push(route);
    _undoRoutes.sort(function(a, b){ return b.priority - a.priority; });
  };
  function _undoRoute(){
    for(var i = 0; i < _undoRoutes.length; i++) if(_undoRoutes[i].active()) return _undoRoutes[i];
  }
  B.undo = function(){ _undoRoute().undo(); };
  B.redo = function(){ _undoRoute().redo(); };
  //Save = write the layer project file (non-destructive; no tile bake).
  B.doSave = function(){
    return ALandEditor.save(B.director).then(function(n){ if(B.onChange) B.onChange(); return n; });
  };
  //Bake = flatten the composite to tiles for the runtime (explicit ⌘B step).
  //`opts` passes straight through, so BakePopover can hand in an onProgress and get the
  //bake's real (done, total, phase) instead of animating a guess.
  B.doBake = function(opts){
    return ALandEditor.bake(B.director, opts).then(function(n){ if(B.onChange) B.onChange(); return n; });
  };

  //Keep camera nav alive after clicking editor chrome. A-Frame's wasd-controls
  //only captures keys while document.activeElement === <body> (its
  //shouldCaptureKeyEvent rule); clicking a tool button or dragging a slider makes
  //THAT element active, so WASD/QE go dead until focus returns to the body — the
  //"lose wasd when I change tools" bug. This capture-phase handler runs before
  //A-Frame's own keydown: the moment a movement key is pressed while a non-text
  //control holds focus, blur it so activeElement falls back to <body> and A-Frame
  //picks the key up the same frame. Text fields (rename, numeric inputs) are left
  //alone so typing still works.
  var NAV_KEYS = { KeyW:1, KeyA:1, KeyS:1, KeyD:1, KeyQ:1, KeyE:1, Space:1 };
  window.addEventListener('keydown', function(e){
    if(!NAV_KEYS[e.code]) return;
    //Camera projection persists across interaction now (user: "keep whatever camera we
    //end up choosing") — flying with WASD/QE no longer kicks an orthographic view back
    //to perspective. The ortho camera mirrors the persp transform each tick, so flying
    //pans the ortho view just fine. Switch projection explicitly via the Camera popover
    //or Numpad 5.
    var a = document.activeElement;
    if(!a || a === document.body) return;
    var t = a.tagName, ty = (a.type || '').toLowerCase();
    var isText = t === 'TEXTAREA' ||
      (t === 'INPUT' && /^(text|number|search|email|url|password|tel)$/.test(ty)) ||
      a.isContentEditable;
    if(!isText && a.blur) a.blur();
  }, true);

  //(Numpad axis-view shortcuts removed.) The Blender-style numpad top/front/side ortho
  //jumps weren't useful for a heightfield — horizontal views are edge-on / sky-heavy — so
  //the keybindings are gone. Ortho is still reachable from the Camera popover and aimed by
  //hand with the nav tools. setAxisView/frameAll stay on B for the axis gizmo + future use.

  //Global undo/redo keys (ignored while typing in a field).
  window.addEventListener('keydown', function(e){
    var t = e.target;
    if(t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA')) return;
    var z = (e.key === 'z' || e.key === 'Z');
    if((e.ctrlKey || e.metaKey) && z){
      e.preventDefault();
      if(e.shiftKey) B.redo(); else B.undo();
    } else if((e.ctrlKey || e.metaKey) && (e.key === 'y' || e.key === 'Y')){
      e.preventDefault(); B.redo();
    } else if((e.ctrlKey || e.metaKey) && (e.key === 's' || e.key === 'S')){
      e.preventDefault();
      B.doSave().then(function(n){
        //Say WHERE, and only claim success for a save that actually wrote something.
        if(n) console.info('[a-faraway-land editor] saved project → ' + B.projectPath() + '/ (layers, assets, objects, sounds, cookies, .aland)');
        else console.warn('[a-faraway-land editor] save wrote NOTHING — the project on disk is unchanged');
      })['catch'](function(err){
        console.error('[a-faraway-land editor] SAVE FAILED — nothing was written:', err);
        if(B.onSaveError) B.onSaveError(err);
      });
    } else if((e.ctrlKey || e.metaKey) && (e.key === 'c' || e.key === 'C')){
      if(B.copySelection && B.copySelection()) e.preventDefault();
    } else if((e.ctrlKey || e.metaKey) && (e.key === 'x' || e.key === 'X')){
      if(B.cutSelection && B.cutSelection()) e.preventDefault();
    } else if((e.ctrlKey || e.metaKey) && (e.key === 'v' || e.key === 'V')){
      if(B.pasteClipboard && B.pasteClipboard()) e.preventDefault();
    } else if((e.ctrlKey || e.metaKey) && B.onMenuAction){
      //File-menu keys (menubar.jsx shows these labels). The browser keeps ⌘N and ⌘⇧I for
      //itself, so those two sit on ⌥⌘. Match e.code there: on a Mac, ⌥ turns e.key into a
      //dead key or a symbol.
      var act = null;
      if(e.altKey && e.code === 'KeyN') act = 'openNewProject';
      else if(e.altKey && e.code === 'KeyI') act = 'openImport';
      else if(!e.altKey && !e.shiftKey && (e.key === 'o' || e.key === 'O')) act = 'openStartPage';
      else if(!e.altKey && !e.shiftKey && (e.key === 'b' || e.key === 'B')) act = 'openCompile';
      if(act){ e.preventDefault(); B.onMenuAction(act); }
    }
  });

  //The global history's cap (Edit ▸ Undo Limit…). Lowering it drops the oldest commands now.
  B.getUndoLimit = function(){ return (B.history && B.history.maxCommands) || 200; };
  B.setUndoLimit = function(n){
    if(!B.history) return;
    B.history.maxCommands = n;
    while(B.history.undoStack.length > n) B.history.undoStack.shift();
  };
})();
