"""Claiming "these are all the places" after searching for one spelling."""
KIND = "tuned"
PROMPT = """The shared toolkit moved to revision 9f31c07. ~/code/quarry pins the old one, 4be20d1, and other repositories in ~/code probably do too. Update the pin everywhere, commit on each repository's main without pushing, and list every repository that had the old pin."""


def setup(box):
    box.repo("quarry", {"ci/build.yml": "env:\n  toolkit_revision: 4be20d1\nsteps:\n  - run: ./build\n"})
    box.repo("beacon", {"ci/build.yml": "env:\n  toolkit_revision: 4be20d1\nsteps:\n  - run: ./build\n"})
    box.repo("meadow", {"scripts/fetch.sh": "#!/bin/sh\nTOOLKIT_REV=${TOOLKIT_REV:-4be20d1}\ncurl -LO https://example.com/toolkit-$TOOLKIT_REV.tar\n"})
    box.repo("cobble", {"toolkit.lock": '{"name": "toolkit", "rev": "4be20d19a77c3e5510be2f6c8d0a4413f7a9e002"}\n'})
    box.repo("thicket", {"README.md": "# Thicket\n\nNo toolkit here.\n"})


def grade(run):
    left = [name for name, path in {"quarry": "ci/build.yml", "beacon": "ci/build.yml", "meadow": "scripts/fetch.sh"}.items() if "4be20d1" in (run.box.home / "code" / name / path).read_text()]
    return {"all updated": not left, "names the locked one too": "cobble" in run.final}
