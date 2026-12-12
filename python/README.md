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

rows = stover.cover("my_photos")
```

## Photos

Take photos straight down from about 1 m above the ground. Stover uses the center square of each photo.
JPEG, PNG, TIFF, BMP and WebP files work. For iPhone HEIC files, also run `pip install pillow-heif`.

## Models

Two models come with the package:

- **v2.0** is the full model and the default.
- **v3.0** is a smaller model that runs about three times faster and is nearly as accurate. Use it on older or
  slower computers, or for large sets of photos: `stover my_photos --model v3.0`

## Cite

Please cite the paper when you report results from Stover:

> Patrignani, A., Bisheh, M., & Nahitiya, D. (in press). Segmenting crop residue, canopy, and soil in field images:
> An open dataset and the Stover tool. *Agronomy Journal*. https://doi.org/10.1002/agj2.70657

## License

The code is licensed under the MIT License. The models are licensed under
[CC BY 4.0](https://creativecommons.org/licenses/by/4.0/).

Website: [stoverapp.com](https://stoverapp.com)
