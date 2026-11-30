/* mem-watch.js — the editor's memory ledger (classic script, loaded FIRST in index.html).
 *
 * Why it exists: the editor's "you do something and BAM" crashes were Linux KERNEL OOM
 * kills of firefox-bin (journalctl -k, 2026-11-29: ~38 GB anon + ~14 GB shmem in the
 * process that holds the WebGL context). The NVIDIA GL driver over-subscribes VRAM by
 * paging into system RAM, so a GPU-side leak dies as a RAM death with no warning, no
 * context-lost event, nothing in the console. This file makes that visible:
 *
 *  · It wraps HTMLCanvasElement.getContext so EVERY WebGL context (the A-Frame scene and
 *    the thumbnail / preview renderers) is instrumented from its first allocation. Per
 *    context it keeps a ledger of GL texture and renderbuffer bytes, computed from the
 *    actual allocation calls (texStorage*, texImage*, compressedTexImage*,
 *    renderbufferStorage*), minus deletes. That is the real upload size, not a guess
 *    from three.js objects, so leaks show up whoever owns them.
 *  · It listens for webglcontextlost / restored on every such canvas (preventDefault, so
 *    a restore is possible), logs, and puts up a banner instead of a silently dead view.
 *  · It polls /editor-api/sys-mem (dev server) for the OS's view: RAM available, the
 *    browser processes' RSS, nvidia-smi VRAM. Past a threshold it shows one banner
 *    telling you to save.
 *
 * API: window.ALandMemWatch.snapshot() → {contexts:[…], sys, level}; .report(n) prints
 * the biggest live allocations; also ALand.debug.memReport(n) once ALand exists.
 * Off switch: localStorage['aland.memWatch'] = 'off' (then reload).
 */
(function () {
  'use strict';
  if (typeof window === 'undefined') return;
  try { if (localStorage.getItem('aland.memWatch') === 'off') return; } catch (e) { /* private mode */ }

  // Bytes per texel for the sized internal formats three.js uses. Unknown formats count 4.
  var GL = WebGL2RenderingContext;
  var BPT = {};
  function bpt(name, n) { if (GL[name] !== undefined) BPT[GL[name]] = n; }
  bpt('R8', 1); bpt('R8UI', 1); bpt('R8I', 1); bpt('ALPHA', 1); bpt('LUMINANCE', 1);
  bpt('RG8', 2); bpt('R16F', 2); bpt('R16UI', 2); bpt('R16I', 2); bpt('LUMINANCE_ALPHA', 2);
  bpt('DEPTH_COMPONENT16', 2); bpt('RGB565', 2); bpt('RGBA4', 2); bpt('RGB5_A1', 2);
  bpt('RGB8', 4); bpt('RGB', 4); bpt('SRGB8', 4); // drivers pad RGB to 4
  bpt('RGBA8', 4); bpt('RGBA', 4); bpt('SRGB8_ALPHA8', 4); bpt('RGBA8UI', 4); bpt('RGB10_A2', 4);
  bpt('R32F', 4); bpt('R32UI', 4); bpt('R32I', 4); bpt('RG16F', 4); bpt('R11F_G11F_B10F', 4);
  bpt('DEPTH_COMPONENT24', 4); bpt('DEPTH_COMPONENT32F', 4); bpt('DEPTH24_STENCIL8', 4);
  bpt('DEPTH_COMPONENT', 4); bpt('DEPTH_STENCIL', 4); bpt('STENCIL_INDEX8', 1);
  bpt('RG32F', 8); bpt('RGBA16F', 8); bpt('RGB16F', 8); bpt('RGBA16UI', 8); bpt('DEPTH32F_STENCIL8', 8);
  bpt('RGB32F', 16); bpt('RGBA32F', 16); bpt('RGBA32UI', 16); bpt('RGBA32I', 16);
  // Unsized format + type (texImage2D with format RGBA, type FLOAT etc.)
  function texelBytes(internal, type) {
    var b = BPT[internal] || 4;
    if (internal === GL.RGBA || internal === GL.RGB) {
      if (type === GL.FLOAT) b = 16; else if (type === GL.HALF_FLOAT) b = 8;
    }
    return b;
  }
  var FMT_NAME = {};
  ['R8', 'RG8', 'RGB8', 'RGBA8', 'SRGB8_ALPHA8', 'R16F', 'RG16F', 'RGBA16F', 'R32F', 'RG32F', 'RGBA32F',
    'DEPTH_COMPONENT16', 'DEPTH_COMPONENT24', 'DEPTH_COMPONENT32F', 'DEPTH24_STENCIL8', 'RGBA', 'RGB',
    'R11F_G11F_B10F', 'RGB10_A2', 'RGBA8UI', 'R32UI'].forEach(function (n) { if (GL[n] !== undefined) FMT_NAME[GL[n]] = n; });

  var contexts = [];     // {id, label, gl, canvas, bytes, rbBytes, live: Map, lost, created}
  var nextId = 1;
  var lostCount = 0;

  function instrument(gl, canvas) {
    if (gl.__alandMem) return gl.__alandMem;
    var rec = {
      id: nextId++, label: '', gl: gl, canvas: canvas, created: Date.now(),
      texBytes: 0, rbBytes: 0, peakBytes: 0,
      tex: new Map(),   // WebGLTexture → {bytes, levels: Map(key→bytes), w, h, d, fmt, target}
      rb: new Map(),    // WebGLRenderbuffer → {bytes, w, h, fmt, samples}
      lost: false
    };
    gl.__alandMem = rec;
    contexts.push(rec);

    var active = 0;                       // active texture unit index
    var bound = {};                       // `${unit}:${target}` → WebGLTexture
    var boundRb = null;
    var T2D = gl.TEXTURE_2D, TCUBE = gl.TEXTURE_CUBE_MAP;
    function targetKey(t) { return (t >= gl.TEXTURE_CUBE_MAP_POSITIVE_X && t <= gl.TEXTURE_CUBE_MAP_NEGATIVE_Z) ? TCUBE : t; }
    function cur(target) { return bound[active + ':' + targetKey(target)] || null; }
    function entry(tex) {
      var e = rec.tex.get(tex);
      if (!e) { e = {bytes: 0, levels: new Map(), w: 0, h: 0, d: 1, fmt: 0, target: 0, t: Date.now()}; rec.tex.set(tex, e); }
      return e;
    }
    function setLevel(e, key, bytes) {
      var old = e.levels.get(key) || 0;
      e.levels.set(key, bytes);
      e.bytes += bytes - old; rec.texBytes += bytes - old;
      if (rec.texBytes + rec.rbBytes > rec.peakBytes) rec.peakBytes = rec.texBytes + rec.rbBytes;
    }
    function wrap(name, after) {
      var orig = gl[name];
      if (typeof orig !== 'function') return;
      gl[name] = function () {
        var r = orig.apply(gl, arguments);
        try { after.apply(null, arguments); } catch (e) { /* ledger must never break GL */ }
        return r;
      };
    }

    wrap('activeTexture', function (unit) { active = unit - gl.TEXTURE0; });
    wrap('bindTexture', function (target, tex) { bound[active + ':' + target] = tex; });
    wrap('deleteTexture', function (tex) {
      var e = tex && rec.tex.get(tex);
      if (e) { rec.texBytes -= e.bytes; rec.tex.delete(tex); }
    });
    wrap('texStorage2D', function (target, levels, internal, w, h) {
      var tex = cur(target); if (!tex) return;
      var e = entry(tex), b = BPT[internal] || 4, faces = (targetKey(target) === TCUBE) ? 6 : 1;
      e.w = w; e.h = h; e.d = faces; e.fmt = internal; e.target = target; e.levels.forEach(function (v, k) { setLevel(e, k, 0); });
      for (var l = 0; l < levels; l++) setLevel(e, 's' + l, Math.max(1, w >> l) * Math.max(1, h >> l) * b * faces);
    });
    wrap('texStorage3D', function (target, levels, internal, w, h, d) {
      var tex = cur(target); if (!tex) return;
      var e = entry(tex), b = BPT[internal] || 4, is3D = target === gl.TEXTURE_3D;
      e.w = w; e.h = h; e.d = d; e.fmt = internal; e.target = target; e.levels.forEach(function (v, k) { setLevel(e, k, 0); });
      for (var l = 0; l < levels; l++) setLevel(e, 's' + l, Math.max(1, w >> l) * Math.max(1, h >> l) * (is3D ? Math.max(1, d >> l) : d) * b);
    });
    // texImage2D has two signatures: (t, lvl, ifmt, w, h, border, fmt, type, …) and
    // (t, lvl, ifmt, fmt, type, source). For the second, dims come from the source.
    wrap('texImage2D', function (target, level, internal, a, b, c, d, e2) {
      var tex = cur(target); if (!tex) return;
      var w, h, type;
      if (arguments.length >= 8) { w = a; h = b; type = e2; }
      else { var src = c; type = b; w = src && (src.videoWidth || src.naturalWidth || src.displayWidth || src.width) || 0; h = src && (src.videoHeight || src.naturalHeight || src.displayHeight || src.height) || 0; }
      var en = entry(tex);
      if (level === 0) { en.w = w; en.h = h; en.fmt = internal; en.target = targetKey(target); en.d = en.target === TCUBE ? 6 : 1; }
      setLevel(en, 'i' + target + ':' + level, w * h * texelBytes(internal, type));
    });
    wrap('texImage3D', function (target, level, internal, w, h, d, border, fmt, type) {
      var tex = cur(target); if (!tex) return;
      var en = entry(tex);
      if (level === 0) { en.w = w; en.h = h; en.d = d; en.fmt = internal; en.target = target; }
      setLevel(en, 'i' + target + ':' + level, w * h * d * texelBytes(internal, type));
    });
    wrap('compressedTexImage2D', function (target, level, internal, w, h, border, data) {
      var tex = cur(target); if (!tex) return;
      var en = entry(tex);
      if (level === 0) { en.w = w; en.h = h; en.fmt = internal; en.target = targetKey(target); en.compressed = true; }
      setLevel(en, 'c' + target + ':' + level, data && data.byteLength ? data.byteLength : Math.ceil(w / 4) * Math.ceil(h / 4) * 16);
    });
    wrap('compressedTexImage3D', function (target, level, internal, w, h, d, border, data) {
      var tex = cur(target); if (!tex) return;
      var en = entry(tex);
      if (level === 0) { en.w = w; en.h = h; en.d = d; en.fmt = internal; en.target = target; en.compressed = true; }
      setLevel(en, 'c' + target + ':' + level, data && data.byteLength ? data.byteLength : Math.ceil(w / 4) * Math.ceil(h / 4) * d * 16);
    });
    // generateMipmap after texImage2D (no texStorage) allocates the chain: +1/3 of level 0.
    wrap('generateMipmap', function (target) {
      var tex = cur(target); if (!tex) return;
      var en = rec.tex.get(tex); if (!en) return;
      var hasStorage = false, base = 0;
      en.levels.forEach(function (v, k) { if (k.charAt(0) === 's') hasStorage = true; if (/:0$/.test(k)) base += v; });
      if (!hasStorage && base) setLevel(en, 'mips', Math.round(base / 3));
    });

    wrap('bindRenderbuffer', function (t, rb) { boundRb = rb; });
    function rbStore(samples, internal, w, h) {
      if (!boundRb) return;
      var old = rec.rb.get(boundRb), bytes = w * h * (BPT[internal] || 4) * Math.max(1, samples);
      if (old) rec.rbBytes -= old.bytes;
      rec.rb.set(boundRb, {bytes: bytes, w: w, h: h, fmt: internal, samples: samples});
      rec.rbBytes += bytes;
    }
    wrap('renderbufferStorage', function (t, internal, w, h) { rbStore(1, internal, w, h); });
    wrap('renderbufferStorageMultisample', function (t, samples, internal, w, h) { rbStore(samples, internal, w, h); });
    wrap('deleteRenderbuffer', function (rb) {
      var o = rb && rec.rb.get(rb);
      if (o) { rec.rbBytes -= o.bytes; rec.rb.delete(rb); }
    });

    // A deliberate loseContext() (a renderer freeing its GPU memory on teardown) is not a
    // crash: mark it so the listener below retires the ledger instead of raising the alarm.
    var origExt = gl.getExtension;
    gl.getExtension = function (name) {
      var ext = origExt.apply(gl, arguments);
      if (ext && name === 'WEBGL_lose_context' && !ext.__alandWrapped) {
        var lose = ext.loseContext;
        ext.loseContext = function () { rec.deliberate = true; return lose.apply(ext, arguments); };
        ext.__alandWrapped = true;
      }
      return ext;
    };
    canvas.addEventListener('webglcontextlost', function (ev) {
      if (rec.deliberate) {
        rec.retired = true; rec.tex.clear(); rec.rb.clear(); rec.texBytes = 0; rec.rbBytes = 0;
        var i = contexts.indexOf(rec); if (i >= 0) contexts.splice(i, 1);
        return;
      }
      ev.preventDefault();               // allow a restore
      rec.lost = true; lostCount++;
      console.error('[mem-watch] WebGL context LOST on ctx#' + rec.id + ' (' + labelOf(rec) + '); ledger at loss: ' +
        mb(rec.texBytes + rec.rbBytes) + ' MB. Save your work and reload.');
      banner('lost', 'The 3D view lost its GPU context (' + labelOf(rec) + '). Save your work, then reload the page.');
    }, false);
    canvas.addEventListener('webglcontextrestored', function () {
      rec.lost = false; rec.tex.clear(); rec.rb.clear(); rec.texBytes = 0; rec.rbBytes = 0;
      console.warn('[mem-watch] WebGL context restored on ctx#' + rec.id + '. Reload to rebuild GPU resources.');
    }, false);
    return rec;
  }

  var origGetContext = HTMLCanvasElement.prototype.getContext;
  HTMLCanvasElement.prototype.getContext = function (type) {
    var ctx = origGetContext.apply(this, arguments);
    if (ctx && (type === 'webgl2' || type === 'webgl' || type === 'experimental-webgl') && !ctx.__alandMem) {
      try { if (typeof WebGL2RenderingContext !== 'undefined' && ctx instanceof WebGL2RenderingContext) instrument(ctx, this); }
      catch (e) { /* never block a context */ }
    }
    return ctx;
  };

  function labelOf(rec) {
    if (rec.label) return rec.label;
    var c = rec.canvas;
    if (c && c.classList && c.classList.contains('a-canvas')) return 'scene';
    if (c && c.isConnected === false) return 'offscreen ' + c.width + '×' + c.height;
    return 'canvas ' + (c ? c.width + '×' + c.height : '?');
  }
  function mb(b) { return Math.round(b / 1048576); }

  // ---- OS view (dev server) -------------------------------------------------------
  var sys = null, sysOk = true;
  function pollSys() {
    if (!sysOk) return;
    fetch('/editor-api/sys-mem', {method: 'POST'}).then(function (r) {
      if (!r.ok) { sysOk = false; return null; }
      return r.json();
    }).then(function (j) { if (j) { sys = j; check(); } }).catch(function () { /* runtime build: no dev server */ });
  }

  // Thresholds: RAM available under 12% or 6 GB → warn; under 6% or 3 GB → critical.
  // VRAM used over 90% → warn (the driver is about to spill into RAM).
  function level() {
    var lv = 0;
    if (sys && sys.ramTotalMB && sys.ramAvailMB != null) {
      var f = sys.ramAvailMB / sys.ramTotalMB;
      if (f < 0.06 || sys.ramAvailMB < 3072) lv = 2; else if (f < 0.12 || sys.ramAvailMB < 6144) lv = 1;
    }
    if (sys && sys.vram && sys.vram.usedMB / sys.vram.totalMB > 0.9) lv = Math.max(lv, 1);
    return lv;
  }
  var warned = 0;
  function check() {
    var lv = level();
    if (lv >= 2 && warned < 2) {
      warned = 2;
      banner('mem', 'Memory is nearly full (' + Math.round(sys.ramAvailMB / 1024) + ' GB free). Save now: the browser may be killed. ' +
        'Run ALandMemWatch.report() in the console to see what is holding GPU memory.');
      console.warn('[mem-watch] memory critical', snapshot());
      report(15);
    } else if (lv === 0 && warned) {
      warned = 0; hideBanner('mem');
    }
  }

  // ---- banner (plain DOM: must work even if React is wedged) -------------------------
  var banners = {};
  function banner(key, text) {
    if (!document.body) { document.addEventListener('DOMContentLoaded', function () { banner(key, text); }); return; }
    var el = banners[key];
    if (!el) {
      el = document.createElement('div');
      el.style.cssText = 'position:fixed;left:50%;top:12px;transform:translateX(-50%);z-index:100000;max-width:640px;' +
        'padding:10px 36px 10px 14px;border-radius:6px;font:13px/1.4 system-ui,sans-serif;color:#fff;' +
        'box-shadow:0 4px 18px rgba(0,0,0,.4);background:' + (key === 'lost' ? '#a3242c' : '#9a5b00');
      var x = document.createElement('button');
      x.textContent = '×';
      x.style.cssText = 'position:absolute;right:6px;top:4px;background:none;border:0;color:#fff;font-size:18px;cursor:pointer';
      x.onclick = function () { el.style.display = 'none'; };
      var span = document.createElement('span');
      el.appendChild(span); el.appendChild(x);
      document.body.appendChild(el);
      banners[key] = el;
    }
    el.firstChild.textContent = text;
    el.style.display = '';
    if (key === 'lost' && banners.mem) banners.mem.style.top = '64px';
  }
  function hideBanner(key) { if (banners[key]) banners[key].style.display = 'none'; }

  // ---- public ----------------------------------------------------------------------
  function snapshot() {
    var ctxs = contexts.filter(function (r) { return r.tex.size || r.rb.size || r.canvas.isConnected; }).map(function (r) {
      return {id: r.id, label: labelOf(r), texMB: mb(r.texBytes), rbMB: mb(r.rbBytes), totalMB: mb(r.texBytes + r.rbBytes),
        peakMB: mb(r.peakBytes), textures: r.tex.size, renderbuffers: r.rb.size, lost: r.lost};
    });
    var gpuMB = ctxs.reduce(function (s, c) { return s + c.totalMB; }, 0);
    var heap = (performance && performance.memory) ? Math.round(performance.memory.usedJSHeapSize / 1048576) : null;
    return {contexts: ctxs, gpuMB: gpuMB, heapMB: heap, sys: sys, level: level(), contextsLost: lostCount};
  }
  function report(n) {
    n = n || 25;
    var rows = [];
    contexts.forEach(function (r) {
      r.tex.forEach(function (e) {
        rows.push({ctx: r.id + ' ' + labelOf(r), MB: +(e.bytes / 1048576).toFixed(1),
          size: e.w + '×' + e.h + (e.d > 1 ? '×' + e.d : ''), format: FMT_NAME[e.fmt] || ('0x' + (e.fmt || 0).toString(16)) + (e.compressed ? ' (compressed)' : ''),
          kind: e.target === GL.TEXTURE_2D_ARRAY ? 'array' : e.target === GL.TEXTURE_3D ? '3d' : e.target === GL.TEXTURE_CUBE_MAP ? 'cube' : '2d',
          ageS: Math.round((Date.now() - e.t) / 1000)});
      });
      r.rb.forEach(function (e) {
        rows.push({ctx: r.id + ' ' + labelOf(r), MB: +(e.bytes / 1048576).toFixed(1), size: e.w + '×' + e.h,
          format: (FMT_NAME[e.fmt] || '0x' + e.fmt.toString(16)) + (e.samples > 1 ? ' ×' + e.samples + ' MSAA' : ''), kind: 'renderbuffer', ageS: null});
      });
    });
    rows.sort(function (a, b) { return b.MB - a.MB; });
    var s = snapshot();
    console.log('[mem-watch] GPU ledger ' + s.gpuMB + ' MB over ' + s.contexts.length + ' context(s)' +
      (s.sys && s.sys.vram ? '; nvidia-smi ' + s.sys.vram.usedMB + '/' + s.sys.vram.totalMB + ' MB' : '') +
      (s.sys && s.sys.ramAvailMB != null ? '; RAM free ' + s.sys.ramAvailMB + ' MB' : '') +
      (s.sys && s.sys.browser ? '; browser RSS ' + s.sys.browser.totalMB + ' MB' : ''));
    console.table(s.contexts);
    // Same-size groups: many identical textures is how a leak looks.
    var groups = {};
    rows.forEach(function (r) { var k = r.ctx + ' | ' + r.kind + ' ' + r.size + ' ' + r.format; (groups[k] = groups[k] || {key: k, count: 0, MB: 0}).count++; groups[k].MB += r.MB; });
    console.table(Object.keys(groups).map(function (k) { groups[k].MB = Math.round(groups[k].MB); return groups[k]; })
      .sort(function (a, b) { return b.MB - a.MB; }).slice(0, n));
    console.table(rows.slice(0, n));
    return s;
  }
  function label(renderer, name) {
    try { var gl = renderer.getContext ? renderer.getContext() : renderer; if (gl && gl.__alandMem) gl.__alandMem.label = name; } catch (e) { /* ok */ }
  }

  window.ALandMemWatch = {snapshot: snapshot, report: report, label: label, contexts: contexts};
  function attachDebug() {
    if (window.ALand) { window.ALand.debug = window.ALand.debug || {}; window.ALand.debug.memReport = report; return true; }
    return false;
  }
  if (!attachDebug()) document.addEventListener('DOMContentLoaded', attachDebug);
  setInterval(pollSys, 2000);
  pollSys();
})();
