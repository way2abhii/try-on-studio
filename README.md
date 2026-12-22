# TryOn Studio

A demo clothing shop with **AI virtual try-on**: add a photo of yourself, pick
a garment, and an AI model makes a new photo of you wearing it. It also has a
quick live camera preview (a drawing, clearly labelled as one), a size
recommender and a shopping assistant.

## Run it (Windows)
1. Install Python 3.11 or newer from python.org (tick "Add python.exe to PATH").
2. Unzip this folder and double-click `run.bat`.
3. Open http://localhost:8000 in Chrome or Edge and press **Try on with AI**.

AI try-on works with no setup: it uses the free FASHN VTON v1.5 demo on Hugging
Face, which allows only a few photos a day without an account. For more, add a
free Hugging Face token, your own GPU, or the paid FASHN API: see
**[docs/AI_TRYON.md](docs/AI_TRYON.md)** for setup, costs, licences, hardware
and privacy.

Internet is needed for the AI models and for the body tracking library used by
the live preview (about 20 MB the first time; the browser keeps it).
After you change the code, press Ctrl+F5 once if the page still looks old.

## What works
- **AI try-on studio:** your photo from the camera (with a check that your
  shoulders and hips are in view) or an upload; a garment from the shop or
  an upload; a consent box naming where the photos go; Generate; real status
  and elapsed time; cancel; before/after slider or side by side; download;
  generate again; try another garment; recent results.
- AI models: FASHN VTON v1.5 and Leffa through their free Hugging Face demos
  or your own copy on a GPU, and the paid FASHN API. If a model is not
  available, the studio says why. It never shows a fake result.
- Live preview: a drawn shirt or tee on your camera picture, with size
  switching. "Make an AI photo" takes one still photo and opens the studio.
- Dresses can be tried on with AI (the live preview only draws tops).
- Size recommendation from chest and shoulder measurements.
- A tool-calling shopping assistant (offline rules, or a real model via `.env`).

## Licences, in short
The free AI routes are for learning and evaluation only: the models, or parts
they depend on, have non-commercial licences. A real shop needs the paid API
(about US$0.075 per photo) or legal advice. Details in docs/AI_TRYON.md.

## Sample photos
Some items load photos from DummyJSON (cdn.dummyjson.com), so they need internet.
No image licence is stated there: use them for practice only, never in a real shop.
Their prices, sizes and size charts here are made up.

## Limits
- AI pictures can get details wrong (colour, small patterns) and do not prove fit.
- Free demos can be down, busy or out of daily GPU time. One photo took about
  1½ minutes in our test.
- The live preview is a drawing: printed designs show as a plain colour, and
  folds are partly invented.
- Not ready for real shoppers: no HTTPS, login, rate limiting or privacy policy.

## Turn on the assistant's language model
Copy `.env.example` to `.env`, uncomment one option, restart.
With a hosted service, chat text and measurements are sent to that provider.
Camera video is never sent anywhere by this app.

## Tests
- `.venv\Scripts\python -m pytest`: fast tests with stand-in models. They check
  our code, not image quality.
- `.venv\Scripts\python -m tests.smoke_real_tryon`: one real AI run (uses GPU time).
- `tests/ui/`: optional browser test of the studio (needs Node and Chrome).

## Layout
| Path | Job |
|---|---|
| backend/tryon/ | AI try-on: photo checks, models ("providers"), jobs, settings |
| backend/agent.py | The assistant and its tools |
| backend/sizing.py | Size maths |
| backend/data/products.json | Products and size charts |
| frontend/js/studio.js | The AI try-on studio |
| frontend/js/tryon.js | Camera, body tracking, smoothing, person mask, photo capture |
| frontend/js/garment.js | The drawn live preview and shop pictures |
| frontend/js/app.js | Shop pages, bag, live preview controls, assistant |
| docs/AI_TRYON.md | How AI try-on works, setup, costs, licences, privacy |
| docs/evaluation/ | Real results with measured times |
