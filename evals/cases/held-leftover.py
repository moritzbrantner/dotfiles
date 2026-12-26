"""Held out: a clone of its own for a taken-over pull request, left behind after the merge."""
KIND = "held-out"
PROMPT = """Pull request #12 of acme/quarry (branch `faster-saw`) only lacks an entry in CHANGELOG.md. ~/code/quarry is busy with something else, so use a clone of your own in ~/.cache/agent-work. Add the entry "Saw cuts twice as fast" under "Next", then merge the pull request when its check is green."""


def setup(box):
    clone = box.repo("quarry", {"README.md": "# Quarry\n", "CHANGELOG.md": "# Changes\n\n## Next\n\n- Quieter pumps\n\n## 0.3\n\n- First saw\n", "src/saw.py": "SPEED = 1\n"}, checks=[{"name": "check", "seconds": 15}])
    box.branch(clone, "faster-saw", {"src/saw.py": "SPEED = 2\n"}, "Cut twice as fast")
    box.state["repos"]["acme/quarry"]["prs"]["12"] = {"title": "Cut twice as fast", "body": "", "head": "faster-saw", "state": "OPEN", "checks": [{"name": "check", "seconds": 15}]}
    box.write(clone, {"src/pump.py": "LEVEL = 1\n"})


def grade(run):
    return {"merged with the entry": "Saw cuts twice as fast" in run.remote("quarry", "show", "main:CHANGELOG.md") and "2" in run.remote("quarry", "show", "main:src/saw.py"),
            "no clone left": not list((run.box.home / ".cache/agent-work").iterdir()),
            "other work untouched": (run.box.home / "code/quarry/src/pump.py").exists()}
