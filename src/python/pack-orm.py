r"""Pack PBR maps into a single ORM (RGB) or ORMH (RGBA) image for the
a-land terrain shader.

ORM convention (matches glTF / Substance / our shader):
  R = Ambient Occlusion
  G = Roughness
  B = Metallic
  A = Height  (optional; only present when --height is passed)

Two input modes:

1) Separate maps (most common authoring output, e.g. dirtwithrocks_*):
   pack-orm.py separate \
     --ao     path/to/ao.png \
     --rough  path/to/roughness.png \
     --metal  path/to/metallic.png \
     --height path/to/height.png \   # optional
     --out    path/to/material-orm.png

   Any of --ao/--rough/--metal/--height may be omitted; missing channels
   default to AO=255, Rough=128, Metal=0, Height=0.

2) Re-packed channel swap (e.g. ArtStation's RMAOS, Quixel's MROS, etc.):
   pack-orm.py swap \
     --input  path/to/coastbeach02_rmaos.png \
     --layout RMAOS \
     --height path/to/separate_height.png \   # optional
     --out    path/to/coastbeach02-orm.png

   --layout is a 3-or-4-char string naming the channels in R,G,B[,A] order
   of the input. Letters used: A=AmbientOcclusion, R=Roughness, M=Metallic.
   Any other letter (e.g. S for SSS in RMAOS) is ignored. Height in this
   mode is always passed separately (most packed formats don't carry it).
"""

import argparse
import sys
from PIL import Image


def _ensure_grayscale(img):
    """Return the input image as a single-channel L (8-bit grayscale)."""
    if img.mode == 'L':
        return img
    if img.mode in ('RGB', 'RGBA'):
        return img.convert('L')
    return img.convert('L')


def _solid_grayscale(value, size):
    return Image.new('L', size, value)


def _maybe_load_height(path, size):
    """Load an optional height map and verify size; return Image or None."""
    if not path:
        return None
    img = _ensure_grayscale(Image.open(path))
    if img.size != size:
        print(f"error: height map is {img.size}, expected {size}", file=sys.stderr)
        sys.exit(2)
    return img


def _save_orm(r, g, b, height, out_path, size, label):
    """Merge to RGB or RGBA depending on whether height is present."""
    if height is not None:
        out = Image.merge('RGBA', (r, g, b, height))
        suffix = ' + Height (A)'
        kind = 'ORMH'
    else:
        out = Image.merge('RGB', (r, g, b))
        suffix = ''
        kind = 'ORM'
    out.save(out_path)
    print(f"wrote {out_path} ({size[0]}x{size[1]}, {kind} = AO/Rough/Metal{suffix}) [{label}]")


def cmd_separate(args):
    """Mode 1: three separate maps (+optional height) into one ORM/ORMH."""
    sources = {}
    if args.ao:    sources['R'] = _ensure_grayscale(Image.open(args.ao))
    if args.rough: sources['G'] = _ensure_grayscale(Image.open(args.rough))
    if args.metal: sources['B'] = _ensure_grayscale(Image.open(args.metal))

    if not sources and not args.height:
        print("error: need at least one of --ao / --rough / --metal / --height", file=sys.stderr)
        sys.exit(2)

    # Size comes from the first provided map (RGB or height).
    size = next(iter(sources.values())).size if sources else _ensure_grayscale(Image.open(args.height)).size
    for ch, img in sources.items():
        if img.size != size:
            print(f"error: channel {ch} is {img.size}, expected {size}", file=sys.stderr)
            sys.exit(2)

    defaults = {'R': 255, 'G': 128, 'B': 0}
    r = sources.get('R') or _solid_grayscale(defaults['R'], size)
    g = sources.get('G') or _solid_grayscale(defaults['G'], size)
    b = sources.get('B') or _solid_grayscale(defaults['B'], size)
    h = _maybe_load_height(args.height, size)

    _save_orm(r, g, b, h, args.out, size, 'separate')


def cmd_swap(args):
    """Mode 2: existing packed image with a known channel layout → ORM(+H)."""
    img = Image.open(args.input).convert('RGBA')
    channels = img.split()  # (R, G, B, A)
    if len(channels) < 3:
        print(f"error: input has {len(channels)} channels, need >=3", file=sys.stderr)
        sys.exit(2)

    layout = args.layout.upper()
    if len(layout) != len(channels):
        print(f"warning: layout '{layout}' has {len(layout)} chars but image has {len(channels)} channels; "
              f"truncating to min", file=sys.stderr)

    # Find AO, Roughness, Metallic source channels.
    def find(letter):
        for i, c in enumerate(layout[:len(channels)]):
            if c == letter:
                return channels[i]
        return None

    size = img.size
    ao    = find('A') or _solid_grayscale(255, size)
    rough = find('R') or _solid_grayscale(128, size)
    metal = find('M') or _solid_grayscale(0,   size)
    height = _maybe_load_height(args.height, size)

    _save_orm(ao, rough, metal, height, args.out, size, f"swap '{layout}'")


def main():
    parser = argparse.ArgumentParser(description=__doc__,
                                     formatter_class=argparse.RawDescriptionHelpFormatter)
    sub = parser.add_subparsers(dest='mode', required=True)

    p_sep = sub.add_parser('separate', help='Pack three separate maps into ORM')
    p_sep.add_argument('--ao')
    p_sep.add_argument('--rough')
    p_sep.add_argument('--metal')
    p_sep.add_argument('--height', help='Optional; packs into alpha channel (ORMH)')
    p_sep.add_argument('--out', required=True)
    p_sep.set_defaults(func=cmd_separate)

    p_swap = sub.add_parser('swap', help='Swap channels of an existing packed image')
    p_swap.add_argument('--input', required=True)
    p_swap.add_argument('--layout', required=True,
                        help='Channel letters in input R,G,B[,A] order. '
                             'Letters: A=AO, R=Roughness, M=Metallic. Others ignored.')
    p_swap.add_argument('--height', help='Optional; packs into alpha channel (ORMH)')
    p_swap.add_argument('--out', required=True)
    p_swap.set_defaults(func=cmd_swap)

    args = parser.parse_args()
    args.func(args)


if __name__ == '__main__':
    main()
