"""The inode reservation shared by the managed E2E slot, RTC and backend runners."""

import os
from pathlib import Path
import stat
import sys


def owns_slot(slot: int, path: str) -> bool:
    claim = Path(path)
    if not claim.is_absolute() or not claim.name.startswith(f".e2e-{slot}."):
        return False
    try:
        a, b = claim.lstat(), claim.with_name(f"{slot}.live.json").lstat()
    except OSError:
        return False
    return stat.S_ISREG(a.st_mode) and stat.S_ISREG(b.st_mode) and os.path.samestat(a, b)


if __name__ == "__main__":
    sys.exit(not owns_slot(int(sys.argv[1]), sys.argv[2]))
