# One 4RROW, Every Target: Unified 4D Reconstruction and Recognition

Project website for **One 4RROW, Every Target: Unified 4D Reconstruction and
Recognition** (**4**D **R**econstruction and **R**ecognition of **O**bjects in
**V**ariable-length **V**ideos).

4RROW is a single feedforward model that jointly performs 4D reconstruction,
point tracking, and recognition from a single input video of arbitrary length.

## Local preview

Serve the repository root with any static HTTP server:

```bash
python3 -m http.server 8000
```

Then open `http://localhost:8000/` in a browser. By default, scene media and 3D
containers are loaded from `https://storage.googleapis.com/arrow-dart-assets/`. To
override the media asset base URL (for example, when testing against a local
`media/` directory), pass `?assets=<base_url>` in the query string (e.g.,
`http://localhost:8000/?assets=.`).

## Citing this work

```
@article{uijlings20264rrow,
  title   = {One 4RROW, Every Target: Unified 4D Reconstruction and Recognition},
  author  = {Uijlings, Jasper R. R. and Pellegrini, Stefano and
             Sherbondy, Anthony and Barberteguy, Victor and
             Le Moing, Guillaume and Koch, Sebastian and
             Schmid, Cordelia and Sajjadi, Mehdi S. M.},
  journal = {arXiv},
  year    = {2026}
}
```

## License and disclaimer

Copyright 2026 Google LLC

All software is licensed under the Apache License, Version 2.0 (Apache 2.0);
you may not use this file except in compliance with the Apache 2.0 license.
You may obtain a copy of the Apache 2.0 license at:
https://www.apache.org/licenses/LICENSE-2.0

All other original materials created by Google in this repository (such as text
and diagrams) are licensed under the Creative Commons Attribution 4.0
International License (CC-BY), **excluding** third-party source videos and
visualizations derived from them (such as licensed stock footage and benchmark
dataset clips), which remain subject to their respective rights holders' terms,
are not licensed under CC-BY, and may not be downloaded or reused independently.
You may obtain a copy of the CC-BY license at:
https://creativecommons.org/licenses/by/4.0/legalcode

Unless required by applicable law or agreed to in writing, all software and
materials distributed here under the Apache 2.0 or CC-BY licenses are
distributed on an "AS IS" BASIS, WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND,
either express or implied. See the licenses for the specific language governing
permissions and limitations under those licenses.

This is not an official Google product.
