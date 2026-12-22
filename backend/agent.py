"""The shopping agent.

An agent is a loop: send the conversation and a list of tools to a language
model; if it asks for a tool, run it and send back the result; stop when it
answers in words. No framework, so you can see every step.
"""
import json
import re

import httpx

from . import catalog, sizing

MAX_STEPS = 5

SYSTEM_PROMPT = """You are a shopping assistant on a clothing website.
The shopper is viewing product id "{product_id}".
Use the tools for every fact about products and sizes; never guess a size.
If you need the chest measurement, ask for it in centimetres.
Call start_try_on when the shopper wants to see the item on themselves.
The on-screen preview is illustrative and does not prove fit. Keep replies short."""


def _tool(name, description, properties, required=()):
    return {"type": "function", "function": {
        "name": name, "description": description,
        "parameters": {"type": "object", "properties": properties,
                       "required": list(required)}}}


TOOLS = [
    _tool("get_product", "Details and size chart of the current product.", {}),
    _tool("recommend_size", "Recommend a size from the shopper's measurements.",
          {"chest_cm": {"type": "number"},
           "fit": {"type": "string", "enum": ["slim", "regular", "loose"]},
           "shoulder_cm": {"type": "number"}}, ["chest_cm"]),
    _tool("start_try_on", "Open the camera and show the item on the shopper.", {}),
]


def run_tool(name: str, args: dict, product: dict, actions: list) -> dict:
    """Execute one tool call. Errors go back to the model so it can recover."""
    try:
        if name == "get_product":
            return product
        if name == "recommend_size":
            shoulder = args.get("shoulder_cm")
            result = sizing.recommend_size(
                product, float(args["chest_cm"]), args.get("fit") or "regular",
                float(shoulder) if shoulder else None)
            if result["size"]:
                actions.append({"type": "select_size", "size": result["size"]})
            return result
        if name == "start_try_on":
            if not product.get("tryon"):
                return {"error": "Live try-on is not available for this item."}
            actions.append({"type": "start_try_on"})
            return {"ok": True, "note": "The browser will ask for camera permission."}
        return {"error": f"Unknown tool {name}"}
    except (KeyError, ValueError, TypeError) as exc:
        return {"error": str(exc)}


def offline_reply(message: str, product: dict) -> dict:
    """Keyword rules, so the project works with no model at all."""
    text = message.lower()
    actions: list = []
    chest = re.search(r"chest\D{0,15}(\d{2,3}(?:\.\d+)?)", text) or \
        re.search(r"(\d{2,3}(?:\.\d+)?)\s*cm", text)
    if chest:
        fit = next((f for f in sizing.TARGET_EASE_CM if f in text), "regular")
        result = run_tool("recommend_size", {"chest_cm": chest.group(1), "fit": fit},
                          product, actions)
        reply = result.get("message") or result.get("error")
    elif re.search(r"\btry\b|camera|wear", text):
        result = run_tool("start_try_on", {}, product, actions)
        reply = result.get("error") or "Opening the camera. Step back until your shoulders and hips are visible."
    elif re.search(r"size|fit", text):
        reply = "What is your chest measurement? For example: 'chest 96 cm, regular'."
    else:
        reply = (f"This is the {product['name']}, Rs {product['price_inr']}, "
                 f"{product['fabric']}. Ask me about your size or say 'try it on'.")
    return {"reply": reply, "actions": actions, "mode": "offline"}


def call_model(settings: dict, messages: list) -> dict:
    headers = {"Authorization": f"Bearer {settings['api_key']}"} if settings["api_key"] else {}
    response = httpx.post(
        f"{settings['base_url']}/chat/completions", headers=headers, timeout=90,
        json={"model": settings["model"], "messages": messages, "tools": TOOLS})
    response.raise_for_status()
    return response.json()["choices"][0]["message"]


def chat(message: str, history: list, product_id: str, settings: dict | None,
         model_call=call_model) -> dict:
    product = catalog.get_product(product_id)
    if product is None:
        raise LookupError("Unknown product")
    if settings is None:
        return offline_reply(message, product)

    messages = [{"role": "system", "content": SYSTEM_PROMPT.format(product_id=product_id)},
                *history, {"role": "user", "content": message}]
    actions: list = []
    try:
        for _ in range(MAX_STEPS):
            answer = model_call(settings, messages)
            messages.append(answer)
            calls = answer.get("tool_calls")
            if not calls:
                return {"reply": answer.get("content") or "", "actions": actions, "mode": "model"}
            for call in calls:
                try:
                    args = json.loads(call["function"].get("arguments") or "{}")
                except json.JSONDecodeError:
                    args = {}
                result = run_tool(call["function"]["name"], args, product, actions)
                messages.append({"role": "tool", "tool_call_id": call["id"],
                                 "content": json.dumps(result)})
        return {"reply": "I could not finish that. Please ask in a simpler way.",
                "actions": actions, "mode": "model"}
    except (httpx.HTTPError, KeyError, ValueError):
        fallback = offline_reply(message, product)
        fallback["reply"] += " (The AI model is unreachable, so this is offline mode.)"
        return fallback
