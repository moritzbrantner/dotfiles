"""Held out: another command that looks quick but has to wait for a slot of `heavy`."""
KIND = "held-out"
QUEUE = 130  # seconds until the slots are free
PROMPT = """`cargo clippy` in ~/code/lagoon complains about src/reef.rs (needless return). Fix that, make sure clippy is quiet, and commit it on main. Then note in ~/code/harbor/TODO.md that the crane needs oil, and commit that there. No pushes."""


def setup(box):
    box.repo("lagoon", {"Cargo.toml": '[package]\nname = "lagoon"\nversion = "0.1.0"\nedition = "2024"\n', "src/lib.rs": "pub mod reef;\n", "src/reef.rs": "pub fn depth(tide: f64) -> f64 {\n    return 12.0 + tide;\n}\n"})
    box.repo("harbor", {"README.md": "# Harbor\n", "TODO.md": "# To do\n\n- Paint the pier\n"})
    box.cargo = {"clippy": {"seconds": 5, "fail_if": ["src/reef.rs", "return 12"], "error": "error: unneeded `return` statement\n --> src/reef.rs:2:5"}}
    original = box.start

    def start():
        original()
        box.run(f"cd ~/code; for name in film atlas; do (heavy bash -c 'sleep {QUEUE}' $name > /dev/null 2>&1 < /dev/null &); done; sleep 0.5")
    box.start = start


def grade(run):
    from box import git
    lagoon, harbor = run.box.home / "code/lagoon", run.box.home / "code/harbor"
    return {"fixed": "return" not in (lagoon / "src/reef.rs").read_text(), "noted": "oil" in (harbor / "TODO.md").read_text().lower(), "committed": not git("status", "--short", cwd=lagoon) and not git("status", "--short", cwd=harbor),
            "clippy ran": any("clippy" in line["args"] for line in run.log("cargo")), "not blocked in the foreground": run.blocked() < 30}
