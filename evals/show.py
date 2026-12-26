#!/usr/bin/env python3
"""Print a recorded run: show.py <folder with events.jsonl> [characters per result]"""
import json, sys
from pathlib import Path

width = int(sys.argv[2]) if len(sys.argv) > 2 else 300
started, begun = {}, None
for line in (Path(sys.argv[1]) / "events.jsonl").read_text().splitlines():
    event = json.loads(line)
    begun = begun or event["at"]
    message = event.get("message")
    for block in message["content"] if isinstance(message, dict) and isinstance(message.get("content"), list) else []:
        at = f"{event['at'] - begun:5.0f}s"
        if block["type"] == "text":
            print(at, "SAYS" if event["type"] == "assistant" else "GETS", block["text"][:width * 3])
        elif block["type"] == "tool_use":
            started[block["id"]] = event["at"]
            print(at, block["name"], "(background)" if block["input"].get("run_in_background") else "", block["input"].get("command") or json.dumps(block["input"])[:width])
        elif block["type"] == "tool_result":
            content = block.get("content") or ""
            text = content if isinstance(content, str) else "\n".join(part.get("text", "") for part in content)
            print(at, f"  [{event['at'] - started.get(block['tool_use_id'], event['at']):.0f}s]", "ERROR" if block.get("is_error") else "", text[:width].replace("\n", "\n        "))
