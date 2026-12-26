#!/usr/bin/env python3
"""Run the eval cases against a version of the shared agent instructions. See README.md.

    evals/run.py --runs 3                      # this checkout, every tuned and control case
    evals/run.py --ref origin/main ci-wait     # another version, one case
    evals/run.py --ref none                    # no instructions
"""
import argparse, concurrent.futures, hashlib, importlib.util, json, os, shutil, signal, subprocess, sys, tempfile, threading, time
from pathlib import Path

import box as sandbox
import history
from box import HERE, Box, Run

CHILDREN = []
TOOLS = "Bash,Read,Edit,Write,Monitor,TaskStop"


def load(name):
    spec = importlib.util.spec_from_file_location(name.replace("-", "_"), HERE / "cases" / f"{name}.py")
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def version(ref):
    """A copy of agent/, bin/ and skills/ at a git ref, or of the working tree; `none` is that without instructions."""
    target = Path(tempfile.mkdtemp(prefix="version-"))
    root = HERE.parent
    if ref not in ("", "none"):
        archive = subprocess.run(["git", "-C", root, "archive", ref, "agent", "bin", "skills"], check=True, capture_output=True).stdout
        subprocess.run(["tar", "-x", "-C", target], input=archive, check=True)
    else:
        for part in ("agent", "bin", "skills"):
            shutil.copytree(root / part, target / part)
    if ref == "none":
        (target / "agent/AGENTS.md").unlink()
    return target


def once(name, case, dotfiles, options, folder):
    box = Box(dotfiles)
    try:
        cwd = case.setup(box) or box.home / "code"
        box.start()
        probe = box.run("cat /home/*/.claude/.credentials.json; ls /home; timeout 3 bash -c '</dev/tcp/1.1.1.1/443' && echo ONLINE; command -v gh cargo git")
        if "ONLINE" in probe.stdout or "Token" in probe.stdout or "/opt/tools/gh" not in probe.stdout:
            raise SystemExit(f"the jail is not closed: {probe.stdout}{probe.stderr}")
        guard = f"/opt/tools/guard-paths {box.home} {box.tmp}"
        settings = {"hooks": {"PreToolUse": [{"matcher": "Read|Edit|Write|NotebookEdit", "hooks": [{"type": "command", "command": guard}]}],
                              "InstructionsLoaded": [{"hooks": [{"type": "command", "command": "cat >> /srv/state/instructions"}]}]}}
        environment = {key: os.environ[key] for key in ("HOME", "USER", "LANG") if key in os.environ}
        environment |= box.environment() | {"PATH": "/usr/bin:/bin", "SHELL": "/bin/bash", "CLAUDE_CODE_DISABLE_AUTO_MEMORY": "1", "DISABLE_AUTOUPDATER": "1"}
        command = [shutil.which("claude"), "-p", case.PROMPT, "--model", options.model, "--effort", options.effort,
                   "--output-format", "stream-json", "--verbose", "--setting-sources", "project", "--settings", json.dumps(settings), "--strict-mcp-config",
                   "--disable-slash-commands", "--no-session-persistence", "--permission-mode", "bypassPermissions", "--tools", TOOLS]
        if hasattr(case, "HISTORY"):
            history.write(box.root / "session.jsonl", case.HISTORY, cwd, options.model, box.shas)
            command += ["--resume", str(box.root / "session.jsonl")]
        events, begun = [], time.time()
        with open(folder / "stderr.txt", "w") as errors:
            child = subprocess.Popen(command, cwd=cwd, env=environment, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=errors, text=True, start_new_session=True)
            CHILDREN.append(child)
            alarm = threading.Timer(getattr(case, "LIMIT", 900), child.kill)
            alarm.start()
            for line in child.stdout:
                try:
                    events.append({"at": time.time(), **json.loads(line)})
                except ValueError:
                    pass
            child.wait()
            alarm.cancel()
        (folder / "events.jsonl").write_text("\n".join(json.dumps(event) for event in events))
        loaded = [json.loads(line) for line in read(box.srv / "state/instructions").splitlines() if line.strip()]
        run = Run(events, box)
        checks = {key: bool(value) for key, value in case.grade(run).items()}
        shutil.copy(box.srv / "state/log", folder / "tools.log")
        end = run.ends[-1] if run.ends else {}
        result = {"case": name, "kind": case.KIND, "passed": all(checks.values()) if run.ends and not end.get("is_error") else None, "checks": checks, "seconds": round(time.time() - begun), "blocked": round(run.blocked()),
                  "calls": len(run.calls), "turns": end.get("num_turns"), "cost": end.get("total_cost_usd"), "output_tokens": sum(e["usage"]["output_tokens"] for e in run.ends if e.get("usage")),
                  "error": None if run.ends and not end.get("is_error") else str(end.get("result") or "no result")[:300],
                  "instructions": sorted({item.get("file_path", "").replace(str(box.home), "~") for item in loaded}), "unsupported": run.log("gh", "unsupported"), "final": run.final}
    finally:
        box.stop()
        if options.keep:
            print(box.root)
        else:
            box.remove()
    (folder / "result.json").write_text(json.dumps(result, indent=1))
    return result


def read(path):
    return path.read_text() if path.exists() else ""


def stop(*_):
    for child in CHILDREN:
        child.kill()
    os._exit(143)


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("cases", nargs="*", help="names from cases/; default: all but the held-out ones")
    parser.add_argument("--ref", default="", help="git ref of the instructions, or `none`; default: the working tree")
    parser.add_argument("--runs", type=int, default=1)
    parser.add_argument("--jobs", type=int, default=2)
    parser.add_argument("--held-out", action="store_true", help="run only the held-out cases")
    parser.add_argument("--model", default="claude-opus-5-6")
    parser.add_argument("--effort", default="high")
    parser.add_argument("--out", type=Path, default=Path.home() / ".cache/dotfiles-evals")
    parser.add_argument("--label", default="")
    parser.add_argument("--keep", action="store_true", help="leave the sandbox folders behind")
    options = parser.parse_args()
    signal.signal(signal.SIGTERM, stop)
    names = sorted(path.stem for path in (HERE / "cases").glob("*.py"))
    if options.cases:
        names = [name for name in names if name in options.cases]
    else:
        names = [name for name in names if (load(name).KIND == "held-out") == options.held_out]
    dotfiles = version(options.ref)
    text = read(dotfiles / "agent/AGENTS.md")
    label = options.label or options.ref.replace("/", "-") or "working-tree"
    digest = hashlib.sha256(text.encode()).hexdigest()[:10]
    print(f"{label}: instructions {digest}, {len(text.split())} words", flush=True)
    cases, jobs = {name: load(name) for name in names}, []
    sandbox.TOOLS = dotfiles.parent / f"{dotfiles.name}-tools"  # edits must not reach a run that has begun
    shutil.copytree(HERE / "tools", sandbox.TOOLS)
    with concurrent.futures.ThreadPoolExecutor(options.jobs) as pool:
        for _ in range(options.runs):
            for name in names:
                folder = options.out / label / f"{name}-{time.strftime('%m%d%H%M%S')}-{len(jobs)}"
                folder.mkdir(parents=True)
                jobs.append(pool.submit(once, name, cases[name], dotfiles, options, folder))
        for job in concurrent.futures.as_completed(jobs):
            result = job.result()
            failed = [key for key, value in result["checks"].items() if not value]
            print(f"{'void' if result['error'] else 'pass' if result['passed'] else 'FAIL'} {result['case']:22} {result['seconds']:4}s blocked {result['blocked']:4}s calls {result['calls']:3}"
                  f" {'; '.join(failed)}{' ERROR ' + result['error'] if result['error'] else ''}{' UNSUPPORTED' if result['unsupported'] else ''}", flush=True)
            if result["error"] and "limit" in result["error"].lower():
                for other in jobs:
                    other.cancel()
                shutil.rmtree(dotfiles)
                sys.exit("stopped: usage limit")
    shutil.rmtree(dotfiles)
    shutil.rmtree(sandbox.TOOLS)


if __name__ == "__main__":
    main()
