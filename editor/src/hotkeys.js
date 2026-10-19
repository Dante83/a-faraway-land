//hotkeys.js — the editor's hotkey registry: ONE table of rebindable actions that drives key
//dispatch, the menu's key labels, tool tooltips, Preferences ▸ Hotkeys and the docs table.
//
//Classic script (load order: editor/index.html, before bridge/shortcuts.js). Everything hangs off
//ALandEditor.hotkeys; the React UI reaches it through editor/ui/hotkey-ui.jsx.
//
//WHAT IS REBINDABLE: the menu actions, every tool (one action per mode × tool, scoped to that
//mode) and the view toggles. WHAT IS NOT: Esc / Enter / Delete / Backspace (contextual — they
//finish, cancel or delete whatever is in progress) and the fly keys W A S D Q E Space, plus F (A-Frame's own fullscreen). Those are
//FIXED: they are listed in the docs, and a rebind onto one is refused.
//
//KEYS ARE PHYSICAL (e.code), not typed characters, so a binding keeps its place on any layout and
//⌥-combos on a Mac (where ⌥ turns e.key into a dead key) work. Labels come from the browser's
//layout map when it has one (Chromium) and fall back to the QWERTY name (Firefox).
//
//A combo is { code, mod, shift, alt }; `mod` means Ctrl OR ⌘ (the platform's command key).
//Bindings persist as OVERRIDES ONLY in localStorage 'aland.hotkeys' — a default changed in a
//later release reaches everyone who has not touched that action. Global to the browser, never
//in the .aland manifest (project-file.js keeps per-world settings; keys are per-person).

window.ALandEditor = window.ALandEditor || {};

(function(){
  var B = window.ALandEditor;
  var STORE_KEY = 'aland.hotkeys';

  //--- combos -----------------------------------------------------------------
  function combo(code, mod, shift, alt){ return { code: code, mod: !!mod, shift: !!shift, alt: !!alt }; }
  function sig(c){ return (c.mod ? 'm' : '') + (c.shift ? 's' : '') + (c.alt ? 'a' : '') + '+' + c.code; }
  function same(a, b){ return sig(a) === sig(b); }

  var MODIFIER_CODES = { ShiftLeft:1, ShiftRight:1, ControlLeft:1, ControlRight:1, AltLeft:1, AltRight:1,
    MetaLeft:1, MetaRight:1, OS:1, CapsLock:1, NumLock:1, ScrollLock:1, ContextMenu:1, Fn:1 };

  //The combo a keydown means, or null for a bare modifier press.
  function fromEvent(e){
    if(!e.code || MODIFIER_CODES[e.code]) return null;
    return combo(e.code, e.ctrlKey || e.metaKey, e.shiftKey, e.altKey);
  }

  //Keys the page cannot keep from the browser, or that would wreck ordinary browsing if taken:
  //refused with "the browser keeps this one". (⌘B / ⌘O / ⌘S are NOT here: they are shipped
  //defaults that were always intercepted.)
  var RESERVED = {};
  ['KeyW','KeyT','KeyN','KeyQ','KeyR','KeyL','KeyD','KeyF','KeyH','KeyP','KeyJ','KeyK','KeyU','KeyA',
   'KeyG','KeyE','Tab','PageUp','PageDown','Digit0','Digit1','Digit2','Digit3','Digit4','Digit5',
   'Digit6','Digit7','Digit8','Digit9','Minus','Equal','F4'].forEach(function(code){
    RESERVED[sig(combo(code, true, false, false))] = 1;
  });
  ['KeyT','KeyN','KeyW','KeyI','KeyJ','KeyC','KeyR','Delete','Tab','KeyB','KeyH','KeyO','KeyQ','KeyP'].forEach(function(code){
    RESERVED[sig(combo(code, true, true, false))] = 1;
  });
  ['F1','F3','F5','F6','F7','F10','F11','F12'].forEach(function(code){
    [[0,0,0],[1,0,0],[0,1,0],[1,1,0],[0,0,1]].forEach(function(m){ RESERVED[sig(combo(code, m[0], m[1], m[2]))] = 1; });
  });
  RESERVED[sig(combo('KeyI', true, false, true))] = 1;   //A-Frame's inspector (also AltGr+I)
  RESERVED[sig(combo('ArrowLeft', false, false, true))] = 1;
  RESERVED[sig(combo('ArrowRight', false, false, true))] = 1;
  RESERVED[sig(combo('F4', false, false, true))] = 1;
  RESERVED[sig(combo('Home', false, false, true))] = 1;
  function isReserved(c){ return !!RESERVED[sig(c)]; }

  //F is A-Frame's own (<a-scene> keyboard-shortcuts: F enters fullscreen/VR) and fires whatever we do.
//Fixed keys (see header): refused without Ctrl/⌘/Alt, in any Shift state.
  var FIXED_CODES = { Escape:1, Enter:1, NumpadEnter:1, Delete:1, Backspace:1, Space:1, KeyF:1,
    KeyW:1, KeyA:1, KeyS:1, KeyD:1, KeyQ:1, KeyE:1 };
  function fixedName(c){
    if(c.mod || c.alt) return null;
    return FIXED_CODES[c.code] ? c.code : null;
  }

  //--- labels -----------------------------------------------------------------
  var IS_MAC = typeof navigator !== 'undefined' && /Mac|iPhone|iPad/.test(navigator.platform || '');
  var KEY_NAMES = { Comma:',', Period:'.', Slash:'/', Backslash:'\\', Semicolon:';', Quote:"'",
    BracketLeft:'[', BracketRight:']', Minus:'-', Equal:'=', Backquote:'`', IntlBackslash:'\\',
    Space:'Space', Escape:'Esc', Enter:'Enter', Tab:'Tab', Backspace:'⌫', Delete:'Del',
    ArrowUp:'↑', ArrowDown:'↓', ArrowLeft:'←', ArrowRight:'→', PageUp:'PgUp', PageDown:'PgDn',
    Home:'Home', End:'End', Insert:'Ins' };
  var layoutMap = null;   //navigator.keyboard.getLayoutMap(), when the browser has one
  function keyName(code){
    if(layoutMap && layoutMap.get){
      var k = layoutMap.get(code);
      if(k && k.length === 1) return k.toUpperCase();
    }
    if(KEY_NAMES[code]) return KEY_NAMES[code];
    var m;
    if((m = /^Key([A-Z])$/.exec(code))) return m[1];
    if((m = /^Digit(\d)$/.exec(code))) return m[1];
    if((m = /^Numpad(.+)$/.exec(code))) return 'Num ' + m[1].replace('Add', '+').replace('Subtract', '-').replace('Multiply', '*').replace('Divide', '/').replace('Decimal', '.');
    return code;   //F1…F12 and anything unusual read as they are
  }
  //The caps to draw: ['⌥', '⌘', 'N'] on a Mac, ['Ctrl', 'Alt', 'N'] elsewhere.
  function parts(c){
    var p = [];
    if(IS_MAC){
      if(c.alt) p.push('⌥');
      if(c.shift) p.push('⇧');
      if(c.mod) p.push('⌘');
    } else {
      if(c.mod) p.push('Ctrl');
      if(c.alt) p.push('Alt');
      if(c.shift) p.push('Shift');
    }
    p.push(keyName(c.code));
    return p;
  }
  function format(c){ return parts(c).join(IS_MAC ? '' : '+'); }

  //--- change notification ----------------------------------------------------
  var listeners = [];
  var version = 0;
  function changed(){ version++; listeners.slice().forEach(function(fn){ try{ fn(); }catch(e){ console.error(e); } }); }
  function subscribe(fn){
    listeners.push(fn);
    return function(){ var i = listeners.indexOf(fn); if(i >= 0) listeners.splice(i, 1); };
  }
  try{
    if(typeof navigator !== 'undefined' && navigator.keyboard && navigator.keyboard.getLayoutMap){
      navigator.keyboard.getLayoutMap().then(function(m){ layoutMap = m; changed(); }, function(){});
    }
  }catch(e){}

  //--- the action table -------------------------------------------------------
  //{ id, label, group, scope, defaults:[combo], run(e)->bool|undefined, repeat }
  //  scope  null = active everywhere; a mode id ('geom', 'paint'…) = only while that mode is on.
  //  run    returning exactly false leaves the keypress to the browser (copy/cut/paste in a field).
  //  repeat true = a held key keeps firing (undo/redo only).
  var actions = [];
  var byId = {};
  function menu(act){ return function(){ if(B.onMenuAction) B.onMenuAction(act); }; }
  function host(){ return B.hotkeyHost || null; }
  function toggleView(key){ return function(){ var h = host(); if(h) h.toggle(key); }; }

  function save(){
    B.doSave().then(function(n){
      //Say WHERE, and only claim success for a save that actually wrote something.
      if(n) console.info('[a-faraway-land editor] saved project → ' + B.projectPath() + '/ (layers, assets, objects, sounds, cookies, .aland)');
      else console.warn('[a-faraway-land editor] save wrote NOTHING — the project on disk is unchanged');
    })['catch'](function(err){
      console.error('[a-faraway-land editor] SAVE FAILED — nothing was written:', err);
      if(B.onSaveError) B.onSaveError(err);
    });
  }

  var BUILTIN = [
    //The browser keeps ⌘N and ⌘⇧I for itself, and A-Frame opens its inspector on Ctrl+Alt+I, so New
    //and Import sit on ⌥⌘ N and ⌥⌘ T.
    { id: 'file.new',     label: 'New Project…',        group: 'File', defaults: [combo('KeyN', 1, 0, 1)], run: menu('openNewProject') },
    { id: 'file.open',    label: 'Open…',               group: 'File', defaults: [combo('KeyO', 1)],       run: menu('openStartPage') },
    { id: 'file.save',    label: 'Save',                group: 'File', defaults: [combo('KeyS', 1)],       run: save },
    { id: 'file.import',  label: 'Import Textures…',    group: 'File', defaults: [combo('KeyT', 1, 0, 1)], run: menu('openImport') },
    { id: 'file.compile', label: 'Compile Land…',       group: 'File', defaults: [combo('KeyB', 1)],       run: menu('openCompile') },
    { id: 'file.prefs',   label: 'Preferences…',        group: 'File', defaults: [],                     run: menu('openPreferences') },
    { id: 'edit.undo',    label: 'Undo',                group: 'Edit', defaults: [combo('KeyZ', 1)],       run: function(){ B.undo(); }, repeat: true },
    { id: 'edit.redo',    label: 'Redo',                group: 'Edit', defaults: [combo('KeyZ', 1, 1), combo('KeyY', 1)], run: function(){ B.redo(); }, repeat: true },
    { id: 'edit.cut',     label: 'Cut',                 group: 'Edit', defaults: [combo('KeyX', 1)],       run: function(){ return !!(B.cutSelection && B.cutSelection()); } },
    { id: 'edit.copy',    label: 'Copy',                group: 'Edit', defaults: [combo('KeyC', 1)],       run: function(){ return !!(B.copySelection && B.copySelection()); } },
    { id: 'edit.paste',   label: 'Paste',               group: 'Edit', defaults: [combo('KeyV', 1)],       run: function(){ return !!(B.pasteClipboard && B.pasteClipboard()); } },
    { id: 'help.docs',    label: 'Documentation',       group: 'Help', defaults: [combo('Slash', 0, 1)],   run: menu('openDocs') },
    //View. Shift+digit: no browser binds it, and none of it collides with a tool letter.
    { id: 'view.left',    label: 'Show / hide the tool rail',     group: 'View', defaults: [combo('Digit1', 0, 1)], run: toggleView('showLeft') },
    { id: 'view.right',   label: 'Show / hide the right panel',   group: 'View', defaults: [combo('Digit2', 0, 1)], run: toggleView('showRight') },
    { id: 'view.status',  label: 'Show / hide the status bar',    group: 'View', defaults: [combo('Digit3', 0, 1)], run: toggleView('showStatus') },
    { id: 'view.grid',    label: 'Show / hide the grid',          group: 'View', defaults: [combo('Digit4', 0, 1)], run: toggleView('showGrid') },
    { id: 'view.axis',    label: 'Show / hide the axis gizmo',    group: 'View', defaults: [combo('Digit5', 0, 1)], run: toggleView('showAxis') },
    { id: 'view.minimap', label: 'Show / hide the minimap',       group: 'View', defaults: [combo('Digit6', 0, 1)], run: toggleView('showMinimap') },
    { id: 'view.cursor',  label: 'Show / hide the brush cursor',  group: 'View', defaults: [combo('Digit7', 0, 1)], run: toggleView('showCursor') },
    { id: 'view.workspace', label: 'Switch Terrain ⇄ World workspace', group: 'View', defaults: [combo('Digit0', 0, 1)], run: function(){ var h = host(); if(h) h.toggleWorkspace(); } }
  ];

  function add(a){
    a.scope = a.scope || null;
    a.defaults = a.defaults || [];
    if(byId[a.id]){ actions[actions.indexOf(byId[a.id])] = a; } else actions.push(a);
    byId[a.id] = a;
  }
  BUILTIN.forEach(add);

  //Tool defaults, by tool id. A tool's key only has to be unique WITHIN its mode (that is what
  //scope means), so the same letter does the "same job" across modes: B brush, X eraser, M marquee…
  //Never W A S D Q E (fly keys). registerTools() drops a default that collides in its scope.
  var TOOL_KEYS = {
    raise:'KeyR', lower:'KeyL', smooth:'KeyH', flatten:'KeyT', ridge:'KeyG', erode:'KeyX', noise:'KeyN', stamp:'KeyC',
    brush:'KeyB', bucket:'KeyG', eraser:'KeyX', smudge:'KeyJ',
    place:'KeyB', scatter:'KeyT', line:'KeyI', path:'KeyO', scaleref:'KeyJ', erase:'KeyX',
    point:'KeyB', lineEmit:'KeyI',
    bedPaint:'KeyB', bedFill:'KeyG', bedErase:'KeyX',
    lake:'KeyL', lakePaint:'KeyB', waterSource:'KeyT', dryZone:'KeyX',
    road:'KeyB', stairs:'KeyT', autoBridge:'KeyJ',
    rtLight:'KeyB', giSource:'KeyT', attach:'KeyK',
    walkPaint:'KeyB', blockPaint:'KeyX', sinkPaint:'KeyJ', spawn:'KeyP',
    heightBrush:'KeyB', heightFill:'KeyJ', worldPick:'KeyI',
    select:'KeyP', marquee:'KeyM', lasso:'KeyK', move:'KeyV', rotate:'KeyY', scale:'KeyZ', duplicate:'KeyU', link:'KeyK'
  };

  //Build one action per mode × tool from the UI's own tool tables (leftrail.jsx MODES, plus the
  //World workspace's WORLD_TOOLS, whose extra tools — Height Brush… — belong to the same mode).
  function registerTools(modes, worldTools){
    var taken = {};   //scope|sig -> true, to drop colliding defaults
    function addTool(mode, t){
      var id = 'tool.' + mode.id + '.' + t.id;
      if(byId[id]) return;
      var d = [];
      var code = TOOL_KEYS[t.id];
      if(code){
        var c = combo(code), k = mode.id + '|' + sig(c);
        if(taken[k]) console.warn('[hotkeys] default ' + code + ' for ' + id + ' is already taken in ' + mode.id + ' — left unbound');
        else { taken[k] = true; d = [c]; }
      }
      add({ id: id, label: t.label, group: 'Tools · ' + mode.label, scope: mode.id, defaults: d, tool: t.id,
        run: function(){ var h = host(); if(h) h.selectTool(mode.id, t.id); } });
    }
    modes.forEach(function(m){
      m.sections.forEach(function(s){ s.tools.forEach(function(t){ if(t) addTool(m, t); }); });
    });
    //World-only tools, after every shared one so the shared tools keep first claim on a letter.
    modes.forEach(function(m){
      ((worldTools && worldTools[m.id]) || []).forEach(function(s){ s.tools.forEach(function(t){ if(t) addTool(m, t); }); });
    });
    changed();
  }

  //--- overrides (persisted) --------------------------------------------------
  var overrides = {};   //id -> [combo] ; [] = deliberately unbound
  function load(){
    overrides = {};
    try{
      var raw = window.localStorage && window.localStorage.getItem(STORE_KEY);
      var o = raw && JSON.parse(raw);
      if(o && o.v === 1 && o.o) Object.keys(o.o).forEach(function(id){
        var list = o.o[id];
        if(Array.isArray(list)) overrides[id] = list.filter(function(c){ return c && typeof c.code === 'string'; })
          .map(function(c){ return combo(c.code, c.mod, c.shift, c.alt); });
      });
    }catch(e){ overrides = {}; }
  }
  function persist(){
    try{
      if(!window.localStorage) return;
      if(Object.keys(overrides).length) window.localStorage.setItem(STORE_KEY, JSON.stringify({ v: 1, o: overrides }));
      else window.localStorage.removeItem(STORE_KEY);
    }catch(e){}
  }
  load();

  function bindings(id){
    var a = byId[id];
    if(!a) return [];
    return overrides[id] || a.defaults;
  }
  function isDefault(id){ return !overrides[id]; }
  function label(id){ var b = bindings(id); return b.length ? format(b[0]) : ''; }
  function caps(id){ var b = bindings(id); return b.length ? parts(b[0]) : []; }

  //Actions that can both fire from the same press: a global action overlaps everything.
  function overlaps(a, b){ return !a.scope || !b.scope || a.scope === b.scope; }

  //Why a combo can't be bound, or null.
  function refusal(c){
    var f = fixedName(c);
    if(f) return { kind: 'fixed', key: format(c), text: format(c) + ' is a fixed key (Esc, Enter, Delete, Backspace, Space, F and WASD/QE do their own jobs).' };
    if(isReserved(c)) return { kind: 'browser', key: format(c), text: format(c) + ' belongs to the browser, so the editor can\'t use it.' };
    return null;
  }

  //Bind `c` to action `id` (c === null unbinds it). Whoever else held `c` in an overlapping scope
  //is stripped of it. Returns { ok, reason?, displaced:[action] }.
  function setBinding(id, c){
    var a = byId[id];
    if(!a) return { ok: false, reason: 'No such action.', displaced: [] };
    var displaced = [];
    if(c){
      var bad = refusal(c);
      if(bad) return { ok: false, reason: bad.text, code: bad.kind, key: bad.key, displaced: [] };
      actions.forEach(function(o){
        if(o === a || !overlaps(o, a)) return;
        var cur = bindings(o.id);
        var keep = cur.filter(function(x){ return !same(x, c); });
        if(keep.length !== cur.length){ overrides[o.id] = keep; displaced.push(o); }
      });
    }
    overrides[id] = c ? [c] : [];
    prune(id);
    displaced.forEach(function(o){ prune(o.id); });
    persist(); changed();
    return { ok: true, displaced: displaced };
  }
  //An override equal to the defaults is no override at all.
  function prune(id){
    var a = byId[id], o = overrides[id];
    if(!a || !o) return;
    if(o.length === a.defaults.length && o.every(function(c, i){ return same(c, a.defaults[i]); })) delete overrides[id];
  }
  //Put one action back to its defaults. Whoever the default combo had been taken from loses it
  //again, exactly as a fresh rebind would do.
  function resetAction(id){
    var a = byId[id];
    if(!a) return { displaced: [] };
    delete overrides[id];
    var displaced = [];
    a.defaults.forEach(function(c){
      actions.forEach(function(o){
        if(o === a || !overlaps(o, a)) return;
        var cur = bindings(o.id);
        var keep = cur.filter(function(x){ return !same(x, c); });
        if(keep.length !== cur.length){ overrides[o.id] = keep; displaced.push(o); prune(o.id); }
      });
    });
    persist(); changed();
    return { displaced: displaced };
  }
  function resetAll(){ overrides = {}; persist(); changed(); }

  //Who holds `c` right now in a scope overlapping `id`'s (for a "was used by…" message).
  function holderOf(id, c){
    var a = byId[id], hit = null;
    actions.forEach(function(o){
      if(o === a || !overlaps(o, a)) return;
      if(bindings(o.id).some(function(x){ return same(x, c); })) hit = o;
    });
    return hit;
  }

  //--- dispatch ---------------------------------------------------------------
  var capturing = false;   //Preferences is waiting for a key: the editor must not act on it
  function setCapturing(on){ capturing = !!on; }

  function typingTarget(t){
    if(!t || !t.tagName) return false;
    var tag = t.tagName;
    if(tag === 'TEXTAREA' || tag === 'SELECT' || t.isContentEditable) return true;
    return tag === 'INPUT' && /^(text|number|search|email|url|password|tel|date|time|datetime-local|month|week|color)?$/.test((t.type || '').toLowerCase());
  }
  function modalOpen(){ return !!(typeof document !== 'undefined' && document.querySelector('.scrim')); }

  function match(e){
    var c = fromEvent(e);
    if(!c) return null;
    var s = sig(c), mode = host() && host().mode ? host().mode() : null, hit = null;
    for(var i = 0; i < actions.length; i++){
      var a = actions[i];
      if(a.scope && a.scope !== mode) continue;
      var b = bindings(a.id);
      for(var j = 0; j < b.length; j++){
        if(sig(b[j]) === s){ if(!hit || (a.scope && !hit.scope)) hit = a; }
      }
    }
    return hit;
  }

  function onKeyDown(e){
    if(capturing || e.defaultPrevented || e.isComposing) return;
    if(typingTarget(e.target)) return;
    var a = match(e);
    if(!a) return;
    if(e.repeat && !a.repeat) return;
    //With a dialog up, a bare or Shift-only key belongs to the dialog; ⌘/Ctrl/Alt combos still work.
    var c = fromEvent(e);
    if(!c.mod && !c.alt && modalOpen()) return;
    var r = a.run(e);
    if(r !== false) e.preventDefault();
  }
  window.addEventListener('keydown', onKeyDown);

  B.hotkeys = {
    actions: function(){ return actions.slice(); },
    get: function(id){ return byId[id] || null; },
    bindings: bindings, label: label, caps: caps, isDefault: isDefault,
    format: format, parts: parts, fromEvent: fromEvent, sig: sig, same: same,
    refusal: refusal, holderOf: holderOf,
    setBinding: setBinding, resetAction: resetAction, resetAll: resetAll,
    registerTools: registerTools,
    subscribe: subscribe, version: function(){ return version; },
    setCapturing: setCapturing,
    isMac: IS_MAC,
    //test seams
    _match: match, _storeKey: STORE_KEY, _reload: function(){ load(); changed(); }
  };
})();
