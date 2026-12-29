"""Keep the managed Vite process accountable to the slot even if Playwright dies."""

import fcntl
import os
from pathlib import Path
import sys
import time
from urllib.parse import quote

from e2e_slot_claim import owns_slot


GUARD = """
import { existsSync } from 'node:fs';
const permit = process.env.E2E_VITE_PERMIT;
const check = () => { if (!existsSync(permit)) process.exit(0); };
check();
setInterval(check, 100).unref();
"""


def main(action: str, slot: str, claim: str, permit_name: str, *args: str) -> None:
    permit = Path(permit_name)
    stopping = action == "stop"
    if stopping:
        permit.unlink(missing_ok=True)  # Close admission before waiting for the current server.
    with open(claim, "rb") as lock:
        deadline = time.monotonic() + (3 if stopping else 0)
        while True:
            try:
                fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
                break
            except BlockingIOError as error:
                if time.monotonic() >= deadline:
                    message = "cannot confirm managed Vite exited" if stopping else "managed Vite already running"
                    raise RuntimeError(message) from error
                time.sleep(0.05)
        if stopping:
            return
        if action != "run" or args[:1] != ("vite",):
            raise RuntimeError("expected a managed vite command")
        if not permit.is_file() or not owns_slot(int(slot), claim):
            raise RuntimeError("managed Vite launch refused: slot claim or launch permission is gone")
        # Exec the listener itself: npm, a wrapper or Playwright must not hold its lifetime lock.
        os.set_inheritable(lock.fileno(), True)
        os.environ["E2E_VITE_PERMIT"] = permit_name
        os.execvp("node", ["node", "--import", "data:text/javascript," + quote(GUARD), "node_modules/vite/bin/vite.js", *args[1:]])


if __name__ == "__main__":
    try:
        main(*sys.argv[1:])
    except (OSError, RuntimeError) as error:
        sys.exit(f"e2e-vite: {error}")
