# Evaluation gallery

Real runs of real models through this app's own API, made with
`python -m tests.smoke_real_tryon`. Each run is recorded in `results/runs.jsonl`
with its measured time. Nothing here is invented: if it is not in that file,
it was not measured.

Only photos we may use appear here. The inputs are FASHN's own example photos
from its public demo (https://huggingface.co/spaces/fashn-ai/fashn-vton-1.5,
licensed Apache-2.0). They are downloaded into `inputs/` when the smoke test
runs and are not stored in this project. Never add a photo of a person without
their consent.

## Run 1: 22 December 2026

| | |
|---|---|
| Model | FASHN VTON v1.5, free Hugging Face demo (shared "zero-a10g" GPU) |
| Person | [person3.png](https://huggingface.co/spaces/fashn-ai/fashn-vton-1.5/resolve/main/assets/examples/person3.png) (896 × 1280) |
| Garment | [garment3.jpeg](https://huggingface.co/spaces/fashn-ai/fashn-vton-1.5/resolve/main/assets/examples/garment3.jpeg), a navy top with eyelet cap sleeves, photographed on its own ("flat-lay") |
| Settings | category `tops`, 50 steps, guidance 1.5, seed 42 |
| Measured time | **91.1 s** from upload to finished photo, about 8 s of it connecting and waiting for a GPU |
| Result | [results/pair3-fashn-vton.png](results/pair3-fashn-vton.png) (576 × 823) |

What a person sees when comparing the photos:
- The white t-shirt is replaced by the navy top with frilled cap sleeves. The
  face, phone, shorts, room and mirror are kept.
- The top is a little lighter and bluer than the product photo.
- The small eyelet holes on the sleeves are simplified.
- The result is smaller than the photo that was sent.

This is one run of one example. It is not a benchmark and says nothing about
other people, poses or garments. To add a run, use another example pair
(`--pair 4`, `5` or `6`), another model (`--provider leffa`), or a catalog item
(`--product check-blue`). Each run uses real GPU time.
