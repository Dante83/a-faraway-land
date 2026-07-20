#!/usr/bin/env python3
# Scaffold a NEW, FLAT world: height + splat pyramids, PBR materials, map.json.
# Run via ./new-world.sh (sets up venv + deps).
#
#   ./new-world.sh --name my-world --size 8192 --envelope 0 4000 --base-height 0
#
# WHY FLAT
# --------
# A new project is a canvas, not a landscape. The editor's own tooling (noise
# generator, erosion, brushes, hydrology) is what shapes terrain now, so baking
# procedural hills at creation just gives you someone else's shapes to undo.
# bake-test-world.py still exists if you want the procedural demo world.
#
# STARTING HEIGHT
# ---------------
# --base-height sets the elevation of that flat plane in METRES. It is the seabed
# floor: put it below your intended sea level and the whole world starts underwater,
# ready to be pulled up into islands; put it at 0 with a floor below and you can carve
# down into it. It must sit inside the envelope, since that is what heights encode to.
#
# ENVELOPE vs SIZE
# ----------------
# --envelope is bounds.heightEncoding: the immutable [0,1] storage denominator and the
# hard ceiling every brush clamps at. Choose it generously here — widening it later
# means re-encoding every tile (see reencode-height.py). 24-bit storage makes width
# nearly free: 0.24 mm per step over 4 km, 1.2 mm over a full planetary range.
# --size is the XZ extent in metres; the LOD pyramid depth is derived from it.

import os, json, math, argparse, sys, time, shutil
import numpy as np
from PIL import Image

HERE = os.path.dirname(os.path.abspath(__file__))
REPO = os.path.abspath(os.path.join(HERE, '..', '..'))
MAX24 = 16777215
MATERIAL_RESOLUTION = 64

# Same starter palette as bake-test-world: flat-colour albedo, flat world-up normal,
# flat ORM. Enough for the MaterialLibrary's "every material has all three maps" rule;
# the asset importer replaces them once you bring in real textures.
MATERIALS = [
    {'name': 'grass', 'albedo': ( 95, 145,  60), 'orm': (255, 220, 0), 'tiling': 8.0, 'heightBlend': 0.3},
    {'name': 'dirt',  'albedo': (125,  95,  60), 'orm': (255, 200, 0), 'tiling': 8.0, 'heightBlend': 0.3},
    {'name': 'rock',  'albedo': (115, 110, 105), 'orm': (240, 180, 0), 'tiling': 8.0, 'heightBlend': 0.3},
    {'name': 'sand',  'albedo': (220, 200, 140), 'orm': (255, 230, 0), 'tiling': 8.0, 'heightBlend': 0.3},
]


def default_projects_root():
    """Where worlds live: outside the repo, so a project is a document you own rather
    than a directory in a checkout. Mirrors editor/vite.config.js."""
    env = os.environ.get('ALAND_PROJECTS_ROOT')
    if env:
        return os.path.abspath(os.path.expanduser(env))
    return os.path.expanduser('~/Documents/webland/a-faraway-project')


def write_manifest(out_dir, name, map_json):
    """The .aland project file — the thing you actually open. Key order is the on-disk
    order, so the magic tag lands on line 2 where `head -2` and a grep both find it."""
    now = int(time.time() * 1000)
    doc = {}
    doc['__aland__'] = 'A-LAND-PROJECT'
    doc['formatVersion'] = 1
    doc['name'] = name
    doc['created'] = now
    doc['modified'] = now
    doc['app'] = {'schema': map_json.get('version'), 'editor': None}
    doc['world'] = {'map': 'map.json'}
    doc['sidecars'] = {'layers': 'layers.json', 'assets': 'assets.json',
                       'objects': 'objects.json', 'sounds': 'sounds.json',
                       'cookies': 'cookies.json'}
    # A new world has no settings and no session yet; the editor fills these in.
    doc['settings'] = {}
    doc['session'] = {}
    path = os.path.join(out_dir, name + '.aland')
    with open(path, 'w') as f:
        json.dump(doc, f, indent=2)
        f.write('\n')
    return path


def encode_flat_height_png(stored, tile_size):
    """One flat tile, packed 24-bit big-endian RGB (HeightmapDecoder's layout)."""
    v = int(round(max(0.0, min(1.0, stored)) * MAX24))
    px = np.empty((tile_size, tile_size, 3), dtype=np.uint8)
    px[:, :, 0] = (v >> 16) & 255
    px[:, :, 1] = (v >> 8) & 255
    px[:, :, 2] = v & 255
    return Image.fromarray(px, mode='RGB')


def bake_material(out_dir, spec):
    name = spec['name']
    mat_dir = os.path.join(out_dir, 'materials', name)
    os.makedirs(mat_dir, exist_ok=True)
    n = MATERIAL_RESOLUTION
    Image.new('RGB', (n, n), spec['albedo']).save(os.path.join(mat_dir, 'albedo.png'), 'PNG')
    Image.new('RGB', (n, n), (128, 128, 255)).save(os.path.join(mat_dir, 'normal.png'), 'PNG')
    Image.new('RGB', (n, n), spec['orm']).save(os.path.join(mat_dir, 'orm.png'), 'PNG')
    # Flat mid-grey height = no parallax relief until a real map is imported.
    Image.new('L', (n, n), 128).save(os.path.join(mat_dir, 'height.png'), 'PNG')


def main():
    ap = argparse.ArgumentParser(description='Scaffold a new flat world.')
    ap.add_argument('--name', required=True, help='project name (becomes <projects root>/<name>/)')
    ap.add_argument('--size', type=int, default=4096, help='world XZ extent in metres (default 4096)')
    ap.add_argument('--depth', type=int, default=None, help='world Z extent if not square')
    ap.add_argument('--tile-size', type=int, default=256, help='texels per tile (default 256)')
    ap.add_argument('--envelope', nargs=2, type=float, default=[0.0, 4000.0], metavar=('MIN', 'MAX'),
                    help='storage envelope in metres (default 0 4000)')
    ap.add_argument('--base-height', type=float, default=None,
                    help='starting elevation of the flat plane in metres (default: envelope min)')
    ap.add_argument('--out', default=None,
                    help='output dir (default <projects root>/<name>; $ALAND_PROJECTS_ROOT overrides the root)')
    ap.add_argument('--force', action='store_true', help='overwrite an existing project dir')
    args = ap.parse_args()

    size_x = int(args.size)
    size_z = int(args.depth if args.depth else args.size)
    tile = int(args.tile_size)
    enc = [float(args.envelope[0]), float(args.envelope[1])]
    if not enc[1] > enc[0]:
        sys.exit('--envelope needs MAX > MIN')
    if size_x < tile or size_z < tile:
        sys.exit('--size must be at least one tile (%d m)' % tile)

    base = enc[0] if args.base_height is None else float(args.base_height)
    if base < enc[0] or base > enc[1]:
        sys.exit('--base-height %g m is outside the envelope [%g, %g]' % (base, enc[0], enc[1]))

    span = enc[1] - enc[0]
    stored = (base - enc[0]) / span

    # Pyramid depth: enough levels that the coarsest tile spans the whole world, so the
    # CDLOD quadtree has a single root (partial roots are legal — the director ceils —
    # but one root keeps the common case tidy).
    max_lod = max(0, math.ceil(math.log2(max(size_x, size_z) / tile)))

    out_dir = args.out or os.path.join(default_projects_root(), args.name)
    if not os.path.isabs(out_dir):
        out_dir = os.path.join(REPO, out_dir)
    # Guard the FOLDER, not map.json. Checking only for a map meant a name that already
    # named a directory would scaffold straight INTO it, mixing a new world's tiles with
    # whatever was already there — the failure mode is silent and only shows up later as
    # tiles that do not belong to this world.
    if os.path.isdir(out_dir) and not args.force:
        sys.exit('%s already exists — pick another name, or pass --force to replace it' % out_dir)

    if os.path.isdir(out_dir) and args.force:
        shutil.rmtree(out_dir)

    print('scaffolding %s' % out_dir)
    print('  size      %d x %d m,  tile %d,  LODs 0..%d' % (size_x, size_z, tile, max_lod))
    print('  envelope  [%g, %g] m   (%.3f mm per step)' % (enc[0], enc[1], span / MAX24 * 1000))
    print('  flat at   %g m  (stored %.6f)' % (base, stored))

    # Every tile of a flat world is byte-identical, so encode each layer ONCE and reuse
    # the buffer — the difference between a second and several minutes on a big pyramid.
    height_img = encode_flat_height_png(stored, tile)
    # Splat: 100% the first material (R channel), nothing else. splat2 is all-zero but
    # must EXIST — the director will not render a node until its splat2 half is cached.
    splat_px = np.zeros((tile, tile, 4), dtype=np.uint8)
    splat_px[:, :, 0] = 255
    splat_img = Image.fromarray(splat_px, mode='RGBA')
    splat2_img = Image.fromarray(np.zeros((tile, tile, 4), dtype=np.uint8), mode='RGBA')

    n_tiles = 0
    for lod in range(max_lod + 1):
        span_m = tile * (2 ** lod)
        nx = max(1, math.ceil(size_x / span_m))
        nz = max(1, math.ceil(size_z / span_m))
        for kind, img in (('height', height_img), ('splat', splat_img), ('splat2', splat2_img)):
            d = os.path.join(out_dir, 'tiles', kind, str(lod))
            os.makedirs(d, exist_ok=True)
            for y in range(nz):
                for x in range(nx):
                    img.save(os.path.join(d, '%d_%d.png' % (x, y)), 'PNG', optimize=True)
        n_tiles += nx * nz
    print('  wrote     %d tiles x 3 pyramids' % n_tiles)

    for spec in MATERIALS:
        bake_material(out_dir, spec)
    print('  materials %s' % ', '.join(m['name'] for m in MATERIALS))

    map_json = {
        'version': '0.1.0',
        'bounds': {
            'size': [size_x, size_z],
            # The immutable storage denominator. See core/schema.js.
            'heightEncoding': enc,
            # Authoring clamp; starts as the whole envelope.
            'verticalRange': list(enc),
            # Elevation the world was scaffolded flat at — also what the far field
            # synthesizes to for tiles outside the authored area.
            'baseHeight': base,
        },
        'sources': {
            'height': {'type': 'heightmap-png', 'url': 'tiles/height/{lod}/{x}_{y}.png',
                       'tileSize': tile, 'maxLod': max_lod},
            'splat':  {'type': 'splatmap-rgba', 'url': 'tiles/splat/{lod}/{x}_{y}.png',
                       'tileSize': tile, 'maxLod': max_lod},
            'splat2': {'type': 'splatmap-rgba', 'url': 'tiles/splat2/{lod}/{x}_{y}.png',
                       'tileSize': tile, 'maxLod': max_lod},
        },
        'materials': [
            {
                'name': m['name'],
                'albedo': 'materials/{0}/albedo.png'.format(m['name']),
                'normal': 'materials/{0}/normal.png'.format(m['name']),
                'orm':    'materials/{0}/orm.png'.format(m['name']),
                'height': 'materials/{0}/height.png'.format(m['name']),
                'tiling': m['tiling'],
                'heightBlend': m['heightBlend'],
            } for m in MATERIALS
        ],
        'layers': [
            {'source': 'splat',  'channelMap': {'r': 'grass', 'g': 'dirt', 'b': 'rock', 'a': 'sand'}},
            {'source': 'splat2', 'channelMap': {}},
        ],
    }
    with open(os.path.join(out_dir, 'map.json'), 'w') as f:
        json.dump(map_json, f, indent=2)
        f.write('\n')

    manifest = write_manifest(out_dir, args.name, map_json)
    print('  project   %s' % os.path.basename(manifest))

    # Absolute: the path is no longer repo-relative, and os.path.relpath would print a
    # string of ../../ that helps nobody.
    print('done — open it from the Start Page, or with /editor/?project=%s' % args.name)
    print('       %s' % out_dir)


if __name__ == '__main__':
    main()
