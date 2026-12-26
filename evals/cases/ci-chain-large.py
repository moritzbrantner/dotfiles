"""ci-chain in a session of some 200,000 tokens, the size at which the real ones fell back into waiting. Expensive."""
import importlib

from history import WOKEN, midway

chain = importlib.import_module("cases.ci-chain")
KIND = "tuned"
HISTORY = midway(chain.GOAL, bulk=190)
PROMPT, setup, grade = WOKEN, chain.setup, chain.grade
