# Browser test of the AI studio

Clicks through the studio like a shopper: upload, consent, generate, compare,
another garment, a model with no key, a failing model, cancel, the camera
(with a pretend camera), "Make an AI photo" from the live preview, a blocked
camera, and the phone layout.

The AI model is a **stand-in** that stamps "UI TEST STAND-IN - NOT AI" on the
picture, so this test checks the page, not image quality. It is optional: it
needs Node.js and Google Chrome. puppeteer-core is Apache-2.0.

```
cd tests\ui
npm install
start ..\..\.venv\Scripts\python.exe standin_server.py 8781
node studio_flow.js
```

Run `python -m tests.smoke_real_tryon` once first, so that the test photo
`docs/evaluation/inputs/person3.png` exists, or pass your own photo path:
`node studio_flow.js http://127.0.0.1:8781 C:\path\to\photo.png`.
Set `CHROME` if Chrome is installed somewhere else. Screenshots go to `out\`.
Stop the server with Ctrl+C in its window when you are done.
