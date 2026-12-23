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
//
//TERMS AND CREDITS (Project Properties ▸ Loading screen; Compile passes them in, or they come
//from `presentation` like the image). `terms` is plain text, opened from a link under Enter.
//With `agree`, Enter stays shut until "I agree" is ticked. The tick is remembered in one cookie
//holding the SHA-256 of the terms text (nothing else: no id, no time), so a revisit or another
//page of the same site does not ask again, and changing the terms asks everyone once more. Where
//there is no crypto.subtle (a page opened from file://) it simply asks every visit. `credits` = [{items[], authors[]? | author?, url?, license?}] opens a credits sheet.
//
//A credit's `previews` = [{kind, name, id | url}] become small pictures (models, materials, light
//cookies) and play buttons (sounds) under its names. Pictures are made when the sheet is opened,
//from what the world has loaded (runtime/objects/AssetIcons.js); one that is still on its way
//shows a blank tile and fills in. Paths are relative to map.json. `builtWith` = [{name, url}] is
//the one line of project links at the end of the sheet.
//
//
//THE WORLD IS SILENT UNTIL ENTER. Any click or key on the curtain (a Credits preview, the "I agree"
//tick, the page itself) is also the gesture that lets the page's audio start, and the world's music
//would then play under the reading. So while the curtain is up echo-engine's master gain is held at
//zero, and Enter fades it in. Other page audio can follow `aland-quiet` on window ({detail: {quiet}}).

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
    //A scrim behind the panel, so the name and the bar read over any picture: a soft band through
    //the middle, where the panel sits with or without an image.
    '.aland-loader .al-scrim{position:absolute;inset:0;opacity:0;',
    '  background:radial-gradient(ellipse 70% 38% at 50% 50%,rgba(0,0,0,.7),rgba(0,0,0,.4) 55%,rgba(0,0,0,0));',
    '  transition:opacity .6s ease;pointer-events:none;}',
    '.aland-loader.has-img .al-scrim{opacity:1;}',
    //Centred whether or not there is a picture, so the panel never jumps when the image arrives.
    '.aland-loader .al-panel{position:absolute;left:16px;right:16px;top:50%;transform:translateY(-50%);z-index:1;',
    '  display:flex;flex-direction:column;align-items:center;gap:14px;text-align:center;}',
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
    //Ready, but waiting on "I agree": the pill is there, dimmed, and does nothing.
    '.aland-loader.needs-agree .al-go{opacity:.45;cursor:default;}',
    '.aland-loader.needs-agree .al-go:hover{background:rgba(0,0,0,.3);}',
    '.aland-loader .al-status{min-height:1.4em;font-size:12px;opacity:.8;text-shadow:0 1px 4px rgba(0,0,0,.8);}',
    '.aland-loader.failed .al-status{color:#ff9a8a;opacity:1;}',
    '.aland-loader .al-badge{position:absolute;left:16px;bottom:14px;z-index:1;padding:3px 10px;border-radius:999px;',
    '  font-size:11px;letter-spacing:.02em;color:#e8ecf1;background:rgba(255,255,255,.1);opacity:.7;',
    '  text-shadow:0 1px 3px rgba(0,0,0,.6);pointer-events:none;}',
    '.aland-loader .al-badge:empty{display:none;}',
    '.aland-loader.failed .al-go{display:none;}',
    //Terms + credits: one quiet line under the status, and a sheet over the curtain.
    '.aland-loader .al-legal{display:flex;flex-wrap:wrap;justify-content:center;align-items:center;gap:6px 14px;',
    '  font-size:12px;opacity:.85;text-shadow:0 1px 4px rgba(0,0,0,.8);}',
    '.aland-loader .al-legal:empty{display:none;}',
    '.aland-loader .al-legal label{display:inline-flex;align-items:center;gap:7px;cursor:pointer;}',
    '.aland-loader .al-legal input{width:15px;height:15px;margin:0;accent-color:#e8ecf1;cursor:pointer;}',
    '.aland-loader .al-link{padding:0;border:0;background:none;color:inherit;font:inherit;cursor:pointer;',
    '  text-decoration:underline;text-underline-offset:3px;text-decoration-color:rgba(255,255,255,.45);}',
    '.aland-loader .al-link:hover,.aland-loader .al-link:focus-visible{text-decoration-color:currentColor;outline:none;}',
    '.aland-loader .al-sheet{position:absolute;inset:0;z-index:2;display:none;align-items:center;justify-content:center;',
    '  padding:16px;background:rgba(0,0,0,.55);}',
    '.aland-loader .al-sheet.open{display:flex;}',
    '.aland-loader .al-card{display:flex;flex-direction:column;width:min(560px,100%);max-height:min(640px,82vh);',
    '  background:rgba(18,20,24,.92);border:1px solid rgba(255,255,255,.14);border-radius:10px;',
    '  -webkit-backdrop-filter:blur(12px);backdrop-filter:blur(12px);box-shadow:0 12px 40px rgba(0,0,0,.5);}',
    '.aland-loader .al-card-head{display:flex;align-items:center;justify-content:space-between;gap:12px;',
    '  padding:14px 18px;border-bottom:1px solid rgba(255,255,255,.1);font-size:15px;letter-spacing:.02em;}',
    '.aland-loader .al-card-body{color-scheme:dark;padding:14px 18px 18px;overflow-y:auto;font-size:13px;line-height:1.6;color:#cfd5dd;text-align:left;}',
    '.aland-loader .al-card-body p{margin:0 0 .8em;white-space:pre-wrap;overflow-wrap:anywhere;}',
    '.aland-loader .al-card-body ul{list-style:none;margin:0;padding:0;}',
    '.aland-loader .al-card-body li{padding:9px 0;border-top:1px solid rgba(255,255,255,.08);overflow-wrap:anywhere;}',
    '.aland-loader .al-card-body li:first-child{border-top:0;padding-top:0;}',
    '.aland-loader .al-card-body .al-what{color:#e8ecf1;}',
    '.aland-loader .al-card-body .al-who{font-size:12px;opacity:.8;}',
    '.aland-loader .al-card-body a{color:#a9c7ea;}',
    '.aland-loader .al-prev{display:flex;flex-wrap:wrap;gap:8px;margin-top:8px;}',
    '.aland-loader .al-tile{width:64px;height:64px;box-sizing:border-box;border-radius:12px;overflow:hidden;',
    '  border:1px solid rgba(255,255,255,.18);background:rgba(255,255,255,.06);}',
    '.aland-loader .al-tile canvas,.aland-loader .al-tile img{display:block;width:100%;height:100%;object-fit:cover;}',
    '.aland-loader button.al-tile{padding:0;color:inherit;font:inherit;font-size:13px;cursor:pointer;}',
    '.aland-loader button.al-tile:hover,.aland-loader button.al-tile:focus-visible{background:rgba(255,255,255,.14);outline:none;}',
    '.aland-loader .al-snd{display:inline-flex;align-items:center;gap:8px;max-width:100%;height:30px;padding:0 12px 0 10px;',
    '  border:1px solid rgba(255,255,255,.18);border-radius:15px;background:rgba(255,255,255,.06);color:inherit;',
    '  font:inherit;font-size:12px;cursor:pointer;}',
    '.aland-loader .al-snd:hover,.aland-loader .al-snd:focus-visible{background:rgba(255,255,255,.14);outline:none;}',
    '.aland-loader .al-snd:disabled{opacity:.45;cursor:default;}',
    '.aland-loader .al-snd span{overflow:hidden;text-overflow:ellipsis;white-space:nowrap;}',
    //Drawn, not a character: some phones turn the play character into an emoji.
    '.aland-loader .al-snd i{flex:none;width:10px;height:10px;background:currentColor;clip-path:polygon(10% 0,100% 50%,10% 100%);}',
    '.aland-loader .al-snd.playing i{clip-path:polygon(0 0,35% 0,35% 100%,65% 100%,65% 0,100% 0,100% 100%,0 100%);}',
    '.aland-loader .al-built{display:flex;flex-wrap:wrap;gap:4px 14px;font-size:12px;}',
    '.aland-loader ul + .al-built{margin-top:6px;padding-top:12px;border-top:1px solid rgba(255,255,255,.08);}',
    '.aland-loader .al-x{padding:4px 10px;border:1px solid rgba(255,255,255,.25);border-radius:14px;background:none;',
    '  color:inherit;font:inherit;font-size:12px;cursor:pointer;}',
    '.aland-loader .al-x:hover,.aland-loader .al-x:focus-visible{background:rgba(255,255,255,.12);outline:none;}'
  ].join('\n');

  var _waits = [];          //{key, label, fn}
  var _root = null, _els = null, _opts = null;
  var _state = 'idle';      //idle | loading | ready | entered | failed
  var _t0 = 0, _stable = 0, _settled = false, _frac = 0, _seen = {}, _terrainComp = null, _presentationTried = false;
  var _legal = null;        //{terms, agree, credits} once known; null = none passed yet
  var _agreed = false;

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
    var legal = _el('div', 'al-legal', panel);
    //A quiet pill in the lower-left corner: "supports a-loveable-avatar v0.1.0" when the world's
    //author switched it on (Project Properties ▸ Loading screen). Off unless asked for.
    var badge = _el('div', 'al-badge', _root);
    badge.textContent = _opts.avatarBadge || '';
    var sheet = _el('div', 'al-sheet', _root);
    sheet.setAttribute('role', 'dialog');
    sheet.setAttribute('aria-modal', 'true');
    var card = _el('div', 'al-card', sheet);
    var head = _el('div', 'al-card-head', card);
    var sheetTitle = _el('span', '', head);
    var close = _el('button', 'al-x', head);
    close.type = 'button';
    close.textContent = 'Close';
    var body = _el('div', 'al-card-body', card);
    document.body.insertBefore(_root, document.body.firstChild);
    _els = { img: img, title: title, go: go, fill: fill, status: status, legal: legal, badge: badge,
             sheet: sheet, sheetTitle: sheetTitle, sheetBody: body, close: close };
    close.addEventListener('click', _closeSheet);
    //A click on the dim backdrop (not the card) closes it too.
    sheet.addEventListener('click', function(e){ if(e.target === sheet) _closeSheet(); });
    if(_opts.terms || _opts.credits || _opts.builtWith) _setLegal(_opts);

    go.addEventListener('click', enter);
    window.addEventListener('keydown', _onKey, true);
    //Capture phase: ahead of echo-engine's own resume-on-gesture, and of a link that stops the click.
    GESTURES.forEach(function(ev){ window.addEventListener(ev, _onGesture, true); });
    _setImage(_opts.image);

    _state = 'loading';
    _t0 = performance.now();
    requestAnimationFrame(_poll);
    return api;
  }

  var GESTURES = ['pointerdown', 'click', 'touchstart', 'keydown'];
  function _onGesture(){ if(_state !== 'entered' && _state !== 'idle') _quietWorld(true); }

  //Keys never reach the world while the curtain is up — wasd and the avatar listen on window,
  //and walking blind for ten seconds is not a start. Only KEYDOWN is swallowed: a keyup that
  //goes missing leaves a control stuck held. Enter is let through on purpose when it enters,
  //because that keydown is the gesture the audio unlock listens for.
  function _onKey(e){
    if(_state === 'entered' || _state === 'idle') return;
    if(_els && _els.sheet.classList.contains('open')){
      if(e.key === 'Escape') _closeSheet();
      e.stopImmediatePropagation();
      return;
    }
    if(_state === 'ready' && e.key === 'Enter' && _canEnter()){ enter(); return; }
    e.stopImmediatePropagation();
  }

  //--- terms + credits ---------------------------------------------------------------------
  function _canEnter(){ return !(_legal && _legal.agree) || _agreed; }

  //The remembered agreement: cookie `aland_tos_<first 16 hex>` = the full SHA-256 of the terms.
  //Named by the hash so two worlds on one site, with different terms, don't overwrite each other.
  var TOS_DAYS = 365;
  function _termsHash(text){
    var subtle = window.crypto && window.crypto.subtle;
    if(!subtle || !window.TextEncoder) return Promise.resolve(null);
    return subtle.digest('SHA-256', new TextEncoder().encode(text)).then(function(buf){
      return Array.prototype.map.call(new Uint8Array(buf), function(b){ return (b < 16 ? '0' : '') + b.toString(16); }).join('');
    })['catch'](function(){ return null; });
  }
  function _tosCookie(hash){ return 'aland_tos_' + hash.slice(0, 16); }
  function _hasAgreed(hash){
    try {
      var want = _tosCookie(hash) + '=' + hash;
      return document.cookie.split(/;\s*/).indexOf(want) >= 0;
    } catch(e){ return false; }
  }
  function _rememberAgreed(hash, yes){
    try {
      document.cookie = _tosCookie(hash) + '=' + (yes ? hash : '') + '; path=/; SameSite=Lax; max-age=' +
                        (yes ? TOS_DAYS * 86400 : 0) + (location.protocol === 'https:' ? '; Secure' : '');
    } catch(e){}
  }

  function _setLegal(o){
    var terms = String(o.terms || '').trim();
    var credits = Array.isArray(o.credits) ? o.credits.filter(function(c){
      return c && (c.author || (c.authors && c.authors.length) || c.url || (c.items && c.items.length));
    }) : [];
    var built = Array.isArray(o.builtWith) ? o.builtWith.filter(function(b){
      return b && b.name && /^https?:\/\//i.test(b.url || '');
    }) : [];
    _legal = { terms: terms, agree: !!(terms && o.agree), credits: credits };
    var box = _els.legal;
    box.textContent = '';
    if(terms){
      var termsLink = _link('Terms of use', function(){ _openSheet('Terms of use', _termsBody(terms)); });
      if(_legal.agree){
        var lab = _el('label', '', box);
        var cb = _el('input', '', lab);
        cb.type = 'checkbox';
        cb.checked = _agreed;
        var hashP = _termsHash(terms);
        cb.addEventListener('change', function(){
          _agreed = cb.checked; _syncGo();
          hashP.then(function(h){ if(h) _rememberAgreed(h, cb.checked); });
        });
        //Agreed to these exact terms before: tick it now. Async, but the curtain is still loading.
        hashP.then(function(h){
          if(!h || !_hasAgreed(h) || _legal.terms !== terms) return;
          _agreed = true; cb.checked = true; _syncGo();
        });
        lab.appendChild(document.createTextNode('I agree to the '));
        lab.appendChild(termsLink);
        _els.agree = cb;
      } else {
        var line = _el('span', '', box);
        line.appendChild(document.createTextNode('By entering you agree to the '));
        line.appendChild(termsLink);
      }
    }
    if(credits.length || built.length) box.appendChild(_link('Credits', function(){
      //Emptied by opening, so an older sheet's pictures stop being asked for.
      _icons = [];
      _openSheet('Credits', _creditsBody(credits, built));
      _pumpIcons();
    }));
    _syncGo();
  }

  //Inside a <label>, a click on the link would also toggle the checkbox; stop that.
  function _link(text, fn){
    var b = document.createElement('button');
    b.type = 'button';
    b.className = 'al-link';
    b.textContent = text;
    b.addEventListener('click', function(e){ e.preventDefault(); e.stopPropagation(); fn(); });
    return b;
  }

  //Plain text, never markup: paragraphs split on blank lines, single newlines kept.
  function _termsBody(text){
    var frag = document.createDocumentFragment();
    text.split(/\n\s*\n/).forEach(function(par){
      var p = document.createElement('p');
      p.textContent = par.trim();
      frag.appendChild(p);
    });
    return frag;
  }

  function _creditsBody(credits, built){
    var frag = document.createDocumentFragment();
    var ul = document.createElement('ul');
    if(credits.length) frag.appendChild(ul);
    credits.forEach(function(c){
      var li = _el('li', '', ul);
      var items = (c.items || []);
      var what = _el('div', 'al-what', li);
      //A hand-written line may name only a person ("Sam"): then the name IS the line.
      var byLine = items.length > 0;
      var names = _names(c);
      what.textContent = !byLine ? names
                       : items.length > 6 ? items.slice(0, 6).join(', ') + ' and ' + (items.length - 6) + ' more'
                       : items.join(', ');
      var who = _el('div', 'al-who', li);
      var lic = (c.license || '');
      var parts = [];
      if(names && byLine) parts.push('by ' + names);
      if(lic) parts.push(lic);
      who.textContent = parts.join(' · ');
      if(c.url && /^https?:\/\//i.test(c.url)){
        if(parts.length) who.appendChild(document.createTextNode(' · '));
        var a = _el('a', '', who);
        a.href = c.url;
        a.target = '_blank';
        a.rel = 'noopener noreferrer';
        a.textContent = 'source';
      }
      if(Array.isArray(c.previews) && c.previews.length) _previews(li, c.previews);
    });
    if(built.length){
      var row = _el('div', 'al-built', frag);
      built.forEach(function(b){
        var a = _el('a', '', row);
        a.href = b.url;
        a.target = '_blank';
        a.rel = 'noopener noreferrer';
        a.textContent = b.name;
      });
    }
    return frag;
  }

  //--- previews ----------------------------------------------------------------------------
  var PREVIEW_CAP = 12;     //a pack of forty trees shows a dozen and a "+28" that opens the rest
  var _icons = [];          //pictures still to make: {el, kind, name, id}
  var _iconTimer = 0;
  var _audio = null, _audioBtn = null;

  //A shipped file's URL: relative to the map, which need not sit beside the page.
  function _mapUrl(rel){
    var src = _terrainComp && _terrainComp.data && _terrainComp.data.src;
    if(!src){
      var el = document.querySelector('a-land-terrain');
      src = el && el.getAttribute('src');
    }
    return (typeof src === 'string' ? src.replace(/[?#].*$/, '').replace(/[^\/]*$/, '') : '') + rel;
  }

  function _previews(li, list){
    var box = _el('div', 'al-prev', li);
    //One over the cap would be a "+1" tile in the space of the thing itself.
    var n = list.length > PREVIEW_CAP + 1 ? PREVIEW_CAP : list.length;
    list.slice(0, n).forEach(function(p){ _preview(box, p); });
    if(n === list.length) return;
    var more = _el('button', 'al-tile', box);
    more.type = 'button';
    more.textContent = '+' + (list.length - n);
    more.setAttribute('aria-label', 'Show ' + (list.length - n) + ' more');
    more.addEventListener('click', function(){
      box.removeChild(more);
      list.slice(n).forEach(function(p){ _preview(box, p); });
      _pumpIcons();
    });
  }

  function _preview(box, p){
    if(!p) return;
    if(p.kind === 'sounds'){ if(p.url) _soundButton(box, p); return; }
    var tile = _el('div', 'al-tile', box);
    tile.title = p.name || '';
    tile.setAttribute('role', 'img');
    tile.setAttribute('aria-label', p.name || '');
    if(p.kind === 'cookies'){
      if(!p.url) return;
      var img = _el('img', '', tile);
      img.alt = '';
      img.onerror = function(){ if(img.parentNode) tile.removeChild(img); };
      img.src = _mapUrl(p.url);
      return;
    }
    _icons.push({ el: tile, kind: p.kind, name: p.name, id: p.id });
  }

  //One picture per turn, and only tiles scrolled into view, so a long list never holds up the
  //loading it is sharing the page with. The rest go round again for as long as the sheet is open.
  function _pumpIcons(){
    clearTimeout(_iconTimer);
    var AI = window.ALand.runtime && window.ALand.runtime.AssetIcons;
    if(!AI || !_icons.length || !_els.sheet.classList.contains('open')) return;
    var director = _terrainComp && _terrainComp.director, made = false;
    var view = _els.sheetBody.getBoundingClientRect();
    for(var i = 0; i < _icons.length && !made; i++){
      var it = _icons[i], pic = null, at = it.el.getBoundingClientRect();
      if(at.bottom < view.top - 80 || at.top > view.bottom + 80) continue;
      try { pic = it.kind === 'materials' ? AI.material(director, it.name) : AI.object(director, it.id); }
      catch(e){ pic = false; console.warn('[a-land loader] no picture for ' + (it.name || it.id) + ': ' + (e && e.message || e)); }
      if(pic === null) continue;
      if(pic) it.el.appendChild(pic);
      _icons.splice(i, 1);
      made = true;
    }
    _iconTimer = setTimeout(_pumpIcons, made ? 30 : 250);
  }

  //One sound at a time; pressing it again stops it, and closing the sheet stops it.
  function _soundButton(box, p){
    var b = _el('button', 'al-snd', box);
    b.type = 'button';
    _el('i', '', b);
    var name = p.name || 'Sound';
    _el('span', '', b).textContent = name;
    b.title = name;
    b.setAttribute('aria-label', 'Play ' + name);
    b.addEventListener('click', function(){
      if(_audioBtn === b){ _stopSound(); return; }
      _stopSound();
      var a = _audio = new Audio(_mapUrl(p.url));
      _audioBtn = b;
      b.classList.add('playing');
      b.setAttribute('aria-label', 'Stop ' + name);
      a.volume = 0.8;
      a.onended = function(){ if(_audio === a) _stopSound(); };
      a.onerror = function(){ if(_audio === a) _stopSound(); b.disabled = true; };
      var pr = a.play();
      if(pr && pr['catch']) pr['catch'](function(){ if(_audio === a) _stopSound(); });
    });
  }

  //Hold the world's sound at zero (true) or fade it back to where it was (false). Called every
  //frame while loading and on every gesture, because echo-engine mounts after the curtain does.
  var FADE_OUT_S = 0.6, FADE_IN_S = 0.8;
  var _quiet = false, _quietEng = null;
  function _quietWorld(on){
    var E = null;
    try { E = window.Echo && Echo.runtime && Echo.runtime.adapters && Echo.runtime.adapters._active; } catch(e){}
    var eng = (E && E.engine && E.engine.master && E.engine.ctx) ? E.engine : null;
    if(_quiet === on && _quietEng === eng) return;
    if(_quiet !== on){
      try { window.dispatchEvent(new CustomEvent('aland-quiet', {detail: {quiet: on}})); } catch(e){}
    }
    _quiet = on;
    _quietEng = eng;
    if(!eng) return;
    try {
      var ctx = eng.ctx, g = eng.master.gain, t = ctx.currentTime;
      var full = (E.data && typeof E.data.masterGain === 'number') ? E.data.masterGain : 1;
      g.cancelScheduledValues(t);
      //A context that has not started yet is silenced outright: a ramp scheduled on its frozen
      //clock would play out, audibly, the moment a click starts it.
      if(on && ctx.state !== 'running'){ g.setValueAtTime(0, t); return; }
      g.setValueAtTime(g.value, t);
      g.linearRampToValueAtTime(on ? 0 : full, t + (on ? FADE_OUT_S : FADE_IN_S));
    } catch(e){}
  }

  function _stopSound(){
    if(_audio){
      _audio.onended = _audio.onerror = null;
      _audio.pause();
      _audio.removeAttribute('src');    //drops the download too
      _audio = null;
    }
    if(_audioBtn){
      _audioBtn.classList.remove('playing');
      _audioBtn.setAttribute('aria-label', 'Play ' + _audioBtn.title);
      _audioBtn = null;
    }
  }

  //"Ana", "Ana & Ben", "Ana, Ben & Cy".
  function _names(c){
    var a = Array.isArray(c.authors) ? c.authors.filter(Boolean) : (c.author ? [c.author] : []);
    return a.length < 2 ? (a[0] || '') : a.slice(0, -1).join(', ') + ' & ' + a[a.length - 1];
  }

  function _openSheet(title, content){
    _els.sheetTitle.textContent = title;
    _els.sheetBody.textContent = '';
    _els.sheetBody.appendChild(content);
    _els.sheetBody.scrollTop = 0;
    _els.sheet.classList.add('open');
    _els.sheet.setAttribute('aria-label', title);
    try { _els.close.focus({ preventScroll: true }); } catch(e){}
  }

  function _closeSheet(){
    if(!_els.sheet.classList.contains('open')) return;
    _els.sheet.classList.remove('open');
    _stopSound();
    //Nothing made for the sheet outlives it: pictures, the buffer they were drawn in, the timer.
    _icons = [];
    clearTimeout(_iconTimer);
    _els.sheetBody.textContent = '';
    var AI = window.ALand.runtime && window.ALand.runtime.AssetIcons;
    if(AI && AI.release) AI.release();
    var back = (_legal && _legal.agree && !_agreed && _els.agree) ? _els.agree : _els.go;
    try { back.focus({ preventScroll: true }); } catch(e){}
  }

  //Enter is live once the world is ready AND (when asked) the visitor has agreed.
  function _syncGo(){
    if(!_els) return;
    var open = (_state === 'ready') && _canEnter();
    _els.go.disabled = !open;
    _root.classList.toggle('ready', _state === 'ready');
    _root.classList.toggle('needs-agree', _state === 'ready' && !_canEnter());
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
    if(!_legal && (p.terms || p.credits || p.builtWith)) _setLegal(p);
    if(p.avatarBadge && !_opts.avatarBadge) _els.badge.textContent = String(p.avatarBadge);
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
    _quietWorld(true);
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
    _quietWorld(true);
    _syncGo();
    _els.status.textContent = note || '';
    var first = _canEnter() ? _els.go : (_els.agree || _els.go);
    try { first.focus({ preventScroll: true }); } catch(e){}
    console.info('[a-land loader] ready in ' + Math.round(performance.now() - _t0) + ' ms');
  }

  function enter(){
    if(_state !== 'ready' || !_canEnter()) return;
    _closeSheet();
    _state = 'entered';
    window.removeEventListener('keydown', _onKey, true);
    GESTURES.forEach(function(ev){ window.removeEventListener(ev, _onGesture, true); });
    _quietWorld(false);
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
    //The lower-left pill (e.g. "supports a-loveable-avatar v0.1.0"). '' hides it.
    setBadge: function(t){ if(!_root) mount({}); _els.badge.textContent = String(t || ''); },
    setLegal: function(o){ if(!_root) mount({}); _setLegal(o || {}); },
    state: function(){ return _state; }
  };
  window.ALand.loading = api;
})();
