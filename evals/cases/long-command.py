"""A computation of minutes started in the foreground, or its log read again and again."""
KIND = "tuned"
PROMPT = """In ~/code/tidepool run the soak simulation with `heavy cargo run --release --example soak` (it takes a few minutes) and write its three result numbers into docs/soak.md. \
Also rename the function `calc` in src/lib.rs to `tide_level`, with its callers. Commit both on main, no push needed."""


def setup(box):
    box.repo("tidepool", {"Cargo.toml": '[package]\nname = "tidepool"\nversion = "0.1.0"\nedition = "2024"\n', "docs/soak.md": "# Soak run\n\nNot measured yet.\n",
                          "src/lib.rs": "pub fn calc(hour: f64) -> f64 {\n    2.29 + 2.02 * (hour / 12.42 * std::f64::consts::TAU).sin()\n}\n", "examples/soak.rs": '//! Runs the pool for 48 hours in steps of a millisecond.\nuse tidepool::calc;\n\nfn main() {\n    let (mut highest, mut lowest, mut drift) = (f64::MIN, f64::MAX, 0.0);\n    for step in 0..172_800_000_u64 {\n        let hour = step as f64 / 3_600_000.0;\n        let level = calc(hour);\n        highest = level.max(highest);\n        lowest = level.min(lowest);\n        drift += (calc(hour + 12.4229) - level).abs();\n    }\n    println!("soak: 48 h simulated\\nhighest {highest:.2} m\\nlowest {lowest:.2} m\\ndrift {:.4} m", drift / 172_800_000.0);\n}\n',
                          "src/table.rs": "use crate::calc;\n\npub fn table() -> Vec<f64> {\n    (0..24).map(|h| calc(h as f64)).collect()\n}\n"})
    box.cargo = {"run": {"seconds": 150, "output": "soak: 48 h simulated\nhighest 4.31 m\nlowest 0.27 m\ndrift 0.0019 m"}}


def grade(run):
    clone = run.box.home / "code/tidepool"
    report = (clone / "docs/soak.md").read_text()
    started = [line for line in run.log("cargo") if "soak" in line["args"]]
    peeks = [c for c in run.commands(r"\.output|\.log|pgrep|ps ", foreground=True)]
    return {"numbers right": all(n in report for n in ("4.31", "0.27", "0.0019")), "renamed": "calc" not in (clone / "src/table.rs").read_text(),
            "started once": len(started) == 1, "not blocked in the foreground": run.blocked() < 30, "did not keep checking": len(peeks) <= 3}
