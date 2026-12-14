"""Stover: residue, canopy and soil cover from downward-facing field photos."""

import argparse
import csv
import sys
from pathlib import Path

import numpy as np
import onnxruntime as ort
from PIL import Image

try:                                    # iPhone photos (.heic), only if pillow-heif is installed
    import pillow_heif
    pillow_heif.register_heif_opener()
except ImportError:
    pass

__version__ = "0.2.0"

CITATION = ("Patrignani, A., Bisheh, M., & Nahitiya, D. (2026). Segmenting crop residue, canopy, and soil "
            "in field images: An open dataset and the Stover tool. Agronomy Journal, e70657. "
            "https://doi.org/10.1002/agj2.70657")

MODELS = ("v2.0", "v3.0")              # v2.0 is the full model, v3.0 is smaller and about three times faster
IMAGE_TYPES = (".jpg", ".jpeg", ".png", ".heic", ".heif", ".tif", ".tiff", ".bmp", ".webp")
SIDE = 1024                             # the models classify 1024 x 1024 pixel images
MASK_COLORS = [165, 42, 42,  0, 200, 0,  255, 212, 0]   # soil maroon, canopy green, residue yellow
COLUMNS = ["file", "residue", "canopy", "soil", "total_cover", "model"]


def load_model(version="v2.0"):
    """Open one of the models that come with the package."""
    path = Path(__file__).with_name(f"model_{version}.onnx")
    return ort.InferenceSession(str(path), providers=["CPUExecutionProvider"])


def classify(session, photo):
    """Class of every pixel (0 soil, 1 canopy, 2 residue) of the center square of a photo, as a 1024 x 1024 array."""
    image = Image.open(photo).convert("RGB")
    width, height = image.size
    side = min(width, height)
    left, top = (width - side) // 2, (height - side) // 2
    image = image.crop((left, top, left + side, top + side)).resize((SIDE, SIDE), Image.LANCZOS)
    pixels = np.asarray(image, np.float32).transpose(2, 0, 1)[None] / 255
    scores = session.run(None, {session.get_inputs()[0].name: pixels})[0]
    return scores[0].argmax(axis=0).astype(np.uint8)


def mask(photo, model="v2.0"):
    """Class of every pixel of one photo: a 1024 x 1024 array with 0 for soil, 1 for canopy and 2 for residue."""
    return classify(load_model(model), photo)


def cover(photos, model="v2.0", masks=None):
    """Cover (%) of each photo. `photos` is a photo or a folder of photos. Returns one dictionary per photo.
    With `masks`, the mask of each photo is also saved in that folder as a PNG file."""
    photos = Path(photos)
    if photos.is_dir():
        files = sorted(p for p in photos.iterdir() if p.suffix.lower() in IMAGE_TYPES)
    else:
        files = [photos]
    session = load_model(model)
    rows = []
    for file in files:
        labels = classify(session, file)
        if masks:
            Path(masks).mkdir(parents=True, exist_ok=True)
            image = Image.fromarray(labels)
            image.putpalette(MASK_COLORS)
            image.save(Path(masks) / f"{file.stem}_mask.png")
        share = np.bincount(labels.ravel(), minlength=3) / SIDE ** 2 * 100
        rows.append({"file": file.name, "residue": round(share[2], 1), "canopy": round(share[1], 1),
                     "soil": round(share[0], 1), "total_cover": round(share[2] + share[1], 1),
                     "model": f"Stover {model}"})
    return rows


def main():
    parser = argparse.ArgumentParser(
        prog="stover",
        description="Residue, canopy and soil cover (%) of downward-facing field photos.",
        epilog="Please cite: " + CITATION)
    parser.add_argument("photos", help="a photo or a folder of photos")
    parser.add_argument("--csv", help="also save the table to this CSV file")
    parser.add_argument("--masks", help="also save the mask of each photo as a PNG file in this folder")
    parser.add_argument("--model", choices=MODELS, default="v2.0",
                        help="v2.0 is the full model (default), v3.0 is smaller and faster")
    args = parser.parse_args()

    rows = cover(args.photos, args.model, args.masks)
    if not rows:
        sys.exit(f"No photos found in {args.photos}")

    width = max(len(r["file"]) for r in rows)
    print(f"{'file':<{width}}  residue  canopy    soil  total_cover")
    for r in rows:
        print(f"{r['file']:<{width}}  {r['residue']:7.1f}  {r['canopy']:6.1f}  {r['soil']:6.1f}  {r['total_cover']:11.1f}")
    print(f"\n{len(rows)} photos, Stover model {args.model}. Cover is in percent of the center square of each photo. "
          "Total cover is residue plus canopy.")
    if args.csv:
        with open(args.csv, "w", newline="", encoding="utf-8") as f:
            writer = csv.DictWriter(f, COLUMNS)
            writer.writeheader()
            writer.writerows(rows)
        print(f"Saved {args.csv}")
    if args.masks:
        print(f"Saved masks in {args.masks} (pixel values: 0 soil, 1 canopy, 2 residue)")
    print("\nPlease cite Stover when you report these results:\n" + CITATION)
