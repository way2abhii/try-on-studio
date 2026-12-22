"""Real-model smoke test. NOT run by `python -m pytest`, because it uses real GPU
time (Hugging Face's free daily quota, or paid credits for fashn-api).

It sends FASHN's own public example photos (from the Apache-2.0 demo at
huggingface.co/spaces/fashn-ai/fashn-vton-1.5) through this app's real API,
waits for the real model, and saves the result and the measured time. Never
use a private photo here without that person's consent.

    .venv\\Scripts\\python.exe -m tests.smoke_real_tryon
    .venv\\Scripts\\python.exe -m tests.smoke_real_tryon --provider leffa
    .venv\\Scripts\\python.exe -m tests.smoke_real_tryon --product check-blue

A finished job only proves that the model answered. Open the saved picture and
judge it yourself: no automatic test can say whether clothing looks real.
"""
import argparse
import json
import time
from pathlib import Path

import httpx
from fastapi.testclient import TestClient

from backend.main import app

EXAMPLES = "https://huggingface.co/spaces/fashn-ai/fashn-vton-1.5/resolve/main/assets/examples/"
# From that demo's app.py: (person, garment, category, photo type)
PAIRS = {
    "3": ("person3.png", "garment3.jpeg", "tops", "flat-lay"),
    "4": ("person4.png", "garment4.webp", "tops", "model"),
    "5": ("person5.png", "garment5.jpeg", "bottoms", "flat-lay"),
    "6": ("person6.png", "garment6.webp", "one-pieces", "model"),
}


def fetch(name: str, folder: Path) -> Path:
    path = folder / name
    if not path.exists():
        response = httpx.get(EXAMPLES + name, timeout=60, follow_redirects=True)
        response.raise_for_status()
        path.write_bytes(response.content)
    return path


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    parser.add_argument("--provider", default=None, help="fashn-vton, leffa or fashn-api")
    parser.add_argument("--pair", default="3", choices=sorted(PAIRS))
    parser.add_argument("--product", default=None,
                        help="use this catalog product as the garment instead")
    parser.add_argument("--out", default="docs/evaluation/results")
    args = parser.parse_args()

    out = Path(args.out)
    inputs = out.parent / "inputs"
    out.mkdir(parents=True, exist_ok=True)
    inputs.mkdir(parents=True, exist_ok=True)
    person_name, garment_name, category, photo_type = PAIRS[args.pair]
    person = fetch(person_name, inputs)

    client = TestClient(app)
    capabilities = client.get("/api/tryon/capabilities").json()
    provider_id = args.provider or capabilities["default_provider"]
    provider = next(p for p in capabilities["providers"] if p["id"] == provider_id)
    print(f"Model: {provider['label']}\nWhere: {provider['where']}\n"
          f"Ready: {provider['ready']} ({provider['reason']})")
    if not provider["ready"]:
        raise SystemExit("Not operational, so nothing was sent.")

    files = {"person": (person.name, person.read_bytes())}
    form = {"consent": "true", "provider": provider_id, "seed": "42"}
    if args.product:
        form["product_id"] = args.product
        form["photo_type"] = "flat-lay"
        label = f"pair{args.pair}-person-{args.product}"
    else:
        garment = fetch(garment_name, inputs)
        files["garment"] = (garment.name, garment.read_bytes())
        form.update(category=category, photo_type=photo_type)
        label = f"pair{args.pair}"

    began = time.monotonic()
    response = client.post("/api/tryon/generate", files=files, data=form)
    if response.status_code != 202:
        raise SystemExit(f"Refused ({response.status_code}): {response.json()['detail']}")
    job = response.json()
    stages = []
    while job["status"] not in ("completed", "failed", "cancelled"):
        if not stages or stages[-1][1] != job["stage"]:
            stages.append((round(time.monotonic() - began, 1), job["stage"]))
            print(f"  {stages[-1][0]:6.1f} s  {job['stage']}")
        time.sleep(1)
        job = client.get(f"/api/tryon/jobs/{job['id']}").json()
    total = round(time.monotonic() - began, 1)

    record = {"provider": provider_id, "model": provider["label"], "label": label,
              "status": job["status"], "error": job["error"], "measured_seconds": total,
              "model_seconds": job["elapsed_seconds"], "stages": stages,
              "measured_on": time.strftime("%Y-%m-%d %H:%M"),
              "inputs": {"person": EXAMPLES + person_name,
                         "garment": f"catalog:{args.product}" if args.product
                         else EXAMPLES + garment_name}}
    if job["status"] == "completed":
        picture = client.get(job["result_url"])
        path = out / f"{label}-{provider_id}.png"
        path.write_bytes(picture.content)
        record["result"] = path.name
        print(f"Done in {total} s (measured). Saved {path}. Now look at it.")
    else:
        print(f"{job['status']}: {job['error']}")
    client.delete(f"/api/tryon/jobs/{job['id']}")
    with (out / "runs.jsonl").open("a", encoding="utf-8") as log:
        log.write(json.dumps(record) + "\n")


if __name__ == "__main__":
    main()
