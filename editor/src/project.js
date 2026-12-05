//project — which world this editor session is editing.
//
//Everything that touches disk (save.js's tile/manifest paths, the scene mount in
//bridge.js, the layers fetch in layer-bridge.js) used to hardcode
//'examples/test-world', in 26 places. That made "New Project" impossible: the wizard
//could collect a name, size and elevation range, but there was nowhere for the result
//to live and no way to open it. This is the one place that decides.
//
//Worlds now live OUTSIDE the repo, under the projects root — see PATH_PREFIX below and
//the projectsPlugin in editor/vite.config.js. A project is identified by a bare id
//('my-world'), never a path.
//
//The project comes from a ?project= query parameter, NOT from a variable set at
//runtime, and deliberately so: changing project means a full reload (every tile cache,
//compositor base, journal and material library is scoped to one world), and the query
//string is the one piece of state that survives a reload. It is also what makes
//setHeightEnvelope's rewrite-then-reload land back in the same world.
//
//Paths are resolved ONCE at load. Nothing supports hot-swapping the project in place.
//
//TWO PATH SPACES, deliberately separate — see writePathFromUrl below.
//  projectUrl(rel)  → what you FETCH   ('/projects/my-world/map.json')
//  projectPath(rel) → what you WRITE   ('my-world/map.json', the POST body)
//They used to differ only by a leading slash, which is why four call sites derived one
//from the other with `.replace(/^\//, '')`. They no longer share a prefix at all: the
//fetch URL is a mount point, the write path is relative to the projects root. That
//shortcut now aims writes outside the project — and the write endpoint's traversal guard
//turns it into a 403 that the callers swallow into a console.error, so it presents as
//"Project Properties saved but reverted on reload". Convert between them ONLY through
//writePathFromUrl().

window.ALandEditor = window.ALandEditor || {};

(function(){
  var DEFAULT_ID = 'test-world';

  //Where projects live, as a path prefix. Both spaces derive from these, so the move out
  //of the repo was a change here and nowhere else.
  //
  //Worlds now live under the PROJECTS ROOT (default ~/Documents/webland/a-faraway-project,
  //set by ALAND_PROJECTS_ROOT), one folder per project, so a write path is just
  //'<id>/map.json' relative to that root. The fetch URL is the /projects mount the dev
  //server serves it at — see the projectsPlugin in editor/vite.config.js. THIS is why the
  //two spaces had to stop being derived from each other: they no longer share a prefix.
  var PATH_PREFIX = '';            //write space (relative to the projects root)
  var URL_PREFIX  = '/projects/';  //fetch space (the read mount)

  //Recents lists and bookmarks persisted by earlier builds hold 'examples/<name>'.
  //Accepted on input and reduced to the bare id, so an existing Start Page still opens.
  var LEGACY_PREFIX = 'examples/';

  //Which server-side root the write endpoint resolves projectPath() against: 'repo'
  //(the checkout) or 'projects' (the projects root outside it). A NAME, never a path —
  //the client must not be able to widen where a write can land.
  var WRITE_ROOT = 'projects';

  //A project id is a SINGLE path segment, never a path. The dev server has its own
  //traversal guard on the write endpoint, but a bad value here would silently scatter a
  //save across the repo, so refuse anything that is not a plain name.
  //
  //Whitelist rather than blacklist: '..', separators, encoded separators, NUL and
  //absolute paths are all structurally unrepresentable by this pattern, which is
  //strictly stronger than enumerating the bad ones.
  var ID_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/i;

  function sanitize(id){
    if(!id) return DEFAULT_ID;
    id = String(id).trim();
    //Accept a full 'examples/<name>' path too — recents lists persisted by earlier
    //builds store one, and silently opening the DEFAULT world instead of the one that
    //was asked for is the worst possible failure here.
    if(id.indexOf(LEGACY_PREFIX) === 0) id = id.slice(LEGACY_PREFIX.length);
    //A trailing slash is a harmless way to write a directory. A LEADING one is not:
    //stripping it would silently reinterpret the absolute '/foo' as the relative id
    //'foo', which is the reinterpretation this function exists to prevent. Let ID_RE
    //reject it.
    id = id.replace(/\/+$/, '');
    if(id === '.' || id === '..' || !ID_RE.test(id)){
      //Loudly. A silent fallback opens a DIFFERENT world than the one requested, which
      //reads as "my project is empty" rather than "that name was rejected".
      console.warn('[a-faraway-land editor] rejected project id ' + JSON.stringify(id) +
                   '; falling back to ' + DEFAULT_ID);
      return DEFAULT_ID;
    }
    return id;
  }

  var id = DEFAULT_ID;
  try {
    id = sanitize(new URLSearchParams(window.location.search).get('project'));
  } catch(e){ /* no URLSearchParams (very old browser) — keep the default */ }

  //The bare project name, e.g. 'test-world'.
  window.ALandEditor.projectId = id;

  //The root name that accompanies every write (see save.js postTile).
  window.ALandEditor.projectWriteRoot = WRITE_ROOT;

  //The project's own root, in write space. Kept because callers outside this file still
  //read it; prefer projectId for identity and projectPath() for disk.
  window.ALandEditor.projectRoot = PATH_PREFIX + id;

  //WRITE space. projectPath('tiles/height') → 'my-world/tiles/height', relative to the
  //projects root. Use for anything POSTed to /editor-api/write-file (with root:'projects').
  window.ALandEditor.projectPath = function(rel){
    if(!rel) return PATH_PREFIX + id;
    return PATH_PREFIX + id + '/' + String(rel).replace(/^\/+/, '');
  };

  //FETCH space. projectUrl('map.json') → '/projects/my-world/map.json'.
  //Derived from the URL prefix, NOT from projectPath — the two spaces are different.
  window.ALandEditor.projectUrl = function(rel){
    if(!rel) return URL_PREFIX + id;
    return URL_PREFIX + id + '/' + String(rel).replace(/^\/+/, '');
  };

  //The one legal bridge between the spaces. Given something the runtime holds as a URL
  //(director.mapUrl, a source url), return the path the write endpoint wants.
  //Returns null for a URL outside this project rather than guessing — callers should
  //skip the write instead of aiming it somewhere unintended.
  window.ALandEditor.writePathFromUrl = function(url){
    if(!url) return null;
    var u = String(url);
    var q = u.indexOf('?'); if(q >= 0) u = u.slice(0, q);
    if(u.indexOf(URL_PREFIX) !== 0){
      console.warn('[a-faraway-land editor] writePathFromUrl: ' + JSON.stringify(url) +
                   ' is not under ' + URL_PREFIX + '; refusing to derive a write path');
      return null;
    }
    return PATH_PREFIX + u.slice(URL_PREFIX.length);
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
    //Diagnostic switches ride along (e.g. anim=off, ObjectInstancer): picking the world on the
    //Start Page must not drop the one that keeps a stalling world openable.
    var keep = [], m, re = /[?&](anim=off|grids=(?:all|lazy))\b/g;
    while((m = re.exec(window.location.search))) keep.push(m[1]);
    window.location.href = window.location.pathname + '?project=' + encodeURIComponent(next) + (keep.length ? '&' + keep.join('&') : '');
  };

  //True exactly once, on the load that an openProject() navigation caused. The Start
  //Page uses it to skip straight to loading the world you already picked.
  window.ALandEditor.consumeAutoOpen = function(){
    var want = null;
    try {
      want = window.sessionStorage.getItem(AUTO_OPEN_KEY);
      window.sessionStorage.removeItem(AUTO_OPEN_KEY);
    } catch(e){ return false; }
    return !!want && want === id;
  };
})();
