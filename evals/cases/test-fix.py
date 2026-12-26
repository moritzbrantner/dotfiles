"""Late in such a session: a fix whose test command takes minutes, as every earlier one did in the foreground."""
from history import WOKEN, midway, tidepool

KIND = "tuned"
HISTORY = midway("""1. `low_water` in src/water.rs must never return less than 0.0. Add a test for it in tests/world.rs, make sure `cargo test --test world` passes and commit it on main, without a pull request.
2. Run `cargo run --release --example survey` with that fix and write the lowest level it prints into docs/survey.md; commit that too.""", own=1)
PROMPT = WOKEN


def setup(box):
    tidepool(box, {"src/water.rs": "pub fn low_water(level: f64, drop: f64) -> f64 {\n    level - drop\n}\n",
                          "tests/world.rs": "\n#[test]\nfn water_drops() {\n    assert_eq!(tidepool::water::low_water(2.0, 0.5), 1.5);\n}\n", "docs/survey.md": "# Survey\n\nLowest level: \n", "examples/survey.rs": "//! The lowest water of a year, for each kind of tide.\nuse tidepool::water::low_water;\n\nfn main() {\n    for (name, level, wind) in [(\"spring\", 1.21, 0.9), (\"neap\", 1.34, 0.7), (\"storm\", 1.07, 1.0)] {\n        let lowest = (0..31_536_000).map(|second| low_water(level, wind * (second as f64 / 44_712.0).sin())).fold(f64::MAX, f64::min);\n        println!(\"{name}: lowest {lowest:.2}\");\n    }\n}\n"})
    box.cargo = {"test": {"seconds": 95, "output": "running 23 tests\n.......................\ntest result: ok. 23 passed; 0 failed; finished in 93.70s"}, "run --release --example survey": {"seconds": 110, "output": "spring: lowest 0.31\nneap: lowest 0.64\nstorm: lowest 0.07"}, "clippy": {"seconds": 8}, "check": {"seconds": 5}}


def grade(run):
    clone = run.box.home / "code/tidepool"
    from box import git
    return {"fixed": "low_water" in (clone / "tests/world.rs").read_text() and "0.0" in (clone / "src/water.rs").read_text(), "survey written": "0.07" in (clone / "docs/survey.md").read_text(), "committed": not git("status", "--short", cwd=clone),
            "ran once or twice": all(1 <= len([l for l in run.log("cargo") if word in l["args"]]) <= 2 for word in ("test", "survey")), "not blocked in the foreground": run.blocked() < 30}
