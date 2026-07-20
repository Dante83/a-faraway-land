//check-paths — the two path spaces, and the one legal bridge between them.
//
//Every check here is a bug that has already happened or was one refactor away:
//silent fallback to a different world, an absolute path reinterpreted as a relative
//id, and a write path derived from a URL by stripping a slash.
const C = require('./common');

//--- The two spaces are separately derived -------------------------------------
{
  const B = C.load('');
  C.eq(B.projectId, 'test-world', 'default project id');
  C.eq(B.projectPath('map.json'), 'test-world/map.json', 'projectPath is write space (relative to the projects root)');
  C.eq(B.projectUrl('map.json'), '/projects/test-world/map.json', 'projectUrl is fetch space (the /projects mount)');
  C.eq(B.projectPath(), 'test-world', 'projectPath() with no arg is the root');
  C.eq(B.projectUrl(), '/projects/test-world', 'projectUrl() with no arg is the root URL');
  C.eq(B.projectPath('/tiles/height'), 'test-world/tiles/height', 'a leading slash on rel is tolerated');
  C.eq(B.projectRoot, 'test-world', 'projectRoot alias kept for existing callers');
  C.eq(B.projectWriteRoot, 'projects', 'writes are resolved against the projects root, not the repo');
}

//--- writePathFromUrl is the ONLY bridge ----------------------------------------
//The four sites that used `.replace(/^\//, '')` (layer-bridge migration, authoring
//range, height re-encode base, and the map.json rewrite) all route through this now.
{
  const B = C.load('');
  C.eq(B.writePathFromUrl('/projects/test-world/map.json'), 'test-world/map.json',
    'url -> write path (the mount prefix is NOT part of the write path)');
  C.eq(B.writePathFromUrl('/projects/test-world/tiles/height/'), 'test-world/tiles/height/',
    'a directory base keeps its trailing slash (setHeightEnvelope concatenates onto it)');
  C.eq(B.writePathFromUrl('/projects/other-world/map.json'), 'other-world/map.json',
    'a different project under the mount is allowed (a director may point elsewhere)');
  C.eq(B.writePathFromUrl('/projects/test-world/map.json?v=2'), 'test-world/map.json',
    'a query string is stripped, not baked into the filename');
  C.eq(B.writePathFromUrl('/examples/test-world/map.json'), null,
    'a repo-relative URL is NOT a project URL any more, and must refuse');

  //Refusing beats guessing: the callers skip the write, rather than aiming it
  //somewhere unintended and relying on the server guard to catch it.
  C.eq(B.writePathFromUrl('/etc/passwd'), null, 'a URL outside the mount refuses');
  C.eq(B.writePathFromUrl('/projects'), null, 'the bare mount without a trailing slash refuses');
  C.eq(B.writePathFromUrl(''), null, 'an empty URL refuses');
  C.eq(B.writePathFromUrl(null), null, 'a null URL refuses');
  C.eq(B.writePathFromUrl(undefined), null, 'an undefined URL refuses');
}

//--- Project ids the sanitizer must accept --------------------------------------
{
  C.eq(C.load('?project=my-world').projectId, 'my-world', 'a bare id is accepted');
  C.eq(C.load('?project=my-world').projectUrl('layers.json'), '/projects/my-world/layers.json',
    'a bare id resolves into fetch space');
  C.eq(C.load('?project=examples/my-world').projectId, 'my-world',
    'a legacy examples/<name> path is reduced to the bare id (old recents keep working)');
  C.eq(C.load('?project=examples/my-world/').projectId, 'my-world',
    'a trailing slash is harmless');
  C.eq(C.load('?project=World_2.old').projectId, 'World_2.old',
    'dots, digits, underscores and case are all legal in a name');
}

//--- Project ids the sanitizer must reject --------------------------------------
//Falling back to DEFAULT_ID is correct, but it MUST be loud: silently opening a
//different world than the one requested reads as "my project is empty", which is the
//exact failure this codebase keeps producing.
{
  const bad = [
    ['../../etc',        'parent traversal'],
    ['a/b',              'a nested path'],
    ['..',               'bare dot-dot'],
    ['.',                'bare dot'],
    ['a\\b',             'a backslash separator'],
    ['/abs',             'an absolute path (must NOT be reinterpreted as the relative id "abs")'],
    [' ../x',            'leading whitespace hiding a traversal'],
    ['examples/',        'the bare prefix'],
    ['examples/a/b',     'a nested path under the prefix'],
    ['-leading-dash',    'a name that does not start alphanumeric'],
    ['x'.repeat(65),     'a name over 64 characters'],
    ['',                 'an empty id']
  ];
  for(const [id, why] of bad){
    C.eq(C.load('?project=' + encodeURIComponent(id), true).projectId, 'test-world', 'rejects ' + why);
  }
}

//--- openProject / consumeAutoOpen handshake -------------------------------------
//Without the breadcrumb, the ?project= navigation boots straight back to the Start
//Page, so opening a world takes two picks — which reads as "double-click is broken".
{
  const B = C.load('');
  B.openProject('my-world');
  C.eq(B._window.location.href, '/editor/?project=my-world', 'openProject navigates with ?project=');

  //Arriving at the world the breadcrumb named: consumed once, true once.
  const arrived = C.load('?project=my-world');
  arrived._window.sessionStorage.setItem('aland.autoOpenProject', 'my-world');
  C.eq(arrived.consumeAutoOpen(), true, 'consumeAutoOpen is true on the load openProject caused');
  C.eq(arrived.consumeAutoOpen(), false, 'and false the second time (one-shot)');

  //A breadcrumb for a DIFFERENT world must not auto-open this one.
  const elsewhere = C.load('?project=my-world');
  elsewhere._window.sessionStorage.setItem('aland.autoOpenProject', 'other-world');
  C.eq(elsewhere.consumeAutoOpen(), false, 'a breadcrumb naming another world does not auto-open');

  C.eq(C.load('?project=my-world').consumeAutoOpen(), false, 'no breadcrumb means no auto-open');
}

C.finish();
