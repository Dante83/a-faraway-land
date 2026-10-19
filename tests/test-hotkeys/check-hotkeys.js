//check-hotkeys — the hotkey registry (editor/src/hotkeys.js): defaults, rebinding, conflicts,
//persistence, dispatch. Pure logic: the script is a browser IIFE, so it runs in a vm sandbox with
//a fake window / localStorage, and the real tool tables are scanned out of leftrail.jsx so a new
//tool whose default key collides (or a typo'd id in TOOL_KEYS) fails here, not in a browser.
//
//Run: node tests/test-hotkeys/check-hotkeys.js   (exit 0 = all pass)
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const ROOT = path.resolve(__dirname, '../..');
const SRC = fs.readFileSync(path.join(ROOT, 'editor/src/hotkeys.js'), 'utf8');

let pass = 0, fail = 0;
function ok(cond, msg){ if(cond){ pass++; console.log('[ ok ] ' + msg); } else { fail++; console.log('[FAIL] ' + msg); } }

//--- the real MODES, scanned from leftrail.jsx ---------------------------------------------
const lr = fs.readFileSync(path.join(ROOT, 'editor/ui/leftrail.jsx'), 'utf8').split('\n');
const start = lr.findIndex(l => /^const MODES = \[/.test(l));
const end = lr.findIndex(l => /^const _mt = /.test(l));
const modes = [];
for(let i = start; i < end; i++){
  let m = /^  \{ id: "(\w+)",\s+label: (?:tn\()?"([^"]+)"\)?, icon:/.exec(lr[i]);
  if(m){ modes.push({ id: m[1], label: m[2], sections: [{ tools: [] }] }); continue; }
  m = /\{ id: "(\w+)",\s+icon: "\w+",\s+label: (?:tn\()?"([^"]+)"/.exec(lr[i]);
  if(m && modes.length) modes[modes.length - 1].sections[0].tools.push({ id: m[1], label: m[2] });
}
ok(modes.length >= 9, 'scanned ' + modes.length + ' modes from leftrail.jsx');
ok(modes.every(m => m.sections[0].tools.length > 0), 'every mode has tools');

//World-workspace extras (WORLD_TOOLS): the three World-only tools on top of the shared ones.
const SEL = ['marquee', 'lasso', 'move', 'rotate', 'scale'].map(id => ({ id, label: id }));
const world = {
  geom: [{ tools: [{ id: 'heightBrush', label: 'Height Brush' }, { id: 'heightFill', label: 'Height Fill' }, { id: 'worldPick', label: 'Eyedropper' }].concat(SEL) }],
  paint: [{ tools: SEL }], ambience: [{ tools: SEL }], mask: [{ tools: SEL }]
};

//--- sandbox -------------------------------------------------------------------------------
function boot(stored){
  const store = {};
  if(stored !== undefined) store['aland.hotkeys'] = stored;
  const listeners = [];
  const warns = [];
  const window = {
    ALandEditor: {},
    localStorage: {
      getItem: k => (k in store ? store[k] : null),
      setItem: (k, v) => { store[k] = String(v); },
      removeItem: k => { delete store[k]; }
    },
    addEventListener: (t, fn) => { if(t === 'keydown') listeners.push(fn); }
  };
  const ctx = { window, navigator: { platform: 'Linux x86_64' }, document: { querySelector: () => null }, console: { warn: m => warns.push(m), error: console.error, info(){}, log(){} } };
  vm.runInNewContext(SRC, ctx);
  const B = window.ALandEditor;
  return { B, hk: B.hotkeys, store, warns, press: e => {
    const ev = Object.assign({ target: { tagName: 'BODY' }, ctrlKey: false, metaKey: false, shiftKey: false, altKey: false, repeat: false, prevented: false }, e);
    ev.preventDefault = () => { ev.prevented = true; };
    listeners.forEach(fn => fn(ev));
    return ev;
  } };
}
const C = (code, mod, shift, alt) => ({ code, mod: !!mod, shift: !!shift, alt: !!alt });

//--- defaults ------------------------------------------------------------------------------
{
  const t = boot();
  t.hk.registerTools(modes, world);
  ok(t.warns.length === 0, 'no tool default collides within its mode (' + (t.warns[0] || 'clean') + ')');
  const acts = t.hk.actions();
  let bad = [];
  acts.forEach(a => t.hk.bindings(a.id).forEach(c => { const r = t.hk.refusal(c); if(r) bad.push(a.id + ' ' + r.text); }));
  ok(bad.length === 0, 'no default is a fixed or browser-reserved key' + (bad.length ? ': ' + bad.join('; ') : ''));
  //two actions whose scopes overlap must never share a default
  const clashes = [];
  acts.forEach((a, i) => acts.slice(i + 1).forEach(b => {
    if(a.scope && b.scope && a.scope !== b.scope) return;
    t.hk.bindings(a.id).forEach(x => t.hk.bindings(b.id).forEach(y => { if(t.hk.same(x, y)) clashes.push(a.id + ' / ' + b.id); }));
  }));
  ok(clashes.length === 0, 'no two overlapping actions share a default' + (clashes.length ? ': ' + clashes.join('; ') : ''));
  ok(acts.filter(a => a.scope).every(a => a.defaults.length === 1), 'every tool has a default key (unbound: ' + acts.filter(a => a.scope && !a.defaults.length).map(a => a.id).join(', ') + ')');
  ok(t.hk.label('file.save') === 'Ctrl+S' && t.hk.label('edit.redo') === 'Ctrl+Shift+Z', 'labels: Ctrl+S, Ctrl+Shift+Z');
  ok(t.hk.bindings('edit.redo').length === 2, 'Redo keeps both defaults (Ctrl+Shift+Z, Ctrl+Y)');
}

//--- dispatch ------------------------------------------------------------------------------
{
  const t = boot();
  const calls = [];
  t.B.onMenuAction = id => calls.push('menu:' + id);
  t.B.undo = () => calls.push('undo');
  t.B.redo = () => calls.push('redo');
  let mode = 'paint';
  t.B.hotkeyHost = { mode: () => mode, selectTool: (m, id) => calls.push('tool:' + m + ':' + id), toggle: k => calls.push('toggle:' + k), toggleWorkspace(){} };
  t.hk.registerTools(modes, world);

  let ev = t.press({ code: 'KeyZ', ctrlKey: true });
  ok(calls.pop() === 'undo' && ev.prevented, 'Ctrl+Z undoes and is swallowed');
  ev = t.press({ code: 'KeyZ', metaKey: true, shiftKey: true });
  ok(calls.pop() === 'redo', '⌘⇧Z redoes (meta counts as the command key)');
  t.press({ code: 'KeyY', ctrlKey: true });
  ok(calls.pop() === 'redo', 'Ctrl+Y redoes');
  t.press({ code: 'KeyN', ctrlKey: true, altKey: true });
  ok(calls.pop() === 'menu:openNewProject', 'Ctrl+Alt+N opens New Project');
  t.press({ code: 'KeyB', ctrlKey: true });
  ok(calls.pop() === 'menu:openCompile', 'Ctrl+B opens Compile');
  t.press({ code: 'KeyB' });
  ok(calls.pop() === 'tool:paint:brush', 'B in Paint picks Brush');
  mode = 'objects';
  t.press({ code: 'KeyB' });
  ok(calls.pop() === 'tool:objects:place', 'the same B in Objects picks Place');
  mode = 'geom';
  calls.length = 0;
  t.press({ code: 'KeyP' });
  ok(calls.length === 0, 'P does nothing in Geometry (no tool owns it there)');
  t.press({ code: 'Digit1', shiftKey: true });
  ok(calls.pop() === 'toggle:showLeft', 'Shift+1 toggles the tool rail');
  t.press({ code: 'KeyB', repeat: true, ctrlKey: true });
  ok(calls.length === 0, 'a held key does not repeat a menu action');
  t.press({ code: 'KeyZ', ctrlKey: true, repeat: true });
  ok(calls.pop() === 'undo', 'a held Ctrl+Z keeps undoing');
  //typing guard
  t.press({ code: 'KeyR', target: { tagName: 'INPUT', type: 'text' } });
  t.press({ code: 'KeyZ', ctrlKey: true, target: { tagName: 'TEXTAREA' } });
  ok(calls.length === 0, 'nothing fires while typing in a field');
  t.press({ code: 'KeyR', target: { tagName: 'INPUT', type: 'range' } });
  ok(calls.pop() === 'tool:geom:raise', 'a focused slider does not block tool keys');
  //capturing
  t.hk.setCapturing(true);
  t.press({ code: 'KeyS', ctrlKey: true });
  ok(calls.length === 0, 'nothing fires while Preferences is capturing a key');
  t.hk.setCapturing(false);
  //copy: left to the browser when nothing consumed it
  ev = t.press({ code: 'KeyC', ctrlKey: true });
  ok(!ev.prevented, 'Ctrl+C is left to the browser when nothing was copied');
  t.B.copySelection = () => true;
  ev = t.press({ code: 'KeyC', ctrlKey: true });
  ok(ev.prevented, 'Ctrl+C is swallowed when the editor copied something');
}

//--- rebinding -----------------------------------------------------------------------------
{
  const t = boot();
  t.hk.registerTools(modes, world);
  let r = t.hk.setBinding('file.save', C('KeyW', true));
  ok(!r.ok && /browser/.test(r.reason), 'Ctrl+W is refused: the browser keeps it');
  r = t.hk.setBinding('tool.geom.raise', C('KeyW'));
  ok(!r.ok && /fixed/.test(r.reason), 'a bare W is refused: it flies the camera');
  r = t.hk.setBinding('tool.geom.raise', C('Escape'));
  ok(!r.ok, 'Esc is refused');
  r = t.hk.setBinding('file.save', C('KeyI', true, false, true));
  ok(!r.ok && /browser/.test(r.reason), 'Ctrl+Alt+I is refused: A-Frame opens its inspector on it');
  ok(t.hk.label('file.import') === 'Ctrl+Alt+T', 'Import Textures sits on Ctrl+Alt+T');
  r = t.hk.setBinding('tool.geom.raise', C('KeyF'));
  ok(!r.ok && /fixed/.test(r.reason), 'a bare F is refused: A-Frame uses it for fullscreen');
  ok(t.hk.label('tool.geom.flatten') === 'T', 'Flatten sits on T, not F');
  r = t.hk.setBinding('tool.geom.raise', C('F5'));
  ok(!r.ok, 'F5 is refused');
  ok(t.hk.isDefault('file.save') && t.hk.isDefault('tool.geom.raise'), 'refusals change nothing');

  //conflict: take Compile's Ctrl+B for Save
  r = t.hk.setBinding('file.save', C('KeyB', true));
  ok(r.ok && r.displaced.length === 1 && r.displaced[0].id === 'file.compile', 'binding Ctrl+B to Save displaces Compile');
  ok(t.hk.bindings('file.compile').length === 0 && t.hk.label('file.compile') === '', 'Compile is now unbound');
  ok(t.hk.label('file.save') === 'Ctrl+B', 'Save now reads Ctrl+B');
  ok(!t.hk.isDefault('file.save') && !t.hk.isDefault('file.compile'), 'both are marked changed');
  const saved = JSON.parse(t.store['aland.hotkeys']);
  ok(saved.v === 1 && Object.keys(saved.o).sort().join() === 'file.compile,file.save', 'only the two changed actions are stored');

  //scope: a tool letter may be reused in another mode without a conflict…
  r = t.hk.setBinding('tool.geom.raise', C('KeyU'));   //U: free in Geometry, Duplicate's key in Objects/Sound
  ok(r.ok && r.displaced.length === 0, 'U is free in Geometry, so no one loses it');
  ok(t.hk.label('tool.objects.duplicate') === '' || t.hk.label('tool.sound.duplicate') === 'U', 'other modes keep their own U');
  r = t.hk.setBinding('tool.geom.lower', C('KeyB'));   //B: the World Height Brush holds it in Geometry
  ok(r.ok && r.displaced.length === 1 && r.displaced[0].id === 'tool.geom.heightBrush', 'taking B in Geometry displaces Height Brush only');
  ok(t.hk.label('tool.paint.brush') === 'B' && t.hk.label('tool.objects.place') === 'B', 'Paint Brush and Place keep B');
  //…but a global action collides with every mode
  r = t.hk.setBinding('view.grid', C('KeyM'));          //M: Marquee in every selection mode
  ok(r.ok && r.displaced.length >= 5 && r.displaced.every(a => /marquee$/.test(a.id)), 'a global binding sweeps that key from every mode (' + r.displaced.length + ' marquees)');
  ok(t.hk.holderOf('tool.paint.brush', C('KeyM')) && t.hk.holderOf('tool.paint.brush', C('KeyM')).id === 'view.grid', 'holderOf finds the global holder');

  //unbind with null
  r = t.hk.setBinding('file.save', null);
  ok(r.ok && t.hk.bindings('file.save').length === 0, 'null unbinds');

  //reset one
  r = t.hk.resetAction('file.save');
  ok(t.hk.label('file.save') === 'Ctrl+S', 'resetAction restores Save to Ctrl+S');
  //reset all
  t.hk.resetAll();
  ok(t.hk.actions().every(a => t.hk.isDefault(a.id)), 'resetAll puts every action back');
  ok(!('aland.hotkeys' in t.store), 'resetAll clears the stored overrides entirely');

  //binding back to the default stores nothing
  t.hk.setBinding('file.save', C('KeyJ', true)); // reserved? (Ctrl+J) -> refused
  t.hk.setBinding('file.save', C('KeyM', true));
  t.hk.setBinding('file.save', C('KeyS', true));
  ok(!('aland.hotkeys' in t.store) || !('file.save' in JSON.parse(t.store['aland.hotkeys']).o), 'rebinding to the default leaves no override');
}

//--- persistence ---------------------------------------------------------------------------
{
  const t = boot();
  t.hk.registerTools(modes, world);
  t.hk.setBinding('file.save', C('KeyM', true, true));
  const raw = t.store['aland.hotkeys'];
  const t2 = boot(raw);
  t2.hk.registerTools(modes, world);
  ok(t2.hk.label('file.save') === 'Ctrl+Shift+M', 'a binding survives a reload');
  ok(t2.hk.label('file.open') === 'Ctrl+O', 'untouched actions keep their defaults');
  const t3 = boot(JSON.stringify({ v: 1, o: { 'gone.action': [{ code: 'KeyQ' }], 'file.save': 'garbage' } }));
  ok(t3.hk.label('file.save') === 'Ctrl+S', 'a garbled entry is ignored');
  const t4 = boot('{not json');
  ok(t4.hk.label('file.save') === 'Ctrl+S', 'corrupt storage falls back to defaults');
  const t5 = boot(JSON.stringify({ v: 2, o: { 'file.save': [{ code: 'KeyM', mod: true }] } }));
  ok(t5.hk.label('file.save') === 'Ctrl+S', 'an unknown storage version is ignored');
}

//--- labels --------------------------------------------------------------------------------
{
  const t = boot();
  ok(t.hk.format(C('Comma', true)) === 'Ctrl+,', 'Comma reads as ,');
  ok(t.hk.format(C('Digit4', false, true)) === 'Shift+4', 'Digit4 reads as 4');
  ok(t.hk.parts(C('KeyN', true, false, true)).join(' ') === 'Ctrl Alt N', 'parts() order is Ctrl Alt Shift key');
  ok(t.hk.fromEvent({ code: 'ShiftLeft' }) === null, 'a bare modifier is not a combo');
}

console.log('\n' + pass + ' passed, ' + fail + ' failed');
process.exit(fail ? 1 : 0);
