#!/usr/bin/env python3
# Bake a small test world (heightmap pyramid + splatmap pyramid + procedural
# PBR materials) into examples/test-world/. Demonstrates the LOD pyramid +
# map.json conventions without needing the editor.
# Each LOD level is a SEPARATE single-resolution file per the streaming model.

import os, json, math
from PIL import Image

WORLD_SIZE = 4096       # world units (XZ square)
TILE_SIZE = 256         # pixels per tile (= world units per LOD-0 tile)
MAX_LOD = 4             # LODs 0..MAX_LOD; 4096 = 256 * 2^4
VERTICAL_RANGE = 220    # max height in world units (deep enough to feel like a world, not a snowglobe)
SEED = 1337
NOISE_OCTAVES = 6
NOISE_BASE_FREQ = 2.0 / WORLD_SIZE   # 2 continental cycles across the world
# Bias terrain toward lowlands so we get more beach/valley area.
# n01 ** ELEVATION_GAMMA — gamma > 1 squashes mid, expands low.
ELEVATION_GAMMA = 1.4

MATERIAL_RESOLUTION = 64

#Simple colour PBR test materials. Albedo as flat RGB; normal as flat (128,128,255)
#world-up; ORM as flat (occlusion, roughness, metallic).
MATERIALS = [
    {'name': 'grass', 'albedo': ( 95, 145,  60), 'orm': (255, 220,   0), 'tiling': 8.0, 'heightBlend': 0.3},
    {'name': 'dirt',  'albedo': (125,  95,  60), 'orm': (255, 200,   0), 'tiling': 8.0, 'heightBlend': 0.3},
    {'name': 'rock',  'albedo': (115, 110, 105), 'orm': (240, 180,   0), 'tiling': 8.0, 'heightBlend': 0.3},
    {'name': 'sand',  'albedo': (220, 200, 140), 'orm': (255, 230,   0), 'tiling': 8.0, 'heightBlend': 0.3},
]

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


def sample_height_byte(world_x, world_z):
    n = fractal_noise(world_x, world_z)              # ~[-1, 1]
    n01 = max(0.0, min(1.0, n * 0.5 + 0.5))           # [0, 1]
    n01 = n01 ** ELEVATION_GAMMA                      # bias toward lowlands
    return max(0, min(255, int(n01 * 255)))


def smoothstep(edge0, edge1, x):
    t = max(0.0, min(1.0, (x - edge0) / (edge1 - edge0)))
    return t * t * (3 - 2 * t)


def material_weights_for_height(h_norm):
    """Splatmap weights (grass, dirt, rock, sand) summing to 1.0 for h in [0, 1].
    Broader sand zone so beaches actually surface in valleys at the new scale."""
    grass = 1.0 - smoothstep(0.20, 0.45, h_norm)
    rock  = smoothstep(0.55, 0.80, h_norm)
    dirt  = max(0.0, 1.0 - grass - rock)
    sand  = 0.0
    if h_norm < 0.18:
        sand_amount = (0.18 - h_norm) / 0.18
        sand  = sand_amount
        grass = max(0.0, grass - sand)
    total = grass + dirt + rock + sand
    if total <= 0:
        return (0.25, 0.25, 0.25, 0.25)
    return (grass / total, dirt / total, rock / total, sand / total)


def bake_height_tile(lod, tile_x, tile_y):
    lod_world_size = TILE_SIZE * (1 << lod)
    #Edge-aligned: pixel 0 → tile left edge, pixel (TILE_SIZE-1) → tile right edge.
    #Adjacent tiles share their boundary sample so heights match across seams.
    pixel_world_step = lod_world_size / (TILE_SIZE - 1)
    origin_world_x = tile_x * lod_world_size
    origin_world_z = tile_y * lod_world_size
    pixels = bytearray(TILE_SIZE * TILE_SIZE)
    i = 0
    for py in range(TILE_SIZE):
        wz = origin_world_z + py * pixel_world_step
        for px in range(TILE_SIZE):
            wx = origin_world_x + px * pixel_world_step
            pixels[i] = sample_height_byte(wx, wz)
            i += 1
    img = Image.frombytes('L', (TILE_SIZE, TILE_SIZE), bytes(pixels))
    path = os.path.join(OUT_DIR, 'tiles', 'height', str(lod), '{0}_{1}.png'.format(tile_x, tile_y))
    os.makedirs(os.path.dirname(path), exist_ok=True)
    img.save(path, 'PNG')
    return path


def bake_splat_tile(lod, tile_x, tile_y):
    lod_world_size = TILE_SIZE * (1 << lod)
    pixel_world_step = lod_world_size / (TILE_SIZE - 1)
    origin_world_x = tile_x * lod_world_size
    origin_world_z = tile_y * lod_world_size
    pixels = bytearray(TILE_SIZE * TILE_SIZE * 4)
    i = 0
    for py in range(TILE_SIZE):
        wz = origin_world_z + py * pixel_world_step
        for px in range(TILE_SIZE):
            wx = origin_world_x + px * pixel_world_step
            h_norm = sample_height_byte(wx, wz) / 255.0
            r, g, b, a = material_weights_for_height(h_norm)
            pixels[i + 0] = int(round(r * 255))
            pixels[i + 1] = int(round(g * 255))
            pixels[i + 2] = int(round(b * 255))
            pixels[i + 3] = int(round(a * 255))
            i += 4
    img = Image.frombytes('RGBA', (TILE_SIZE, TILE_SIZE), bytes(pixels))
    path = os.path.join(OUT_DIR, 'tiles', 'splat', str(lod), '{0}_{1}.png'.format(tile_x, tile_y))
    os.makedirs(os.path.dirname(path), exist_ok=True)
    img.save(path, 'PNG')
    return path


def bake_material(spec):
    name = spec['name']
    mat_dir = os.path.join(OUT_DIR, 'materials', name)
    os.makedirs(mat_dir, exist_ok=True)
    Image.new('RGB', (MATERIAL_RESOLUTION, MATERIAL_RESOLUTION), spec['albedo']).save(
        os.path.join(mat_dir, 'albedo.png'), 'PNG'
    )
    #Flat tangent-space normal map: (0.5, 0.5, 1) packed as RGB → (128, 128, 255).
    Image.new('RGB', (MATERIAL_RESOLUTION, MATERIAL_RESOLUTION), (128, 128, 255)).save(
        os.path.join(mat_dir, 'normal.png'), 'PNG'
    )
    Image.new('RGB', (MATERIAL_RESOLUTION, MATERIAL_RESOLUTION), spec['orm']).save(
        os.path.join(mat_dir, 'orm.png'), 'PNG'
    )
    return mat_dir


def main():
    import time
    print('Baking test world into {0}'.format(OUT_DIR))
    print('  size {0}x{0} world units, {1} LOD levels, vertical range [0, {2}]'.format(
        WORLD_SIZE, MAX_LOD + 1, VERTICAL_RANGE
    ))
    os.makedirs(OUT_DIR, exist_ok=True)

    t0 = time.time()
    height_tiles = 0
    splat_tiles = 0
    for lod in range(MAX_LOD + 1):
        lod_world_size = TILE_SIZE * (1 << lod)
        ntiles_x = max(1, math.ceil(WORLD_SIZE / lod_world_size))
        ntiles_z = max(1, math.ceil(WORLD_SIZE / lod_world_size))
        lod_t0 = time.time()
        for ty in range(ntiles_z):
            for tx in range(ntiles_x):
                bake_height_tile(lod, tx, ty); height_tiles += 1
                bake_splat_tile(lod, tx, ty);  splat_tiles += 1
        print('  LOD {0}: {1}x{1} tiles in {2:.1f}s'.format(
            lod, ntiles_x, time.time() - lod_t0
        ))
    print('  totals: {0} height + {1} splat tiles in {2:.1f}s'.format(
        height_tiles, splat_tiles, time.time() - t0
    ))

    for spec in MATERIALS:
        d = bake_material(spec)
        print('  procedural material: {0} -> {1}'.format(spec['name'], os.path.relpath(d, OUT_DIR)))

    # Preserve any hand-edited materials + layers in an existing map.json.
    # This lets the bake be re-run idempotently without losing the user's
    # links to real PBR sets (which live outside the bake's control).
    map_path = os.path.join(OUT_DIR, 'map.json')
    existing_materials = None
    existing_layers = None
    if os.path.exists(map_path):
        try:
            with open(map_path) as f:
                existing = json.load(f)
            existing_materials = existing.get('materials')
            existing_layers = existing.get('layers')
        except Exception as e:
            print('  warning: could not parse existing map.json ({0}); will overwrite'.format(e))

    map_json = {
        'version': '0.1.0',
        'bounds': {'size': [WORLD_SIZE, WORLD_SIZE], 'verticalRange': [0, VERTICAL_RANGE]},
        'sources': {
            'height': {
                'type': 'heightmap-png',
                'url': 'tiles/height/{lod}/{x}_{y}.png',
                'tileSize': TILE_SIZE,
                'maxLod': MAX_LOD
            },
            'splat': {
                'type': 'splatmap-rgba',
                'url': 'tiles/splat/{lod}/{x}_{y}.png',
                'tileSize': TILE_SIZE,
                'maxLod': MAX_LOD
            }
        },
        'materials': existing_materials if existing_materials else [
            {
                'name': m['name'],
                'albedo': 'materials/{0}/albedo.png'.format(m['name']),
                'normal': 'materials/{0}/normal.png'.format(m['name']),
                'orm':    'materials/{0}/orm.png'.format(m['name']),
                'tiling': m['tiling'],
                'heightBlend': m['heightBlend']
            } for m in MATERIALS
        ],
        'layers': existing_layers if existing_layers else [
            {
                'source': 'splat',
                'channelMap': {'r': 'grass', 'g': 'dirt', 'b': 'rock', 'a': 'sand'}
            }
        ]
    }
    with open(map_path, 'w') as f:
        json.dump(map_json, f, indent=2)
    print('\nWrote map.json (bounds + sources updated; materials/layers {0})'.format(
        'preserved from previous map.json' if existing_materials else 'written from scratch'
    ))


if __name__ == '__main__':
    main()
