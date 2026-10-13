/* The in-editor book (Help ▸ Documentation).
   One entry per chapter: { id, group, title, html }. `html` is rendered as-is in the reading
   pane, so write ordinary HTML: <h2>, <p>, <ul>, <img>, <table>, <kbd>, <code>, and
   <div class="tip"> for a callout. Groups appear in the order they first show up here. */
(function () {
  function stub(blurb) {
    return '<p>' + blurb + '</p><p class="todo">[This chapter has not been written yet.]</p>';
  }
  window.ALAND_DOCS = [
    { id: "start",  group: "Basics",  title: "Getting started",            html: stub("What A Faraway Land is, and the shortest path from a new project to a painted world.") },
    { id: "nav",    group: "Basics",  title: "Moving around",              html: stub("Camera modes, navigation and the viewport controls.") },
    { id: "proj",   group: "Basics",  title: "Projects and saving",        html: stub("New, open, save, and how a project is stored on disk.") },
    { id: "layers", group: "Terrain", title: "Layers",                     html: stub("The layer list, blend modes, masks, and per-layer undo.") },
    { id: "sculpt", group: "Terrain", title: "Sculpting",                  html: stub("Brushes and their options.") },
    { id: "select", group: "Terrain", title: "Selection and transforms",   html: stub("Marquee, lasso, and moving, scaling or rotating a selection.") },
    { id: "noise",  group: "Terrain", title: "Noise generator",            html: stub("Noise layers and their archetypes.") },
    { id: "tex",    group: "Surface", title: "Textures and materials",     html: stub("Material assets and painting textures.") },
    { id: "paths",  group: "Surface", title: "Roads and paths",            html: stub("Drawing routes, junctions, bridges and stairs.") },
    { id: "obj",    group: "Surface", title: "Objects",                    html: stub("Importing, placing and configuring objects.") },
    { id: "water",  group: "World",   title: "Water and buoyancy",         html: stub("Sea level, water and floating objects.") },
    { id: "light",  group: "World",   title: "Lighting and sky",           html: stub("Lights, the sun and the baked lighting.") },
    { id: "sound",  group: "World",   title: "Sound and ambience",         html: stub("Sound sources, wind, water and ambience beds.") },
    { id: "export", group: "Output",  title: "Import, export and Compile Land", html: stub("Heightmap import and export, and building a finished world.") }
  ];
})();
