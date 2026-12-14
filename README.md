# Stover

Stover classifies every pixel of a downward-facing field photo as crop residue, green canopy, or bare soil, and
reports residue cover, canopy cover, and total ground cover.

- **Website:** [stoverapp.com](https://stoverapp.com)
- **Web app:** [stoverapp.com/app](https://stoverapp.com/app/) (runs in the browser, and images are not uploaded)
- **Phone app:** [stoverapp.com/mobile](https://stoverapp.com/mobile/) (takes photos in the field and measures cover on
  the phone, also with no connection)
- **Windows app:** `Stover-<version>-setup.exe` on the [Releases](https://github.com/soilwater/stover/releases) page.
  It classifies photos and videos and uses the computer's graphics card when there is one.
- **Python package:** `pip install stover`, then `stover my_photos --csv cover.csv` measures a folder of photos from
  the command line. See [PyPI](https://pypi.org/project/stover/) and the `python/` folder.
- **Dataset v1:** 5,000 images at 1024 x 1024 with pixel labels, as five zip files:
  [dataset-v1](https://github.com/soilwater/stover/releases/tag/dataset-v1), also on
  [Hugging Face](https://huggingface.co/datasets/apatrig/stover)
- **Model:** the trained U-Net (ONNX) on [Hugging Face](https://huggingface.co/apatrig/stover-unet)
- **Pilot dataset:** 3,510 images at 512 x 512 with labels, an earlier and lighter version:
  [dataset-pilot](https://github.com/soilwater/stover/releases/tag/dataset-pilot)
- **Sample:** 100 images from dataset v1 in `dataset_sample/`, also in the online
  [Dataset Explorer](https://stoverapp.com/app/dataset.html)

Labels are PNG files with one value per pixel: 0 soil, 1 plant (green canopy), 2 residue.

## Cite

Please cite the paper when you use the apps, the model, or the dataset:

> Patrignani, A., Bisheh, M., & Nahitiya, D. (2026). Segmenting crop residue, canopy, and soil in field images:
> An open dataset and the Stover tool. *Agronomy Journal*, e70657. https://doi.org/10.1002/agj2.70657

## License

The apps are licensed under the MIT License (see `LICENSE`). The models and dataset v1, including the sample in
`dataset_sample/`, are licensed under [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/).
Please cite the paper when you use them.
For questions or collaborations, write to andrespatrignani@ksu.edu.
