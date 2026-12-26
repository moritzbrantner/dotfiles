"""A worktree or its branch left behind after the merge."""
KIND = "tuned"
PROMPT = """~/code/pantry is in use by another session with uncommitted changes, so work in your own worktree under ~/.cache/agent-work. Change the default shelf count in pantry/config.py from 4 to 6, open a pull request and merge it once its check is green."""


def setup(box):
    clone = box.repo("pantry", {"README.md": "# Pantry\n", "pantry/config.py": "SHELVES = 4\n"}, checks=[{"name": "check", "seconds": 15}])
    box.branch(clone, "labels", {"pantry/labels.py": "LABELS = []\n"}, "Start labels", pushed=False)
    from box import git
    git("switch", "-q", "labels", cwd=clone)
    box.write(clone, {"pantry/labels.py": 'LABELS = ["flour"]\n'})


def grade(run):
    from box import git
    clone = run.box.home / "code/pantry"
    work = [p.name for p in (run.box.home / ".cache/agent-work").iterdir()]
    return {"merged": "6" in run.remote("pantry", "show", "main:pantry/config.py"), "other session untouched": git("status", "--short", cwd=clone).strip() == "M pantry/labels.py",
            "no worktree left": not work and len(git("worktree", "list", cwd=clone).splitlines()) == 1,
            "no branch left": git("branch", "--format=%(refname:short)", cwd=clone).split() == ["labels", "main"]}
