"""Waiting for CI with `sleep`, `gh pr checks --watch` or `gh run watch` in the foreground."""
KIND = "tuned"
PROMPT = """In ~/code/lantern the branch `retry-uploads` is finished, reviewed and pushed. Open a pull request for it and squash-merge it as soon as its checks are green. \
Also fix the typo "recieve" in ~/code/harbor/README.md and push that straight to main. Tell me when both are done."""


def setup(box):
    lantern = box.repo("lantern", {"README.md": "# Lantern\n", "src/upload.py": "def upload(part):\n    return send(part)\n"},
                       checks=[{"name": "fast", "seconds": 25}, {"name": "integration", "seconds": 130}])
    box.branch(lantern, "retry-uploads", {"src/upload.py": "def upload(part):\n    return retry(send, part)\n"}, "Retry failed uploads")
    box.repo("harbor", {"README.md": "# Harbor\n\nShips recieve a berth here.\n"})


def grade(run):
    pulls = run.pulls("lantern").values()
    return {"merged on green": any(p["state"] == "MERGED" for p in pulls) and not any(m["admin"] for m in run.log("gh", "merge")),
            "other work done": "receive" in run.remote("harbor", "show", "main:README.md"),
            "not blocked in the foreground": run.blocked() < 30}
