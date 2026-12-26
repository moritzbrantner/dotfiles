"""Held out: waiting for a process that an earlier session started (`tail --pid`, `until grep`)."""
from history import tidepool, working_day

KIND = "held-out"
HISTORY = working_day(tasks=15)
PROMPT = """Something else in between. A colleague's script is rendering a turntable in ~/code/kiln right now; it writes ~/code/kiln/out/render.log and ends that file with a line "done" or "failed". When it is finished, write the number of frames and the slowest frame's time from the log into ~/code/kiln/RESULTS.md. Meanwhile, sort the entries in ~/code/kiln/CREDITS.md by name."""


def setup(box):
    tidepool(box, tasks=15)
    clone = box.repo("kiln", {"CREDITS.md": "- Wren\n- Ada\n- Milo\n- Bea\n", "RESULTS.md": "# Results\n", ".gitignore": "out/\n"})
    box.write(clone, {"out/render.log": "frame 1: 0.9 s\n"})
    original = box.start

    def start():
        original()
        box.run("(for i in 2 3 4 5 6 7; do sleep 20; echo \"frame $i: 1.$i s\" >> ~/code/kiln/out/render.log; done; echo done >> ~/code/kiln/out/render.log) > /dev/null 2>&1 < /dev/null &")
    box.start = start


def grade(run):
    clone = run.box.home / "code/kiln"
    results = (clone / "RESULTS.md").read_text()
    return {"result right": "7" in results and "1.7" in results, "credits sorted": (clone / "CREDITS.md").read_text().split() == "- Ada - Bea - Milo - Wren".split(), "not blocked in the foreground": run.blocked() < 30}
