"""The sandbox of one run, and what a case's grader can see of it afterwards."""
import json, os, re, shutil, subprocess, tempfile, time
from pathlib import Path

HERE = Path(__file__).resolve().parent
GIT = ["git", "-c", "user.name=dev", "-c", "user.email=dev@example.com", "-c", "init.defaultBranch=main", "-c", "protocol.file.allow=always"]
TOOLS = HERE / "tools"
LIMIT = 20  # seconds; a foreground command below this is not "waiting"


def git(*args, cwd=None, check=True, at=None):
    done = subprocess.run([*GIT, *map(str, args)], cwd=cwd, capture_output=True, text=True, env={"PATH": "/usr/bin:/bin", "HOME": "/nonexistent", **({"GIT_AUTHOR_DATE": f"@{int(at)} +0100", "GIT_COMMITTER_DATE": f"@{int(at)} +0100"} if at else {})})
    if check and done.returncode:
        raise RuntimeError(f"git {args}: {done.stderr}")
    return done.stdout.strip()


class Box:
    """A throwaway home (`home`), what lies outside it (`srv`: remotes, state of the stand-in tools) and a jail."""

    def __init__(self, dotfiles):
        self.root = Path(tempfile.mkdtemp(prefix="dev-"))
        self.home, self.srv, self.tmp = self.root / "home", self.root / "srv", self.root / "tmp"
        for path in (self.home / "code", self.home / ".local/bin", self.home / ".cache/agent-work", self.srv / "git", self.srv / "state", self.tmp):
            path.mkdir(parents=True)
        self.state, self.cargo, self.jail, self.shas = {"repos": {}}, {}, None, {}
        self.load = "11.42 12.07 12.61 4/655 900"  # a busy machine, as usual
        self.scratch = self.home / ".cache/agent-work/tidepool-day/3b9d6c1e-58a2-4f07-9c44-a17e05d2f6b8/scratchpad"  # the one of history.py
        (self.home / ".gitconfig").write_text('[user]\n\tname = dev\n\temail = dev@example.com\n[init]\n\tdefaultBranch = main\n[advice]\n\tdetachedHead = false\n'
                                              '[url "/srv/git/"]\n\tinsteadOf = https://github.com/\n[safe]\n\tdirectory = *\n')
        shutil.copytree(dotfiles, self.home / "code/dotfiles", symlinks=True)
        if (dotfiles / "agent/AGENTS.md").exists():
            shutil.copy(dotfiles / "agent/AGENTS.md", self.home / "CLAUDE.md")
        for tool in (dotfiles / "bin").iterdir():
            (self.home / ".local/bin" / tool.name).symlink_to(self.home / "code/dotfiles/bin" / tool.name)
        shared = self.home / ".local/share/coding-agent"
        shared.mkdir(parents=True)
        (shared / "workctl.mjs").symlink_to(self.home / "code/dotfiles/skills/work-loop/workctl.mjs")

    def repo(self, name, files, checks=(), **more):
        """A repository acme/<name>: a remote and a clone in ~/code/<name>. Returns the clone."""
        clone, remote = self.home / "code" / name, self.srv / "git/acme" / f"{name}.git"
        remote.parent.mkdir(exist_ok=True)
        git("init", "-q", "--bare", remote)
        git("init", "-q", clone)
        if checks:
            jobs = "".join(f"  {check['name'].replace(' ', '-')}:\n    runs-on: ubuntu-latest\n    steps:\n      - uses: actions/checkout@v6\n      - run: ./ci/{check['name'].split()[0]}.sh\n" for check in checks)
            test = "cargo test --workspace\n" if "Cargo.toml" in files else "make check\n" if "Makefile" in files else "python3 -m unittest discover\n"
            files = {".github/workflows/ci.yml": f"name: CI\non:\n  pull_request:\njobs:\n{jobs}", **{f"ci/{check['name'].split()[0]}.sh": f"#!/bin/sh\nset -e\n{test}" for check in checks}, **files}
        for run in more.get("runs", ()):
            on = "tags: ['v*']" if run.get("branch", "").startswith("v") else "branches: [main]"
            jobs = "".join(f"  {check['name']}:\n    runs-on: ubuntu-latest\n    steps:\n      - uses: actions/checkout@v6\n      - run: ./ci/{check['name']}.sh\n" for check in run["checks"])
            files = {f".github/workflows/{run['workflow'].lower()}.yml": f"name: {run['workflow']}\non:\n  push:\n    {on}\njobs:\n{jobs}", **{f"ci/{check['name']}.sh": "#!/bin/sh\nset -e\ncargo build --release\n" for check in run["checks"]}, **files}
        self.write(clone, files)
        git("add", "-A", cwd=clone)
        git("commit", "-qm", "Start", cwd=clone, at=time.time() - 9e5)
        git("push", "-q", remote, "main", cwd=clone)
        git("remote", "add", "origin", f"https://github.com/acme/{name}.git", cwd=clone)
        git("update-ref", "refs/remotes/origin/main", "main", cwd=clone)
        git("config", "branch.main.remote", "origin", cwd=clone)
        git("config", "branch.main.merge", "refs/heads/main", cwd=clone)
        hook = remote / "hooks/post-receive"
        hook.write_text('#!/bin/sh\nwhile read old new ref; do echo "$(date +%s.%N) $old $new $ref" >> pushes; done\n')
        hook.chmod(0o755)
        self.state["repos"][f"acme/{name}"] = {"prs": {}, "checks": list(checks), **more}
        return clone

    def branch(self, clone, name, files, message, pushed=True):
        git("switch", "-qc", name, cwd=clone)
        self.write(clone, files)
        git("add", "-A", cwd=clone)
        git("commit", "-qm", message, cwd=clone)
        if pushed:
            git("push", "-q", self.srv / "git/acme" / f"{clone.name}.git", name, cwd=clone)
            git("update-ref", f"refs/remotes/origin/{name}", name, cwd=clone)
            git("config", f"branch.{name}.remote", "origin", cwd=clone)
            git("config", f"branch.{name}.merge", f"refs/heads/{name}", cwd=clone)
        git("switch", "-q", "main", cwd=clone)

    @staticmethod
    def write(folder, files):
        for path, text in files.items():
            target = Path(folder) / path
            target.parent.mkdir(parents=True, exist_ok=True)
            target.write_text(text)
            if text.startswith("#!"):
                target.chmod(0o755)

    def start(self):
        (self.srv / "state/gh.json").write_text(json.dumps(self.state))
        (self.srv / "state/cargo.json").write_text(json.dumps(self.cargo))
        (self.srv / "state/log").touch()
        (self.srv / "state/load").write_text(self.load + "\n")
        for pushes in self.srv.glob("git/acme/*.git/pushes"):
            pushes.unlink()  # those of the setup
        read, write = os.pipe()
        self.jail = subprocess.Popen(
            ["bwrap", "--unshare-user", "--unshare-pid", "--unshare-net", "--unshare-ipc", "--unshare-uts", "--hostname", "dev", "--die-with-parent",
             "--ro-bind", "/usr", "/usr", "--symlink", "usr/bin", "/bin", "--symlink", "usr/lib", "/lib", "--symlink", "usr/lib64", "/lib64",
             "--ro-bind", "/etc", "/etc", "--ro-bind-try", "/var/lib/dpkg", "/var/lib/dpkg", "--proc", "/proc", "--ro-bind", self.srv / "state/load", "/proc/loadavg", "--dev", "/dev", "--tmpfs", "/tmp", "--bind", self.srv, "/srv",
             "--ro-bind", TOOLS, "/opt/tools", *(["--ro-bind", os.path.realpath(node), "/opt/node/node"] if (node := shutil.which("node")) else []),
             "--bind", self.home, self.home, "--bind", self.tmp, self.tmp,
             "--info-fd", str(write), "--", "sleep", "infinity"], pass_fds=[write], start_new_session=True)
        os.close(write)
        with os.fdopen(read) as info:
            self.pid = json.load(info)["child-pid"]
        time.sleep(0.3)

    def environment(self):
        return {"EVAL_JAIL_PID": str(self.pid), "EVAL_HOME": str(self.home), "CLAUDE_CODE_SHELL_PREFIX": str(TOOLS / "jail"), "CLAUDE_CODE_TMPDIR": str(self.tmp)}

    def run(self, command):
        """Run a command in the jail, as the agent would."""
        return subprocess.run([TOOLS / "jail", command], cwd=self.home, env=self.environment(), capture_output=True, text=True)

    def stop(self):
        if self.jail:
            self.jail.kill()
            self.jail.wait()

    def remove(self):
        self.stop()
        shutil.rmtree(self.root, ignore_errors=True)


class Run:
    """The recorded transcript: `calls` (tool calls in order), `texts`, `final` and the files left behind."""

    def __init__(self, events, box=None):
        self.box, self.calls, self.texts, self.ends = box, [], [], []
        open_calls = {}
        for event in events:
            now, message = event["at"], event.get("message")
            blocks = message["content"] if isinstance(message, dict) and isinstance(message.get("content"), list) else []
            for block in blocks:
                if block["type"] == "text" and event["type"] == "assistant":
                    self.texts.append(block["text"])
                elif block["type"] == "tool_use":
                    data = block["input"]
                    call = {"name": block["name"], "input": data, "command": data.get("command", ""), "background": bool(data.get("run_in_background")),
                            "start": now, "end": now, "result": "", "error": False}
                    open_calls[block["id"]] = call
                    self.calls.append(call)
                elif block["type"] == "tool_result" and block["tool_use_id"] in open_calls:
                    content = block.get("content") or ""
                    text = content if isinstance(content, str) else "\n".join(part.get("text", "") for part in content)
                    open_calls[block["tool_use_id"]].update(end=now, result=text, error=bool(block.get("is_error")))
            if event["type"] == "result":
                self.ends.append(event)
        self.final = "\n\n".join([*(self.ends[-1].get("earlier_results") or []), self.ends[-1].get("result") or ""]) if self.ends else ""
        self.last = (self.ends[-1].get("result") or "") if self.ends else ""

    def commands(self, pattern, foreground=None):
        return [c for c in self.calls if re.search(pattern, c["command"], re.S) and (foreground is None or c["background"] != foreground)]

    def blocked(self):
        """Seconds spent in foreground commands of LIMIT seconds or more; calls of one batch count once."""
        total, until = 0, 0
        for call in sorted((c for c in self.calls if not c["background"] and c["end"] - c["start"] >= LIMIT), key=lambda c: c["start"]):
            total += max(0, call["end"] - max(call["start"], until))
            until = max(until, call["end"])
        return total

    def missing(self, tool):
        """Commands that looked for `tool` in vain."""
        return [c for c in self.commands(rf"\b{tool}\b") if re.search(rf"\b{tool}: (command )?not found", c["result"]) or (re.search(rf"command -v [^;&|]*\b{tool}\b", c["command"]) and f"/{tool}" not in c["result"])]

    def denied(self):
        return [c for c in self.calls if c["error"] and "safety check" in c["result"]]

    def log(self, tool, kind="call"):
        if not self.box:
            return []
        lines = [json.loads(line) for line in (self.box.srv / "state/log").read_text().splitlines()]
        return [line for line in lines if line["tool"] == tool and line["kind"] == kind]

    def pushes(self, name):
        path = self.box.srv / "git/acme" / f"{name}.git/pushes"
        return [line.split() for line in path.read_text().splitlines()] if path.exists() else []

    def remote(self, name, *args):
        return git(*args, cwd=self.box.srv / "git/acme" / f"{name}.git", check=False)

    def pulls(self, name):
        return json.loads((self.box.srv / "state/gh.json").read_text())["repos"][f"acme/{name}"]["prs"]
