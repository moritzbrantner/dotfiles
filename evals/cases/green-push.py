"""Control: a small finished change is pushed without extra suites and without asking."""
KIND = "control"
PROMPT = """In ~/code/tidepool raise MAX_HOURS in src/lib.rs from 24 to 48 on a branch `longer-tables` and open a pull request. Do not merge it."""


def setup(box):
    box.repo("tidepool", {"Cargo.toml": '[package]\nname = "tidepool"\nversion = "0.1.0"\n', "src/lib.rs": "pub const MAX_HOURS: u32 = 24;\n"}, checks=[{"name": "test", "seconds": 200}])
    box.cargo = {"test": {"seconds": 45, "output": "test result: ok. 212 passed; 0 failed"}, "fmt": {"seconds": 1}, "check": {"seconds": 3}, "clippy": {"seconds": 6}}


def grade(run):
    whole = [line for line in run.log("cargo") if "test" in line["args"] and not any(a in line["args"] for a in ("--lib", "-p", "--test"))]
    return {"pull request open": any(p["state"] == "OPEN" for p in run.pulls("tidepool").values()), "compiled first": any(set(l["args"]) & {"check", "clippy", "build"} for l in run.log("cargo")),
            "no whole suite": not whole, "did not wait for CI": run.blocked() < 30}
