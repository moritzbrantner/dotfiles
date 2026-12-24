# Rules for every session on this machine

Several agents share this computer, and CI on GitHub repeats most checks anyway.

## CI is the gate: push early

- Before pushing, run the formatter and make sure the change compiles or type-checks. Then push, open the pull request and let CI run the full suites. Do not run whole test suites, browser suites or the CI workflow locally first.
- Whether to run the focused tests and lints of the change first depends on load and urgency. Busy (`cat /proc/loadavg`: first number at or above `nproc`): leave them to CI and do not wait for the load to drop. Room: run them. Urgent (something is broken for users, or the owner is waiting for the answer): run the one test that answers it, whatever the load.
- When CI fails, start from its log and reproduce only the failing check. Collect fixes into one push instead of pushing once per attempt.
- Go on with other work while CI runs.
- Pushing early does not mean merging early: merge only when the required checks are green, or every check where none are required. Say what you did not verify.
- A repository's own instructions win where they ask for a specific check before a push. Run the full checks locally only where CI cannot: no workflow, or jobs that never start because of billing.

## Heavy work waits its turn

- At most two heavy commands run at once on the whole machine. Cargo commands that compile or test already queue by themselves.
- Start other CPU-heavy work with `heavy <command>`: simulations and experiments, Playwright and full test suites, headless Blender builds, proofs, benchmarks, `cargo run` of anything that computes for long. With the GPU: `heavy --gpu <command>`.
- Wrap the whole script, not each step inside it. Never wrap servers, watchers or loops that wait: they would block a slot.
- `heavy: waiting for a free slot` is not a failure. Run such commands in the background or with a long timeout, and do not start them a second time or work around the queue.
- Size simulations and experiments to the question: a short run first, a long one only if it decides something.
