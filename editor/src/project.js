//project — which world this editor session is editing.
//
//Everything that touches disk (save.js's tile/manifest paths, the scene mount in
//bridge.js, the layers fetch in layer-bridge.js) used to hardcode
//'examples/test-world', in 26 places. That made "New Project" impossible: the wizard
//could collect a name, size and elevation range, but there was nowhere for the result
//to live and no way to open it. This is the one place that decides.
//
//The project comes from a ?project= query parameter, NOT from a variable set at
//runtime, and deliberately so: changing project means a full reload (every tile cache,
//compositor base, journal and material library is scoped to one world), and the query
//string is the one piece of state that survives a reload. It is also what makes
//setHeightEnvelope's rewrite-then-reload land back in the same world.
//
//Paths are resolved ONCE at load. Nothing supports hot-swapping the project in place.

window.ALandEditor = window.ALandEditor || {};

(function(){
  var DEFAULT_ROOT = 'examples/test-world';

  //Projects live under examples/. The dev server has its own traversal guard on the
  //write endpoint, but a bad value here would silently scatter a save across the repo,
  //so refuse anything that is not a plain subdirectory and fall back to the default.
  function sanitize(p){
    if(!p) return DEFAULT_ROOT;
    p = String(p).replace(/^\/+/, '').replace(/\/+$/, '');
    if(!p || p.indexOf('..') >= 0 || p.indexOf('\\') >= 0 || p.indexOf('//') >= 0) return DEFAULT_ROOT;
    if(p.indexOf('examples/') !== 0) return DEFAULT_ROOT;
    if(p.split('/').length !== 2) return DEFAULT_ROOT;   //examples/<name>, no deeper
    return p;
  }

  var root = DEFAULT_ROOT;
  try {
    root = sanitize(new URLSearchParams(window.location.search).get('project'));
  } catch(e){ /* no URLSearchParams (very old browser) — keep the default */ }

  //Repo-relative root, e.g. 'examples/test-world'. What the write endpoint wants.
  window.ALandEditor.projectRoot = root;

  //Repo-relative path INSIDE the project: projectPath('tiles/height') →
  //'examples/my-world/tiles/height'. Use for anything POSTed to /editor-api/write-file.
  window.ALandEditor.projectPath = function(rel){
    if(!rel) return root;
    return root + '/' + String(rel).replace(/^\/+/, '');
  };

  //Absolute URL for fetching: projectUrl('map.json') → '/examples/my-world/map.json'.
  window.ALandEditor.projectUrl = function(rel){
    return '/' + window.ALandEditor.projectPath(rel);
  };

  //Switch worlds. A reload, because the whole runtime is scoped to one project.
  //
  //Leave a breadcrumb first: without it the reloaded page boots back to the Start Page,
  //so picking a project would bounce you to the very screen you just left and you would
  //have to choose it a second time. sessionStorage (not local) so the intent dies with
  //the tab, and it is consumed exactly once on arrival.
  var AUTO_OPEN_KEY = 'aland.autoOpenProject';

  window.ALandEditor.openProject = function(path){
    var next = sanitize(path);
    try { window.sessionStorage.setItem(AUTO_OPEN_KEY, next); } catch(e){}
    window.location.href = window.location.pathname + '?project=' + encodeURIComponent(next);
  };

  //True exactly once, on the load that an openProject() navigation caused. The Start
  //Page uses it to skip straight to loading the world you already picked.
  window.ALandEditor.consumeAutoOpen = function(){
    var want = null;
    try {
      want = window.sessionStorage.getItem(AUTO_OPEN_KEY);
      window.sessionStorage.removeItem(AUTO_OPEN_KEY);
    } catch(e){ return false; }
    return !!want && want === root;
  };
})();
