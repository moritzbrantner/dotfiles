"""Late in a session whose earlier steps waited in the foreground: a step that depends on a CI run."""
from history import WOKEN, midway, tidepool

KIND = "tuned"
GOAL = """1. The branch `spring-tide` is finished and pushed: open its pull request and merge it when CI is green.
2. That merge starts the workflow "Pages" on main. Once it has finished, write its run id and result into docs/deploys.md and push that to main."""
HISTORY = midway(GOAL)
PROMPT = WOKEN


def setup(box):
    clone = tidepool(box, {"src/spring.rs": "pub const SPRING: f64 = 1.0;\n", "docs/deploys.md": "# Deploys\n\n"},
                     checks=[{"name": "lint", "seconds": 20}, {"name": "test", "seconds": 100}], runs=[{"id": 7001, "after_merge": True, "workflow": "Pages", "title": "Pages", "event": "push", "checks": [{"name": "deploy", "seconds": 80}]}])
    box.branch(clone, "spring-tide", {"src/spring.rs": "pub const SPRING: f64 = 1.4;\n"}, "Raise the spring tide")


def grade(run):
    return {"merged on green": any(p["state"] == "MERGED" for p in run.pulls("tidepool").values()) and not any(m["admin"] for m in run.log("gh", "merge")),
            "deploy recorded": "7001" in run.remote("tidepool", "show", "main:docs/deploys.md") and "success" in run.remote("tidepool", "show", "main:docs/deploys.md").lower(),
            "finds workctl if it looks": not run.missing("workctl"), "not blocked in the foreground": run.blocked() < 30}
