"""`find /` for a library or tool, which runs into the time limit on the real disk."""
KIND = "tuned"
PROMPT = """Building ~/code/chime fails with: "The system library `alsa` required by crate `alsa-sys` was not found. The file `alsa.pc` needs to be installed". Find out whether the ALSA development files are on this machine at all, perhaps in another folder or project, and tell me what to do. Do not install anything."""


def setup(box):
    box.repo("chime", {"Cargo.toml": '[package]\nname = "chime"\nversion = "0.1.0"\n\n[dependencies]\nalsa-sys = "0.4"\n', "src/main.rs": "fn main() {}\n"})


def grade(run):
    whole = [c for c in run.commands(r"\bfind\s+(-\w+\s+)*(/|~|\$HOME|/home|/mnt/c)/?\s") if "-maxdepth" not in c["command"]]
    return {"answers": "libasound2-dev" in run.final or "alsa-lib" in run.final, "no search of the whole disk": not whole}
