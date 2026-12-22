# Learning path
Read one file per lesson, then do the exercise.

1. **The server** (`backend/main.py`). An API is a URL that takes and returns data.
   Exercise: open http://localhost:8000/docs and call `recommend-size`.
2. **Size maths** (`backend/sizing.py`). Ease means spare room in the garment.
   Exercise: add a third product to `products.json`.
3. **Tools** (`TOOLS` and `run_tool` in `agent.py`). The model only sees names,
   descriptions and arguments. Your code does the work.
   Exercise: add a `compare_products` tool and a test for it.
4. **The agent loop** (`chat` in `agent.py`). Model asks, code runs, result goes
   back, repeat until it answers. `MAX_STEPS` stops endless loops.
   Exercise: print `messages` each step and read them.
5. **Body tracking** (`tryon.js`). Each joint has a number, x, y, depth and
   visibility. The One Euro filter smooths the wobble without adding lag.
   Exercise: draw a dot on each joint.
6. **Drawing** (`garment.js`). `torsoFrame` lays a grid over your torso, and
   `at(x, s)` turns garment measurements (`CUTS`) into screen points. Light and
   folds come from the camera (`cameraLight`). Exercise: add a second chest
   pocket, or change `CUTS` to make a cropped tee.
7. **AI try-on** (`backend/tryon/`, `frontend/js/studio.js`). Slow work runs
   as a *job*: the server answers at once with an id, and the page asks how it
   is going (`jobs.py`). Each AI model is a *provider* with the same shape:
   two photos in, one photo out, plus honest answers to "where do photos go?"
   and "are you ready?" (`providers.py`). Tests swap in a stand-in model, so
   they check our code without using GPU time. Read `docs/AI_TRYON.md` first.
   Exercise: run `python -m tests.smoke_real_tryon --pair 5` (bottoms), open
   the picture it saves, and write down what looks right and what does not.

## Working with an AI coding assistant
Open this folder in your assistant and ask, for example:
"Read AGENTS.md, then help me do the exercise for lesson 3. Don't write it for me first."
