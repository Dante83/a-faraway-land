//ALand.loading — the curtain a page holds over the world until it has SETTLED.
//
//A world that opens the moment the canvas does is a world you watch assembling itself: tiles
//arriving coarse-then-fine, roads appearing after the ground they sit on, exposure adapting
//from black, a character standing in as a capsule. None of that is a bug, and all of it is
//what a viewer remembers. So the page opens on a preview image (or black and the project's
//name) and a progress bar, and the bar becomes an Enter button only once every item below is
//done. The Enter click is also the user gesture an AudioContext needs, so the world starts
//with its sound on instead of on the first keypress.
//
//WHAT IT WAITS ON:
//  · land-terrain's api.loadState() — terrain, objects & roads, lighting (see _loadState
//    there for what each means). Found by polling for a [land-terrain] element, so the page
//    can append the terrain whenever it likes.
//  · anything the host page registers: ALand.loading.waitFor('liam', 'Liam', fn) polls `fn`
//    until it returns true; ALand.loading.hold(key, label) returns {release()} for things
//    that finish by callback rather than by state.
//  Done must hold for SETTLE_FRAMES in a row: streaming dips to zero in flight between
//  selection passes, and a curtain that lifts on that dip lifts one frame too early.
//
//THE TIMEOUT. After `timeout` seconds the button unlocks regardless and the console names
//what was still pending. A stuck subsystem must not mean a stuck page.
//
//While the curtain is up, land-terrain is told so (setCurtain): exposure snaps rather than
//adapts, and object textures upload several per frame. Nobody is watching; let it run.
//
//Usage — at the top of <body>, after the runtime's scripts:
//  <script>ALand.loading.mount({ title: 'My World', image: 'loading/cover.jpg' });</script>
//`image` empty → black with the title. With no `image` the shipped map.json's
//`presentation.loadingImage` is tried once the terrain has read it.
//
//Fires `aland-entered` on window (and on the scene) when the curtain lifts.

window.ALand = window.ALand || {};

(function(){
  var SETTLE_FRAMES = 20;
  var STYLE_ID = 'aland-loader-style';

  var CSS = [
    '.aland-loader{position:fixed;inset:0;z-index:2147483000;background:#000;color:#e8ecf1;',
    '  font:14px/1.4 system-ui,-apple-system,"Segoe UI",sans-serif;transition:opacity .7s ease;}',
    '.aland-loader.gone{opacity:0;pointer-events:none;}',
    '.aland-loader .al-img{position:absolute;inset:0;background:center/cover no-repeat;',
    '  opacity:0;transition:opacity .6s ease;}',
    '.aland-loader.has-img .al-img{opacity:1;}',
    //A scrim under the panel, so the name and the bar read over any picture.
    '.aland-loader .al-scrim{position:absolute;left:0;right:0;bottom:0;height:55%;opacity:0;',
    '  background:linear-gradient(to top,rgba(0,0,0,.85),rgba(0,0,0,.5) 45%,rgba(0,0,0,0));',
    '  transition:opacity .6s ease;pointer-events:none;}',
    '.aland-loader.has-img .al-scrim{opacity:1;}',
    '.aland-loader .al-panel{position:absolute;left:16px;right:16px;bottom:12vh;z-index:1;',
    '  display:flex;flex-direction:column;align-items:center;gap:14px;text-align:center;}',
    '.aland-loader:not(.has-img) .al-panel{bottom:auto;top:50%;transform:translateY(-50%);}',
    '.aland-loader .al-title{font-size:clamp(22px,4vw,40px);font-weight:300;letter-spacing:.02em;',
    '  text-shadow:0 1px 6px rgba(0,0,0,.5);overflow-wrap:anywhere;}',
    //While loading, the button is only a hairline: a 2 px track and its fill, centred in the
    //slot the pill will occupy, so nothing below moves when it becomes Enter.
    '.aland-loader .al-go{position:relative;width:min(220px,70vw);height:40px;padding:0;border:0;',
    '  border-radius:20px;background:transparent;box-shadow:inset 0 0 0 1px rgba(255,255,255,0);',
    '  color:inherit;font:inherit;font-size:13px;letter-spacing:.18em;text-transform:uppercase;',
    '  overflow:hidden;cursor:default;transition:background .4s ease,box-shadow .4s ease;}',
    '.aland-loader .al-go::before{content:"";position:absolute;left:0;right:0;top:50%;height:2px;margin-top:-1px;',
    '  border-radius:1px;background:rgba(255,255,255,.18);transition:opacity .3s ease;}',
    '.aland-loader .al-fill{position:absolute;left:0;top:50%;height:2px;margin-top:-1px;width:0;border-radius:1px;',
    '  background:rgba(255,255,255,.9);box-shadow:0 0 6px rgba(255,255,255,.35);',
    '  transition:width .3s ease,opacity .3s ease;}',
    '.aland-loader .al-label{position:relative;opacity:0;transition:opacity .4s ease .1s;}',
    '.aland-loader.ready .al-go{cursor:pointer;background:rgba(0,0,0,.3);box-shadow:inset 0 0 0 1px rgba(255,255,255,.4);',
    '  -webkit-backdrop-filter:blur(8px);backdrop-filter:blur(8px);}',
    '.aland-loader.ready .al-go:hover,.aland-loader.ready .al-go:focus-visible{background:rgba(255,255,255,.16);outline:none;}',
    '.aland-loader.ready .al-go::before{opacity:0;}',
    '.aland-loader.ready .al-fill{width:100% !important;opacity:0;}',
    '.aland-loader.ready .al-label{opacity:1;}',
    '.aland-loader .al-status{min-height:1.4em;font-size:12px;opacity:.8;text-shadow:0 1px 4px rgba(0,0,0,.8);}',
    '.aland-loader.failed .al-status{color:#ff9a8a;opacity:1;}',
    '.aland-loader.failed .al-go{display:none;}'
  ].join('\n');

  var _waits = [];          //{key, label, fn}
  var _root = null, _els = null, _opts = null;
  var _state = 'idle';      //idle | loading | ready | entered | failed
  var _t0 = 0, _stable = 0, _settled = false, _frac = 0, _seen = {}, _terrainComp = null, _presentationTried = false;

  function waitFor(key, label, fn){
    for(var i = 0; i < _waits.length; i++) if(_waits[i].key === key){ _waits[i].fn = fn; _waits[i].label = label; return; }
    _waits.push({ key: key, label: label || key, fn: fn });
  }

  function hold(key, label){
    var done = false;
    waitFor(key, label, function(){ return done; });
    return { release: function(){ done = true; } };
  }

  function _el(tag, cls, parent){
    var e = document.createElement(tag);
    if(cls) e.className = cls;
    if(parent) parent.appendChild(e);
    return e;
  }

  function _setImage(url){
    if(!url || !_els) return;
    //Preloaded so a missing file leaves the black-and-title fallback rather than a broken box.
    var img = new Image();
    img.onload = function(){
      _els.img.style.backgroundImage = 'url("' + url.replace(/"/g, '%22') + '")';
      _root.classList.add('has-img');
    };
    img.src = url;
  }

  function mount(opts){
    if(_root) return api;
    _opts = opts || {};
    if(!document.body){
      document.addEventListener('DOMContentLoaded', function(){ mount(opts); }, { once: true });
      return api;
    }
    if(!document.getElementById(STYLE_ID)){
      var st = _el('style'); st.id = STYLE_ID; st.textContent = CSS; document.head.appendChild(st);
    }
    _root = _el('div', 'aland-loader');
    _root.setAttribute('role', 'dialog');
    _root.setAttribute('aria-label', 'Loading');
    var img = _el('div', 'al-img', _root);
    _el('div', 'al-scrim', _root);
    var panel = _el('div', 'al-panel', _root);
    var title = _el('div', 'al-title', panel);
    title.textContent = _opts.title || document.title || '';
    var go = _el('button', 'al-go', panel);
    go.type = 'button';
    go.disabled = true;
    var fill = _el('div', 'al-fill', go);
    var label = _el('span', 'al-label', go);
    label.textContent = _opts.button || 'Enter';
    var status = _el('div', 'al-status', panel);
    status.textContent = 'Loading…';
    document.body.insertBefore(_root, document.body.firstChild);
    _els = { img: img, title: title, go: go, fill: fill, status: status };

    go.addEventListener('click', enter);
    window.addEventListener('keydown', _onKey, true);
    _setImage(_opts.image);

    _state = 'loading';
    _t0 = performance.now();
    requestAnimationFrame(_poll);
    return api;
  }

  //Keys never reach the world while the curtain is up — wasd and the avatar listen on window,
  //and walking blind for ten seconds is not a start. Only KEYDOWN is swallowed: a keyup that
  //goes missing leaves a control stuck held. Enter is let through on purpose when it enters,
  //because that keydown is the gesture the audio unlock listens for.
  function _onKey(e){
    if(_state === 'entered' || _state === 'idle') return;
    if(_state === 'ready' && e.key === 'Enter'){ enter(); return; }
    e.stopImmediatePropagation();
  }

  function _items(){
    var items = [];
    if(!_terrainComp){
      var el = document.querySelector('[land-terrain]');
      var c = el && el.components && el.components['land-terrain'];
      if(c && c.api){ _terrainComp = c; if(c.setCurtain) c.setCurtain(true); }
    }
    if(_terrainComp){
      var ls = _terrainComp._loadState ? _terrainComp._loadState() : null;
      if(ls) items = items.concat(ls.items);
      if(!_presentationTried && _terrainComp.director && _terrainComp.director.mapJson){
        _presentationTried = true;
        _fromPresentation(_terrainComp.director.mapJson, _terrainComp.data && _terrainComp.data.src);
      }
    } else if(document.querySelector('a-land-terrain,[land-terrain]')){
      items.push({ key: 'terrain', label: 'Terrain', done: false, frac: 0 });
    }
    for(var i = 0; i < _waits.length; i++){
      var ok = false;
      try { ok = !!_waits[i].fn(); } catch(e){ ok = false; }
      items.push({ key: _waits[i].key, label: _waits[i].label, done: ok, frac: ok ? 1 : 0 });
    }
    return items;
  }

  //What the editor recorded at compile time, for a page that did not pass its own.
  function _fromPresentation(mapJson, src){
    var p = mapJson && mapJson.presentation;
    if(!p) return;
    //The authored name wins over whatever the page guessed (a folder name, say).
    if(p.name) _els.title.textContent = p.name;
    if(p.loadingImage && !_opts.image){
      var base = String(src || '').replace(/[^\/]*(\?.*)?$/, '');
      _setImage(/^([a-z]+:|\/)/i.test(p.loadingImage) ? p.loadingImage : base + p.loadingImage);
    }
  }

  //Runs until everything has settled — past the timeout too (while the curtain still offers
  //Enter), so the status line can say what is still arriving and clear once it has.
  function _poll(){
    if(_settled || _state === 'entered' || _state === 'failed' || _state === 'idle') return;
    requestAnimationFrame(_poll);
    var items = _items();
    var pending = items.filter(function(it){ return !it.done; });
    var now = performance.now() - _t0;
    //One line per item, the first time it settles: "why does this world take 40 s to open" is
    //answered by which line comes last.
    items.forEach(function(it){
      if(it.done && !_seen[it.key]){
        _seen[it.key] = 1;
        console.info('[a-land loader] ' + it.key + ' settled at ' + (now / 1000).toFixed(1) + ' s');
      }
    });

    _stable = (items.length && !pending.length) ? _stable + 1 : 0;
    if(_stable >= SETTLE_FRAMES){
      _settled = true;
      if(_state === 'loading') _ready('');
      else _els.status.textContent = '';
      return;
    }

    if(_state === 'loading'){
      var frac = items.length ? items.reduce(function(n, it){ return n + (it.done ? 1 : (it.frac || 0)); }, 0) / items.length : 0;
      //Never backwards: a tile that streams out of the wanted set and back in is not regress
      //the viewer needs to see.
      _frac = Math.max(_frac, Math.min(frac, 0.99));
      _els.fill.style.width = (100 * _frac).toFixed(1) + '%';
      _els.status.textContent = pending.length ? pending[0].label + '…' : 'Loading…';

      var limit = (_opts.timeout != null ? _opts.timeout : 30) * 1000;
      if(now > limit){
        console.warn('[a-land loader] still not settled after ' + Math.round(limit / 1000) + ' s; ' +
                     'unlocking Enter anyway. Pending: ' +
                     pending.map(function(it){ return it.key; }).join(', '));
        _ready('');
      }
    }
    if(_state === 'ready' && pending.length){
      _els.status.textContent = 'Still arriving: ' + pending.map(function(it){ return it.label; }).join(', ');
    }
  }

  function _ready(note){
    _state = 'ready';
    _root.classList.add('ready');
    _els.go.disabled = false;
    _els.status.textContent = note || '';
    try { _els.go.focus({ preventScroll: true }); } catch(e){}
    console.info('[a-land loader] ready in ' + Math.round(performance.now() - _t0) + ' ms');
  }

  function enter(){
    if(_state !== 'ready') return;
    _state = 'entered';
    window.removeEventListener('keydown', _onKey, true);
    if(_terrainComp && _terrainComp.setCurtain) _terrainComp.setCurtain(false);
    _root.classList.add('gone');
    setTimeout(function(){ if(_root && _root.parentNode) _root.parentNode.removeChild(_root); }, 800);
    var scene = document.querySelector('a-scene');
    try { window.dispatchEvent(new Event('aland-entered')); } catch(e){}
    if(scene && scene.emit) scene.emit('aland-entered');
    //A canvas that never had focus ignores nothing — but a focused button that is now
    //invisible would eat Space/Enter. Hand focus back to the page.
    try { _els.go.blur(); } catch(e){}
  }

  //A load that cannot recover: say so in place of the button.
  function fail(message){
    if(!_root) mount({});
    _state = 'failed';
    _root.classList.add('failed');
    _els.status.textContent = String(message || 'Failed to load');
  }

  var api = {
    mount: mount, waitFor: waitFor, hold: hold, fail: fail, enter: enter,
    setTitle: function(t){ if(_els) _els.title.textContent = t; },
    setImage: _setImage,
    state: function(){ return _state; }
  };
  window.ALand.loading = api;
})();
