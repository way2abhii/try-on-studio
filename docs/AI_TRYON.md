# AI virtual try-on

The shop has two different try-on features. They are kept apart on purpose.

| | Live preview | AI try-on |
|---|---|---|
| What you see | Your camera with a **drawn** garment on top | A **new photo** of you wearing the garment, made by an AI model |
| Where it runs | In the browser | On a GPU elsewhere (see "Providers") |
| Speed | About 20 to 25 frames a second | About 1½ minutes per photo in our one measured run |
| Labelled as | "Live preview · drawing, not AI" | "AI generated" |
| Code | `frontend/js/tryon.js`, `garment.js` | `backend/tryon/`, `frontend/js/studio.js` |

If no AI model is available, the studio says so and shows the reason. It never
falls back to the drawing and never shows a made-up result.

## How a photo is made

```
browser                         this shop's server                    AI provider (GPU)
-------                         ------------------                    -----------------
your photo + garment  --POST--> check type, size, pixels
(only after you tick            remove hidden data (GPS etc.)
 the consent box)               start a job, answer with its id
                                prepare photos (turn, shrink,  --->  generate the new photo
poll every 1.5 s  <--status--   garment on white background)   <---  (about 1½ min, measured)
                                delete the uploaded photos at once
fetch the result  <--result---  keep result.png (temporary folder)
DELETE the job    ------------> delete result.png
result now lives only in this tab
```

Code map:

| File | Job |
|---|---|
| `backend/tryon/images.py` | Checks uploads (JPEG, PNG or WebP; at most 10 MB; at least 256 px; no "decompression bombs"), turns phone photos upright, drops hidden data, puts see-through garments on white |
| `backend/tryon/providers.py` | The AI models. Each says where photos go, its licence, its cost and whether it is ready |
| `backend/tryon/jobs.py` | Background jobs: waiting line, time limit, cancel, delete, automatic clean-up |
| `backend/tryon/garments.py` | Which catalog items the AI can wear, and their product photos |
| `backend/tryon/service.py` | Reads the settings below and puts the parts together |
| `backend/main.py` | The web addresses (see "API") |
| `frontend/js/studio.js` | The AI studio: photo, garment, consent, progress, before/after, download |

Masks and body pose: both chosen models find the body and the clothing area
themselves, inside the model's own app. This app does not add its own
segmentation or pose step, because the models do not need one.

## Choosing a model (checked 22 December 2026)

Licences and status come from the Hugging Face API (`/api/models/...`,
`/api/spaces/...`), the GitHub API and each project's own files, not from memory.

| Model | Free online demo | Weights licence | Commercial use | Notes |
|---|---|---|---|---|
| **FASHN VTON v1.5** (Jan 2026) | Running | Apache-2.0 | **No, as shipped**: its human parser follows NVIDIA's SegFormer licence, "research or evaluation purposes only" | Needs no mask; accepts product photos ("flat-lay"); tops, bottoms, one-pieces. **Default here.** |
| **Leffa** (CVPR 2025) | Running | MIT | **No, as shipped**: its demo finds the body with OpenPose (CMU, "non-commercial research use only") and a parser shipped by OOTDiffusion (CC BY-NC-SA 4.0) | Second choice here |
| IDM-VTON | Running | CC BY-NC-SA 4.0 | No | |
| OOTDiffusion | Running | CC BY-NC-SA 4.0 | No | |
| FitDiT | Running | CC BY-NC-SA 4.0 | No | |
| CatVTON | **Broken** (Hugging Face said RUNTIME_ERROR) | CC BY-NC-SA 4.0 | No | |
| Kolors Virtual Try-On | Running, on a CPU, so the model itself is a private service | Weights not public | Unclear | Not used |
| **FASHN API** (paid) | n/a | n/a | **Yes**, under FASHN's terms | About US$0.075 per photo. Built in, off until you add a key |

Why FASHN VTON v1.5 by default: it is recent, it accepts plain product photos
like the ones in this shop, it needs no hand-made mask, and its free demo was
running. Leffa is built in too, so you can switch when one demo is down.

**For a real shop**, the free routes are not enough: their own licences, or the
licences of parts they depend on, limit them to research or evaluation, and
their public demos have small daily quotas. Use the paid FASHN API, or get
legal advice and replace the non-commercial parts before self-hosting.

Sources: [FASHN VTON repo](https://github.com/fashn-AI/fashn-vton-1.5) ·
[its weights](https://huggingface.co/fashn-ai/fashn-vton-1.5) ·
[its human parser licence](https://github.com/fashn-AI/fashn-human-parser) ·
[SegFormer licence](https://github.com/NVlabs/SegFormer/blob/master/LICENSE) ·
[Leffa](https://huggingface.co/franciszzj/Leffa) ·
[OpenPose licence](https://github.com/CMU-Perceptual-Computing-Lab/openpose/blob/master/LICENSE) ·
[FASHN API docs](https://docs.fashn.ai/) ·
[FASHN pricing](https://fashn.ai/pricing) ·
[Hugging Face ZeroGPU](https://huggingface.co/docs/hub/spaces-zerogpu)

## Hardware

### Measured
- This laptop: NVIDIA GeForce GTX 1650 with **4 GB** of video memory, 15.6 GB RAM,
  Intel i5-11400H. The model is not run here; this laptop only sends and receives photos.
- One real run on 22 Dec 2026 (`tests/smoke_real_tryon.py`, FASHN VTON v1.5 on
  its free Hugging Face demo, which runs on a shared "zero-a10g" GPU):
  **91.1 seconds** from upload to finished photo, including about 8 s
  connecting and waiting for a GPU. The result was 576 × 823 pixels, from an
  896 × 1280 photo. See `docs/evaluation/`.

### Estimates (not tested)
- **Running FASHN VTON on this laptop: not practical.** The weights file is
  1.94 GB in bf16. FASHN's README says GPUs older than the RTX 30 series
  convert it to float32, which doubles it to about 3.9 GB before any working
  memory. That does not fit in 4 GB.
- **Your own GPU:** the demo's own code needs an NVIDIA GPU with CUDA, Python
  3.10 and PyTorch 2.9.1 (its `requirements.txt`). An RTX 30-series or newer
  card with plenty of video memory is the likely minimum. We have not tested
  any local GPU, so measure before you buy anything.
- **Downloads:** FASHN VTON about 2 GB of weights plus a 244 MB human parser
  (its README). The Leffa demo downloads its whole model repository, which
  includes two 7.2 GB try-on models and a 20.9 GB pose model it does not need
  for try-on.
- **Speed elsewhere:** the Leffa authors say about 6 seconds per photo on an
  A100. That is their claim; we have not measured it.

## Providers

Choose the default with `TRYON_PROVIDER` in `.env`. Shoppers can also switch in the studio.

### 1. Free Hugging Face demo (default, for learning and evaluation)
Nothing to install. The free GPU time ("ZeroGPU") per day, from Hugging Face's
page: **2 minutes** without an account, **5 minutes** with a free account,
**40 minutes** with PRO (US$9 a month). It resets 24 hours after your first use.
In our run, one photo took about 1½ minutes in all, so expect only a few photos
a day without PRO.

To use your free account's time: create a token at
https://huggingface.co/settings/tokens (the "Read" type is enough) and put it
in `.env` as `HF_TOKEN=...`. Hugging Face's page lists quotas per account type
but does not spell out how API calls are counted, so treat these numbers as a guide.

When the time is used up, the studio shows Hugging Face's own message and the
reason code `quota_exceeded`.

### 2. Your own GPU (remote or local)
The same code can talk to your own copy of the demo: give a web address instead
of a Space name. Two ways:

- **Duplicate the Space on Hugging Face** ("Duplicate this Space" on
  https://huggingface.co/spaces/fashn-ai/fashn-vton-1.5), pick paid GPU
  hardware, and set `FASHN_VTON_APP=your-name/your-copy`. Hugging Face bills
  that hardware; see its pricing page.
- **A rented cloud GPU or your own PC with a big NVIDIA card:**
  ```
  git clone https://huggingface.co/spaces/fashn-ai/fashn-vton-1.5
  cd fashn-vton-1.5
  python -m venv .venv && .venv/bin/pip install -r requirements.txt   # Python 3.10
  .venv/bin/python app.py          # serves on port 7860
  ```
  The first run downloads the weights (about 2 GB). Gradio apps have no login,
  so do not open port 7860 to the internet. Connect through an SSH tunnel:
  `ssh -L 7860:localhost:7860 you@gpu-server`, then set
  `FASHN_VTON_APP=http://localhost:7860`.

The studio's consent text then names your own server instead of Hugging Face.
Leffa works the same way with `LEFFA_APP`.

### 3. FASHN API (paid; allows commercial use)
Create a key at https://app.fashn.ai/api and set `FASHN_API_KEY=...`.
- Cost (FASHN's pricing page): US$0.075 per credit, bought in packs from US$7.50
  (100 credits). Model `tryon-v1.6` uses 1 credit per photo. FASHN says failed
  photos are not charged. Its pages disagree about free trial credits, so check
  your dashboard.
- This app sends photos as data (not links) and asks for the result as data,
  so the result is not left on FASHN's image server. FASHN says it deletes such
  uploads when the job finishes and does not train on them unless you agree
  separately.
- FASHN has no cancel endpoint. Cancelling only stops this app waiting, and the
  credit may still be used.
- Limits from FASHN's docs: 6 jobs at a time per organisation.

## Settings (`.env`)

| Setting | Default | Meaning |
|---|---|---|
| `TRYON_PROVIDER` | `fashn-vton` | Default model: `fashn-vton`, `leffa` or `fashn-api` |
| `HF_TOKEN` | (none) | Your Hugging Face token, for your account's free GPU time |
| `FASHN_VTON_APP` | `fashn-ai/fashn-vton-1.5` | Space name, or the address of your own copy |
| `LEFFA_APP` | `franciszzj/Leffa` | The same, for Leffa |
| `FASHN_API_KEY` | (none) | Key for the paid FASHN API |
| `TRYON_TIMEOUT_SECONDS` | `240` | Stop waiting for one photo after this long |
| `TRYON_MAX_CONCURRENT` | `1` | Photos made at the same time |
| `TRYON_MAX_WAITING` | `4` | Further photos allowed to wait; more get "busy, try again" |
| `TRYON_RETENTION_MINUTES` | `30` | Results not collected by the page are deleted after this |
| `TRYON_STORAGE_DIR` | system temp folder + `tryon-studio` | Where photos wait while a job runs. Never inside `frontend/` |

Keys belong in `.env` only. `.env` is listed in `.gitignore`: never commit it.

## API

| Method and address | What it does |
|---|---|
| `POST /api/tryon/generate` | Form fields: `person` (file), `garment` (file) or `product_id`, `category` (`tops`, `bottoms`, `one-pieces`), `photo_type` (`flat-lay`, `model`), `provider`, `consent` (`true`), optional `seed`. Answers 202 with the job |
| `GET /api/tryon/jobs/{id}` | `status` (`queued`, `preparing`, `processing`, `completed`, `failed`, `cancelled`), `stage`, `progress` (a number only if the model reports real progress; none of today's models do), the model's own queue place and time estimate if it gives them, `result_url`, `error` |
| `POST /api/tryon/jobs/{id}/cancel` | Cancel |
| `DELETE /api/tryon/jobs/{id}` | Delete the job and its photos now |
| `GET /api/tryon/jobs/{id}/result` | The finished PNG (`?download=true` to save it) |
| `GET /api/tryon/capabilities` | Models with readiness, where photos go, licence and cost; modes; limits; privacy |
| `GET /api/health` | Server status and whether the default model is ready |

Answers you may see: 400 no consent, 404 unknown or deleted job, 409 not finished
yet, 413 file too big, 422 bad photo or setting, 429 busy, 502 product photo
could not be downloaded, 503 model not available (for example, no API key).
Open http://localhost:8000/docs to try them.

## Privacy

Done in this app:
- Photos are sent only when the shopper presses Generate, only after ticking a
  box that names where they go. Choosing another model clears the tick.
- The live camera never uploads video. "Make an AI photo" takes one still photo,
  which stays in the tab until Generate.
- Photos are re-saved in the browser and again on the server, which drops
  hidden data such as GPS location.
- The server deletes the uploaded photos as soon as the model answers. The page
  fetches the result and then deletes the server's copy at once. Anything not
  collected is deleted after `TRYON_RETENTION_MINUTES`, and everything is
  deleted when the server stops or restarts.
- Photos live only in a temporary folder that the website does not serve, under
  random 128-bit job ids. Results are sent with "Cache-Control: no-store".
- Photos and their contents are never written to logs. This shop never trains on them.
- Results stay only in the browser tab; "Clear my photos now" removes them.

Not done (needed before real shoppers):
- No login: anyone holding a job id can fetch that result until it is deleted.
- No HTTPS, rate limiting or written privacy policy.
- Public demos are run by their owners. How long they keep uploads is up to
  them, which is why the consent text says so.
- The web server's access log records job ids (not photos).

## Live AI video (mode A): investigated, not offered

Live video needs about 25 pictures a second. Our measured run took about 90
seconds for one picture on the free GPU. Even the authors' own claim for Leffa
(6 s on an A100) is more than 100 times too slow. Live generative try-on would
need a model built for real time and a dedicated high-end GPU per shopper,
which none of the open models here offer. So:
- the live camera keeps the drawn preview, clearly labelled as a drawing;
- **capture and generate** (mode C) is the practical mix: line up in the live
  camera, which checks that your shoulders and hips are in view, take one
  photo, then generate.

## Tests

- `python -m pytest`: uses stand-ins instead of real models. They prove the
  checks, job rules, API and error handling. **They do not prove that any model
  makes realistic clothing.**
- `python -m tests.smoke_real_tryon`: one real run with FASHN's own example
  photos. It uses real GPU time. Look at the saved picture yourself.
- `tests/ui/`: a browser click-through of the studio with a stand-in model that
  stamps "UI TEST STAND-IN - NOT AI" on its pictures (needs Node and Chrome).

## Known limits
- AI pictures can get details wrong. In our test the top came out a little
  lighter than the product and its small eyelet holes were simplified. The
  result was smaller than the photo sent.
- Free demos can be down (CatVTON's was, on 22 Dec 2026), slow, or out of quota.
- Items without a photo send their drawn picture; the AI makes it look like
  fabric, but the details come from the drawing. DummyJSON photos are 3D renders.
- Only tops, bottoms and one-pieces. Not shoes or accessories.
- Best with one person facing the camera, arms a little away from the body, in good light.
- The result does not prove fit. Only the size calculation uses measurements.
