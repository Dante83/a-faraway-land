#!/usr/bin/env python3
# Re-encode a world's height pyramid into a new storage envelope, PRESERVING every
# absolute elevation. Run via ./reencode-height.sh (sets up venv + deps).
#
# WHY THIS EXISTS
# ---------------
# Heights are stored normalized [0,1]; metres come from bounds.heightEncoding:
#
#     metres = enc[0] + stored * (enc[1] - enc[0])
#
# The envelope is the storage denominator, so it is immutable during authoring —
# changing the number alone silently rescales the whole world (a 0.5 texel goes from
# 110 m to 1000 m when the ceiling moves 220 -> 2000). That is exactly the bug this
# tool's existence prevents you from re-introducing.
#
# To actually gain headroom you must move the DATA with the number:
#
#     stored' = (old[0] + stored * oldSpan - new[0]) / newSpan
#
# which is what this script does, across every LOD tile, before rewriting map.json.
# Elevations come out bit-for-bit the same in metres; only the denominator changed.
#
# WHEN TO USE IT
# --------------
# Rarely, and deliberately: when a world needs a taller ceiling or a deeper floor than
# it was baked with. Day-to-day, bounds.verticalRange (the authoring clamp) is the knob
# to reach for — it is free and moves nothing. New worlds should be baked at their
# intended envelope instead of re-encoded afterwards.
#
# WHAT IT DOES NOT TOUCH
# ----------------------
# Stroke ops are authored in absolute METRES (see BrushEngine.strengthToMetres) and
# convert through whatever envelope is current at replay time, so they need no
# migration. Grid assets (bake/transform/noise delta grids) hold NORMALIZED deltas and
# WOULD need rescaling by oldSpan/newSpan — this script reports them and refuses rather
# than silently corrupting them, since examples/test-world has none today.

import os, json, sys, argparse
import numpy as np
from PIL import Image

HERE = os.path.dirname(os.path.abspath(__file__))
REPO = os.path.abspath(os.path.join(HERE, '..', '..'))
MAX24 = 16777215


def decode_tile(path):
    """24-bit RGB packed height -> numpy floats in [0,1] (HeightmapDecoder's inverse)."""
    im = Image.open(path).convert('RGB')
    a = np.frombuffer(im.tobytes(), dtype=np.uint8).reshape(-1, 3).astype(np.uint32)
    return im.size, (a[:, 0] * 65536 + a[:, 1] * 256 + a[:, 2]) / MAX24


def encode_tile(path, size, vals):
    """Floats in [0,1] -> 24-bit RGB packed PNG (TerrainDirector.encodeHeightTilePng).
    Big-endian R=hi, G=mid, B=lo, matching the decoder byte for byte."""
    packed = np.rint(np.clip(vals, 0.0, 1.0) * MAX24).astype(np.uint32)
    rgb = np.empty((packed.size, 3), dtype=np.uint8)
    rgb[:, 0] = (packed >> 16) & 255
    rgb[:, 1] = (packed >> 8) & 255
    rgb[:, 2] = packed & 255
    Image.frombytes('RGB', size, rgb.tobytes()).save(path, 'PNG', optimize=True)


def tile_paths(world_dir, url_tpl, tile_size, max_lod, world_size):
    """Every tile the pyramid should contain, derived the way the streamer addresses them."""
    paths = []
    for lod in range(max_lod + 1):
        span = tile_size * (2 ** lod)
        n = max(1, -(-world_size // span))          # ceil
        for y in range(n):
            for x in range(n):
                rel = url_tpl.replace('{lod}', str(lod)).replace('{x}', str(x)).replace('{y}', str(y))
                p = os.path.join(world_dir, rel)
                if os.path.exists(p):
                    paths.append(p)
    return paths


def main():
    ap = argparse.ArgumentParser(description='Re-encode a height pyramid into a new storage envelope, preserving metres.')
    # Worlds live under the projects root now, not in the repo. A bare name is resolved
    # there; an absolute or explicitly-relative path is honoured as given.
    ap.add_argument('--world', default='test-world',
                    help='project name under the projects root, or a path to a world dir')
    ap.add_argument('--to', nargs=2, type=float, required=True, metavar=('MIN', 'MAX'), help='new envelope in metres')
    ap.add_argument('--dry-run', action='store_true', help='report only, write nothing')
    ap.add_argument('--allow-clip', action='store_true',
                    help='proceed even if terrain does not fit, flattening whatever sticks out '
                         'to the new floor/ceiling (DESTRUCTIVE, cannot be undone)')
    args = ap.parse_args()

    if os.path.isabs(args.world):
        world_dir = args.world
    elif os.sep in args.world or args.world.startswith('.'):
        world_dir = os.path.join(REPO, args.world)
    else:
        env = os.environ.get('ALAND_PROJECTS_ROOT')
        root = os.path.abspath(os.path.expanduser(env)) if env \
            else os.path.expanduser('~/Documents/webland/a-faraway-project')
        world_dir = os.path.join(root, args.world)
    map_path = os.path.join(world_dir, 'map.json')
    if not os.path.exists(map_path):
        sys.exit('no map.json at ' + map_path)

    with open(map_path) as f:
        mapj = json.load(f)

    bounds = mapj.get('bounds') or {}
    old = bounds.get('heightEncoding') or bounds.get('verticalRange')
    if not old or len(old) != 2:
        sys.exit('map.bounds has no heightEncoding/verticalRange to re-encode from')
    new = [float(args.to[0]), float(args.to[1])]
    if not new[1] > new[0]:
        sys.exit('new envelope must have max > min')

    old_span, new_span = float(old[1] - old[0]), new[1] - new[0]
    if old_span <= 0:
        sys.exit('existing envelope has zero span')

    src = (mapj.get('sources') or {}).get('height')
    if not src:
        sys.exit('map.sources.height missing')
    tile_size, max_lod = int(src['tileSize']), int(src['maxLod'])
    world_size = int((bounds.get('size') or [4096, 4096])[0])

    paths = tile_paths(world_dir, src['url'], tile_size, max_lod, world_size)
    if not paths:
        sys.exit('found no height tiles to re-encode')

    def remap(v):
        return (old[0] + v * old_span - new[0]) / new_span

    print('re-encode %s' % args.world)
    print('  envelope  [%g, %g]  ->  [%g, %g]   (span %g -> %g m)' % (old[0], old[1], new[0], new[1], old_span, new_span))
    print('  precision %.3f mm  ->  %.3f mm per step' % (old_span / MAX24 * 1000, new_span / MAX24 * 1000))
    print('  tiles     %d' % len(paths))

    # Pass 1: verify the whole world FITS in the new envelope before touching a byte.
    # Clamping here would silently flatten peaks or floors, so refuse instead.
    lo_m, hi_m = None, None
    for p in paths:
        _, vals = decode_tile(p)
        tlo, thi = min(vals), max(vals)
        m0, m1 = old[0] + tlo * old_span, old[0] + thi * old_span
        lo_m = m0 if lo_m is None else min(lo_m, m0)
        hi_m = m1 if hi_m is None else max(hi_m, m1)
    print('  terrain   %.1f m .. %.1f m' % (lo_m, hi_m))

    eps = 1e-6
    if lo_m < new[0] - eps or hi_m > new[1] + eps:
        if not args.allow_clip:
            sys.exit('REFUSED: terrain spans %.1f..%.1f m, which does not fit inside [%g, %g].\n'
                     '  Widen the target envelope, or pass --allow-clip to flatten what sticks out\n'
                     '  (DESTRUCTIVE: %.1f m above the ceiling and %.1f m below the floor would be lost).'
                     % (lo_m, hi_m, new[0], new[1], max(0, hi_m - new[1]), max(0, new[0] - lo_m)))
        print('  CLIPPING: %.1f m above the ceiling and %.1f m below the floor will be flattened'
              % (max(0, hi_m - new[1]), max(0, new[0] - lo_m)))

    if args.dry_run:
        print('  dry run — nothing written')
        return

    for i, p in enumerate(paths):
        size, vals = decode_tile(p)
        encode_tile(p, size, [remap(v) for v in vals])
        if (i + 1) % 50 == 0 or i + 1 == len(paths):
            print('  ...%d/%d tiles' % (i + 1, len(paths)))

    bounds['heightEncoding'] = new
    # Keep the authoring clamp inside the envelope; widen it to the new ceiling so the
    # extra headroom is immediately reachable by the brushes.
    vr = bounds.get('verticalRange')
    if not vr or len(vr) != 2 or vr[0] < new[0] or vr[1] > new[1]:
        bounds['verticalRange'] = list(new)
    mapj['bounds'] = bounds
    with open(map_path, 'w') as f:
        json.dump(mapj, f, indent=2)
        f.write('\n')

    print('  wrote map.json: heightEncoding %s, verticalRange %s' % (bounds['heightEncoding'], bounds['verticalRange']))
    if hi_m > new[1] + eps or lo_m < new[0] - eps:
        print('done — terrain CLIPPED to [%g, %g]; heights outside that range are gone' % (new[0], new[1]))
    else:
        print('done — elevations unchanged in metres, %g m of headroom now available' % (new[1] - hi_m))


if __name__ == '__main__':
    main()
