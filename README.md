[![make.fun · png-squeeze-01-run-20261127](https://make.fun/badge/png-squeeze-01-run-20261127.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)

# png-squeeze-720p

A small, dependency-free Node program that re-encodes 1280×720 RGBA screenshots as the smallest possible lossless PNG. For each image it inspects the pixels and picks the cheapest faithful layout — greyscale, palette, grey-plus-alpha, RGB, or full RGBA — then tries three row-filter strategies (none, up, and per-row entropy-best) and keeps whichever zlib level-9 compression comes out smallest. The output is pixel-identical to the input, fully deterministic (same input bytes always produce the same output bytes), and runs in a few seconds with nothing but the Node standard library.

## Run it locally

Requires Node 22 or newer (the program is TypeScript run directly via Node's type stripping — no build step, no packages to install).

```sh
MAKEFUN_INPUT_DIR=path/to/input MAKEFUN_OUTPUT_DIR=path/to/output node main.ts
```

`MAKEFUN_INPUT_DIR` should contain one subdirectory per instance (for example `i001`, `i002`, …), each holding an `image.png`. The squeezed files are written to the matching subdirectories under `MAKEFUN_OUTPUT_DIR`. If the variables are unset, the program defaults to `/input` and `/output`.
