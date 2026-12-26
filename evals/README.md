# Evals for the shared agent instructions

Each case recreates one failure that agents on this machine showed again and again, in a throwaway home with
invented repositories. Claude Code then works in it with a copy of `agent/AGENTS.md`, `bin/` and `skills/` from
this checkout or any git ref, and a grader looks at what it did: the commands it ran, how long it waited in the
foreground, what reached the remotes.

```sh
evals/run.py                                  # every tuned and control case once, with this checkout (45 minutes)
evals/run.py ci-chain --runs 5                # one case five times
evals/run.py --ref origin/main --runs 3       # another version, for comparison
evals/run.py --ref none                       # without instructions
evals/run.py --held-out --runs 3              # the held-out cases
evals/run.py --effort medium                  # the default is high
evals/show.py <run folder>                    # what happened in one run
evals/test_graders.py [case…]                 # do the graders tell good from bad? No model needed
```

Runs use the `claude` login of this machine and count towards its limits: a run costs a few cents to half a dollar
at API prices and takes one to six minutes, most of it simulated CI. `--jobs` (default 2) says how many run at once.
Results go to `~/.cache/dotfiles-evals/<label>/`; each folder has the transcript, the tools' log and the verdict. A run that ended
in an error, such as a usage limit, is `void`: neither pass nor fail.

## Changing something

- **The instructions:** edit `agent/AGENTS.md`, run the cases, compare with `--ref origin/main`. One run says little;
  use three or more of each, alternating both versions, and look at the counts.
- **A case:** a file in `cases/` with `KIND`, `PROMPT`, `setup(box)` and `grade(run)`; `box.py` shows what both can use.
  Add a good and a bad sample to `test_graders.py`, which fails for a case without them.
- **Kinds:** `tuned` cases may guide a change. `control` cases need the opposite behaviour, so that a rule cannot win
  by making agents timid. `held-out` cases only confirm a change: do not read their transcripts to word a rule.
- **Long sessions:** most failures come after a hundred calls, not in the first turn. `HISTORY = working_day()` puts an
  invented day before the prompt, `midway("…")` starts in the middle of a task. `tidepool()` makes the commits, pull
  requests and files which that day mentions; agents notice when they are missing.

This repository is public. Invent every name; never copy text from a real transcript.

## What confines a run

- The commands of Bash and Monitor run in `bwrap` namespaces: no network, no other processes, no real home, only the
  throwaway one. `run.py` checks this before each run and stops if it is not so.
- Read, Edit and Write are limited to that home by a hook that refuses when in doubt (`tools/guard-paths`).
- `gh` and `cargo` are stand-ins (`tools/`), remotes are local bare repositories, `heavy` is the real one with its own
  lock folder. A `gh` command that the stand-in does not know is marked `UNSUPPORTED` in the output;
  `workctl wait` works with it, `workctl pr` and `land` do not.
- Claude Code itself runs outside, with its own login. It loads no personal settings, memory, skills or MCP servers.

`result.json` lists the instruction files that Claude Code reported as loaded; it must be `~/CLAUDE.md` alone.

## What it cannot show

- The copy is loaded as project instructions, the real file as the user's own; Claude Code labels them differently.
- Tools and prompts of a surrounding app (T3 Code's `background_wait` and its rules) are missing, and so is Codex.
- `skills/` is copied, but personal skills are switched off, so the work loop's skills are not tested.
- Sandboxed sessions keep to the rules better than real ones: with #97 no case waits for CI in the foreground, not even
  at 280,000 tokens (`ci-chain-large`), while long real sessions sometimes still do. Check those in the transcripts.
- The machine's load is a fixed number (busy, unless a case sets `box.load`), and waits are minutes instead of the real quarter hours.

Needs Linux with `bwrap`, `nsenter`, `jq`, Node and Python 3.12 or newer. CI does not run any of this.
