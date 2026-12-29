# Stover

Stover measures crop residue cover, green canopy cover, and bare soil in downward-facing field photos.
It classifies every pixel of a photo and reports the cover of each class in percent.

## Install

```
pip install stover
```

## Use

Give it a photo or a folder of photos:

```
stover my_photos
stover my_photos --csv cover.csv
```

It prints one line per photo and, with `--csv`, saves the same table to a file:

```
file        residue  canopy    soil  total_cover
plot_1.jpg     39.2     2.9    58.0         42.1
plot_2.jpg     61.5     0.4    38.1         61.9
```

Total cover is residue plus canopy. Stover works with no connection, and photos never leave your computer.

In Python:

```python
import stover

rows = stover.cover("my_photos")        # one dictionary per photo
mask = stover.mask("my_photos/plot_1.jpg")   # 1024 x 1024 array: 0 soil, 1 canopy, 2 residue
```

## Masks

Add `--masks` and a folder name to also save the mask of each photo:

```
stover my_photos --masks my_masks
```

Each mask is a 1024 x 1024 PNG file named after its photo, such as `plot_1_mask.png`. Pixel values are 0 for soil,
1 for canopy and 2 for residue. The file opens in any image viewer with soil in maroon, canopy in green and residue
in yellow.

## Photos

Take photos straight down from about 1 m above the ground. Stover uses the center square of each photo.
JPEG, PNG, TIFF, BMP and WebP files work. For iPhone HEIC files, also run `pip install pillow-heif`.

## Models

Three models come with the package:

- **v4.0** is the default. It has accuracy similar to v3.0 and handles stones better.
- **v3.0** is a smaller and faster network with accuracy similar to v2.0.
- **v2.0** is the larger model. If v4.0 does not give good results for your photos, try v2.0:
  `stover my_photos --model v2.0`

## Cite

Please cite the paper when you report results from Stover:

> Patrignani, A., Bisheh, M., & Nahitiya, D. (2026). Segmenting crop residue, canopy, and soil in field images:
> An open dataset and the Stover tool. *Agronomy Journal*, e70657. https://doi.org/10.1002/agj2.70657

## License

The code is licensed under the MIT License. The models are licensed under
[CC BY 4.0](https://creativecommons.org/licenses/by/4.0/).

Website: [stoverapp.com](https://stoverapp.com)
