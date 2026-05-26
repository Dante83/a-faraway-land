#!/usr/bin/env python3
# Bake a small noise-based test world into examples/test-world/.
# Demonstrates the LOD pyramid + map.json conventions without needing the editor.
# Each LOD level is a SEPARATE single-resolution file per the streaming model —
# the runtime never mip-maps; the LOD system IS the mip system.

import os, json, math

from PIL import Image

WORLD_SIZE = 512        # world units (XZ square)
TILE_SIZE = 256         # pixels per tile (= world units per LOD-0 tile)
MAX_LOD = 1             # LODs 0..MAX_LOD
VERTICAL_RANGE = 64     # max height in world units (height = pixel/255 * range)
SEED = 1337
NOISE_OCTAVES = 4
NOISE_BASE_FREQ = 4.0 / WORLD_SIZE  # ~4 humps across the world

OUT_DIR = os.path.abspath(os.path.join(
    os.path.dirname(__file__), '..', '..', 'examples', 'test-world'
))


def _hash(xi, yi, seed):
    n = (xi * 73856093) ^ (yi * 19349663) ^ (seed * 83492791)
    n = (n ^ (n >> 13)) & 0xffffffff
    return ((n * 1274126177) & 0xffffffff) / 2147483648.0 - 1.0


def value_noise(x, y, seed):
    x0 = math.floor(x); y0 = math.floor(y)
    fx = x - x0; fy = y - y0
    a = _hash(x0, y0, seed); b = _hash(x0 + 1, y0, seed)
    c = _hash(x0, y0 + 1, seed); d = _hash(x0 + 1, y0 + 1, seed)
    sx = fx * fx * (3 - 2 * fx)
    sy = fy * fy * (3 - 2 * fy)
    return (a * (1 - sx) + b * sx) * (1 - sy) + (c * (1 - sx) + d * sx) * sy


def fractal_noise(x, y):
    total = 0.0
    amp = 1.0
    freq = NOISE_BASE_FREQ
    norm = 0.0
    for o in range(NOISE_OCTAVES):
        total += amp * value_noise(x * freq, y * freq, SEED + o * 17)
        norm += amp
        amp *= 0.5
        freq *= 2.0
    return total / norm


def sample_world(world_x, world_z):
    n = fractal_noise(world_x, world_z)
    # n is roughly [-1, 1]; map to [0, 255] byte.
    return max(0, min(255, int((n * 0.5 + 0.5) * 255)))


def bake_tile(lod, tile_x, tile_y):
    lod_world_size = TILE_SIZE * (1 << lod)
    #Edge-aligned sampling: pixel 0 lands on the tile's left edge, pixel
    #(TILE_SIZE-1) lands on the right edge. That way tile (n).right and
    #tile (n+1).left sample the same world point, eliminating between-tile
    #height-mismatch seams. The previous /TILE_SIZE step left a one-unit
    #gap between adjacent tiles' edge samples.
    pixel_world_step = lod_world_size / (TILE_SIZE - 1)
    origin_world_x = tile_x * lod_world_size
    origin_world_z = tile_y * lod_world_size
    pixels = bytearray(TILE_SIZE * TILE_SIZE)
    i = 0
    for py in range(TILE_SIZE):
        wz = origin_world_z + py * pixel_world_step
        for px in range(TILE_SIZE):
            wx = origin_world_x + px * pixel_world_step
            pixels[i] = sample_world(wx, wz)
            i += 1
    img = Image.frombytes('L', (TILE_SIZE, TILE_SIZE), bytes(pixels))
    path = os.path.join(OUT_DIR, 'tiles', 'height', str(lod), '{0}_{1}.png'.format(tile_x, tile_y))
    os.makedirs(os.path.dirname(path), exist_ok=True)
    img.save(path, 'PNG')
    return path


def main():
    print('Baking test world into {0}'.format(OUT_DIR))
    os.makedirs(OUT_DIR, exist_ok=True)

    tiles_written = 0
    for lod in range(MAX_LOD + 1):
        lod_world_size = TILE_SIZE * (1 << lod)
        ntiles_x = max(1, math.ceil(WORLD_SIZE / lod_world_size))
        ntiles_z = max(1, math.ceil(WORLD_SIZE / lod_world_size))
        for ty in range(ntiles_z):
            for tx in range(ntiles_x):
                path = bake_tile(lod, tx, ty)
                rel = os.path.relpath(path, OUT_DIR)
                print('  LOD {0} tile ({1},{2}) -> {3}'.format(lod, tx, ty, rel))
                tiles_written += 1

    map_json = {
        'version': '0.1.0',
        'bounds': {'size': [WORLD_SIZE, WORLD_SIZE], 'verticalRange': [0, VERTICAL_RANGE]},
        'sources': {
            'height': {
                'type': 'heightmap-png',
                'url': 'tiles/height/{lod}/{x}_{y}.png',
                'tileSize': TILE_SIZE,
                'maxLod': MAX_LOD
            }
        },
        'materials': [],
        'layers': []
    }
    map_path = os.path.join(OUT_DIR, 'map.json')
    with open(map_path, 'w') as f:
        json.dump(map_json, f, indent=2)
    print('\nWrote map.json ({0} tiles total)'.format(tiles_written))


if __name__ == '__main__':
    main()
