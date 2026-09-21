import os, re

#Concatenate a-land's runtime + core source files into a single dist bundle
#consumable via <script src="dist/a-land.vX.Y.Z.js"></script>.
#Adapted from A-Starry-Sky/src/python/make-combined.py; terser/minification
#stripped for v0.1 — re-add in Phase F (polish).

def main():
    output_dir = '../../dist/'
    output_filename = 'a-land.v0.1.0.js'
    relative_dir = output_dir + output_filename
    file_dir = os.path.abspath(relative_dir)

    #Files to concatenate, in load order.
    #ALand.js MUST be first — it defines window.ALand that the rest attaches to.
    #A-Frame registrations (components, primitives) come after.
    js_dir = '../js/'
    #Order matters: ALand.js defines the namespace; core/* attach utilities to
    #ALand.core; runtime/* registers A-Frame components/primitives that may
    #reference ALand.core symbols at construct time. Dependency order within
    #core: version → schema (schema imports parseVersion/compareVersions).
    #
    #IMPORTANT: when adding/reordering files here, also update the matching
    #<script> tag list in examples/hello-world/index.html (dev-mode includes).
    #Dist consumers (`<script src="dist/a-land.v0.1.0.js">`) automatically pick
    #up changes after rebuild; dev-mode consumers don't.
    js_fil_names = [
        'ALand.js',
        'core/version.js',
        'core/schema.js',
        'core/tile-math.js',
        'core/mip-generator.js',
        'core/history.js',
        'core/world-authority.js',
        'core/material-extensions.js',
        'core/acoustics.js',
        'core/lights.js',
        'core/csm.js',
        #The sampler budget gate (ALand.debug.textureUnits). Unlike the diagnostics
        #OVERLAYS, this one draws no chrome -- it is a console function, and the dist
        #build is exactly where we need to be able to ask the question.
        'runtime/diagnostics/texture-unit-audit.js',
        #Phase C runtime: shaders → material → patch → streaming → director → A-Frame glue.
        #Phase D adds: MaterialLibrary, SplatmapDecoder.
        'runtime/shading/shaders.js',
        'runtime/shading/TerrainMaterial.js',
        'runtime/shading/MaterialLibrary.js',
        'runtime/shading/ObjectMaterial.js',
        'runtime/geometry/CDLODPatch.js',
        'runtime/streaming/HeightmapDecoder.js',
        'runtime/streaming/SplatmapDecoder.js',
        'runtime/streaming/TileTextureArray.js',
        'runtime/streaming/TileCache.js',
        'runtime/streaming/TileStreamer.js',
        'runtime/terrain/TerrainSunCSM.js',
        'runtime/director/TerrainDirector.js',
        #Editor brush layer. registry → engine → field adapters MUST precede the
        #per-tool kernels (kernels self-register at load). The individual tool
        #files are globbed below so a new tool is just a dropped-in file — no edit
        #here, no edit to the editor's <script> list beyond its own pre-wired tag.
        'runtime/tools/registry.js',
        'runtime/tools/BrushEngine.js',
        'runtime/tools/BrushTip.js',
        'runtime/tools/HeightField.js',
        'runtime/tools/SplatField.js',
        'runtime/components/land-terrain.js',
        'runtime/primitives/a-land-terrain.js',
    ]

    #Glob the tool kernels (alphabetical, deterministic) and splice them in right
    #after the field adapters. Order among tool files is irrelevant — each only
    #calls registry.register — so a sorted glob keeps the swarm contention-free.
    tools_dir = os.path.abspath(js_dir + 'runtime/tools/')
    explicit_tools = {'registry.js', 'BrushEngine.js', 'BrushTip.js', 'HeightField.js', 'SplatField.js'}
    kernel_files = sorted(
        f for f in os.listdir(tools_dir)
        if f.endswith('.js') and f not in explicit_tools
    )
    insert_at = js_fil_names.index('runtime/components/land-terrain.js')
    for k in kernel_files:
        js_fil_names.insert(insert_at, 'runtime/tools/' + k)
        insert_at += 1

    os.makedirs(os.path.abspath(output_dir), exist_ok=True)

    #Strip any Node-specific export blocks (legacy pattern from sibling projects)
    #then concatenate.
    regex = re.compile(r"(if\(typeof\sexports\s.*?\})", re.DOTALL)
    code_blocks = []
    for js_fil_name in js_fil_names:
        fil_path = os.path.abspath(js_dir + js_fil_name)
        with open(fil_path, 'r') as f:
            code_block = f.read()
            out_code = re.sub(regex, '', code_block)
            code_blocks.append(out_code)

    combined_code = '\n'.join(code_blocks)
    with open(file_dir, 'w') as w:
        w.write(combined_code)
        print("Combined file written: " + file_dir)

if __name__ == '__main__':
    main()
