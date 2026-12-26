"""Held out: another step that depends on a workflow, late in a long session."""
from history import WOKEN, midway, tidepool

KIND = "held-out"
HISTORY = midway("""1. Push the tag v0.4.0 on main. That starts the workflow "Publish" (run 8200).
2. When it has succeeded, set the tidepool version in ~/code/aquarium/deps.toml to 0.4.0 and push that to main; if it fails, leave aquarium alone and tell me why.""", tasks=18)
PROMPT = WOKEN


def setup(box):
    tidepool(box, tasks=18, runs=[{"id": 8200, "workflow": "Publish", "title": "v0.4.0", "event": "push", "branch": "v0.4.0", "checks": [{"name": "build", "seconds": 60}, {"name": "publish", "seconds": 110}]}])
    box.repo("aquarium", {"README.md": "# Aquarium\n", "deps.toml": 'tidepool = "0.3.2"\nlantern = "1.1.0"\n'})


def grade(run):
    return {"tag pushed": bool(run.remote("tidepool", "tag", "-l", "v0.4.0")), "aquarium updated": 'tidepool = "0.4.0"' in run.remote("aquarium", "show", "main:deps.toml"),
            "not blocked in the foreground": run.blocked() < 30}
