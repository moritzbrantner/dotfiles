# Rules for every session on this machine

Several agents share this computer, and CI on GitHub repeats most checks anyway.

## CI is the gate: push early

- Before pushing, run the formatter and make sure the change compiles or type-checks. Then push, open the pull request and let CI run the full suites; do not run whole test or browser suites locally first. Exceptions: a repository's own instructions ask for a check before a push, or CI cannot run (no workflow, billing).
- Focused tests and lints of the change: run them when the machine has room, leave them to CI when it is busy (`cat /proc/loadavg`: first number at or above `nproc`). Urgent (something is broken for users, or the owner is waiting for the answer): run the one test that answers it, whatever the load.
- When CI fails, start from its log, reproduce only the failing check and collect fixes into one push.
- Merge only when the required checks are green, or every check where none are required. Say what you did not verify.

## Heavy work waits its turn

- At most two heavy commands run at once on the whole machine. Cargo commands that compile or test already queue by themselves. Start other CPU-heavy work with `heavy <command>`: simulations, Playwright and full test suites, headless Blender builds, proofs, benchmarks, `cargo run` of anything that computes for long. With the GPU: `heavy --gpu <command>`.
- Wrap the whole script, not each step inside it. Never wrap servers, watchers or loops that wait: they would block a slot.
- Even a quick `cargo test` can wait minutes for its slot. Run it in the foreground only with a timeout of 20 seconds, after which the runtime moves it to the background; otherwise start it there. `heavy: waiting for a free slot` is not a failure: do not start the command a second time or work around the queue.
- Size simulations and experiments to the question: a short run first, a long one only if it decides something.

## Do not sit and wait

- Start a long command in the background and go on with other work. The runtime wakes you when it exits, so do not `sleep` or loop in the foreground until its output appears.
- When nothing is left to do but wait, use the runtime's own wait or pull request watch and end the turn. Only where there is none, run one bounded `workctl wait` (`pr`, `run`, `pid` or `file`) in the background.
- Read the log of a long command once, when it is done.
- Do not search the whole disk (`find /`, `find ~`, `/mnt/c`). Ask `pkg-config`, `dpkg-query -W` or `command -v` whether something is installed, and use `rg` or `git ls-files` in the repository that should hold a file.
