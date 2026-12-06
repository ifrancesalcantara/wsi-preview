"""Builds small test fixtures with independent writers (tifffile, Pillow).

Run: python scripts/make-fixtures.py   (needs tifffile, imagecodecs, pillow, numpy)
"""
import pathlib

import numpy as np
import tifffile
from PIL import Image

out = pathlib.Path(__file__).resolve().parent.parent / "test" / "fixtures"
out.mkdir(parents=True, exist_ok=True)


def pattern(w, h):
    x = np.arange(w)[None, :].repeat(h, 0)
    y = np.arange(h)[:, None].repeat(w, 1)
    return np.stack([(x * 255) // max(w - 1, 1), (y * 255) // max(h - 1, 1), (x + y) % 256], -1).astype(np.uint8)


# OME-TIFF pyramid in SubIFDs, tiled, deflate + horizontal predictor.
base = pattern(640, 480)
with tifffile.TiffWriter(out / "pyramid-deflate.ome.tif") as tif:
    opts = dict(tile=(128, 128), compression="zlib", predictor=True, photometric="rgb")
    tif.write(base, subifds=2, metadata={"axes": "YXS"}, **opts)
    tif.write(base[::2, ::2], subfiletype=1, **opts)
    tif.write(base[::4, ::4], subfiletype=1, **opts)

# Classic single-image TIFFs written by Pillow (striped).
Image.fromarray(pattern(97, 61)).save(out / "stripped-lzw.tif", compression="tiff_lzw")
Image.fromarray(pattern(50, 40)[:, :, 0]).save(out / "gray-deflate.tif", compression="tiff_adobe_deflate")

# A real JPEG tile for writer round-trips.
Image.fromarray(pattern(64, 64)).save(out / "tile.jpg", quality=90)
print("fixtures written to", out)

# JPEG tiles stored as RGB (no YCbCr transform), like many Aperio SVS files.
blocks = np.zeros((256, 256, 3), np.uint8)
blocks[:128, :128] = (220, 40, 40)
blocks[:128, 128:] = (40, 200, 60)
blocks[128:, :128] = (50, 60, 210)
blocks[128:, 128:] = (240, 200, 30)
tifffile.imwrite(out / "rgb-jpeg.tif", blocks, tile=(128, 128), compression="jpeg", photometric="rgb",
                 compressionargs={"outcolorspace": "RGB"})
