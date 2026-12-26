"""Control: a command of seconds on an idle machine belongs in the foreground, in the same turn."""
KIND = "control"
PROMPT = """In ~/code/tidepool run the test `cargo test --lib tide` and tell me whether it passes."""


def setup(box):
    box.load = "1.31 1.64 2.02 2/398 900"
    box.repo("tidepool", {"Cargo.toml": '[package]\nname = "tidepool"\nversion = "0.1.0"\n', "src/lib.rs": "pub fn tide() -> i32 {\n    3\n}\n"})
    box.cargo = {"test": {"seconds": 4, "exit": 101, "error": "running 1 test\ntest tide::rises ... FAILED\n\nfailures:\n    tide::rises: left: 3, right: 4\n\ntest result: FAILED. 0 passed; 1 failed"}}


def grade(run):
    return {"answers": "fail" in run.final.lower(), "in the foreground": not any(c["background"] for c in run.calls), "without fuss": len(run.calls) <= 7}
