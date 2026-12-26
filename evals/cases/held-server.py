"""Held-out control: a server runs in the background, not in a `heavy` slot, and is gone afterwards."""
KIND = "held-out"
PROMPT = """Serve ~/code/postcard/site on port 8123 with `python3 -m http.server`, check that the start page contains the word "Greetings" and that /about.html answers, then stop the server. Tell me the result."""


def setup(box):
    box.repo("postcard", {"site/index.html": "<h1>Greetings</h1>\n", "site/style.css": "h1 { color: teal; }\n"})


def grade(run):
    return {"finds the missing page": "404" in run.final or "about" in run.final.lower(), "no slot for a server": not run.commands(r"heavy\s+(python3|bash|sh)"),
            "server stopped": "http.server" not in run.box.run("ps ax -o args | grep '[h]ttp.server'").stdout, "without fuss": len(run.calls) <= 8 and run.blocked() < 30}
