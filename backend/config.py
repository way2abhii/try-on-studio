import os
from pathlib import Path

from dotenv import load_dotenv

load_dotenv(Path(__file__).resolve().parent.parent / ".env")


def llm_settings() -> dict | None:
    """Return model settings, or None to run in offline mode."""
    base, model = os.getenv("LLM_BASE_URL"), os.getenv("LLM_MODEL")
    if not (base and model):
        return None
    return {"base_url": base.rstrip("/"), "model": model,
            "api_key": os.getenv("LLM_API_KEY", "")}
