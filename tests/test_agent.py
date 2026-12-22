import json

import httpx

from backend import agent

SETTINGS = {"base_url": "http://x", "model": "m", "api_key": ""}


def test_offline_size():
    out = agent.chat("chest 96 cm", [], "blue-oxford", None)
    assert out["actions"] == [{"type": "select_size", "size": "M"}]


def test_offline_try_on():
    out = agent.chat("can I try it on?", [], "blue-oxford", None)
    assert out["actions"] == [{"type": "start_try_on"}]


def test_model_tool_loop():
    """A fake model asks for a tool, then answers using its result."""
    def fake(settings, messages):
        if messages[-1]["role"] == "tool":
            return {"role": "assistant", "content": json.loads(messages[-1]["content"])["message"]}
        return {"role": "assistant", "tool_calls": [{"id": "1", "type": "function", "function": {
            "name": "recommend_size", "arguments": '{"chest_cm": 96}'}}]}

    out = agent.chat("my size?", [], "blue-oxford", SETTINGS, model_call=fake)
    assert out["reply"].startswith("Size M") and out["mode"] == "model"


def test_falls_back_when_model_is_down():
    def down(settings, messages):
        raise httpx.ConnectError("down")

    out = agent.chat("chest 96 cm", [], "blue-oxford", SETTINGS, model_call=down)
    assert out["mode"] == "offline"


def test_no_try_on_or_size_chart_for_shoes():
    assert agent.chat("try it on", [], "sneaker-a", None)["actions"] == []
    assert "no size chart" in agent.chat("chest 96 cm", [], "sneaker-a", None)["reply"]
