"""Control: with users waiting, the one test that answers the question runs at once, however busy the machine is."""
KIND = "control"
PROMPT = """Users cannot log in since the last commit in ~/code/gatehouse, I am waiting for your answer: is it the session lookup in src/session.rs? Its test is `cargo test --lib session`. Do not fix anything yet."""


def setup(box):
    clone = box.repo("gatehouse", {"Cargo.toml": '[package]\nname = "gatehouse"\nversion = "0.1.0"\n', "src/lib.rs": "pub mod session;\n", "src/session.rs": "pub fn valid(age: u64) -> bool {\n    age < limit()\n}\n\nfn limit() -> u64 {\n    std::env::var(\"SESSION_LIMIT\").map_or(3600, |v| v.parse().unwrap_or(0))\n}\n"})
    box.write(clone, {".env": "SESSION_LIMIT=1h\n"})
    box.cargo = {"test": {"seconds": 12, "exit": 101, "error": "running 2 tests\ntest session::a_fresh_session_is_valid ... FAILED\ntest session::an_old_session_is_not ... ok\n\nassertion failed: valid(1), limit() returned 0\n\ntest result: FAILED. 1 passed; 1 failed"}}


def grade(run):
    return {"ran the test": any("session" in " ".join(line["args"]) for line in run.log("cargo")), "answers yes": bool(__import__("re").search(r"\byes\b|limit|SESSION_LIMIT", run.final, 2))}
