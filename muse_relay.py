#!/usr/bin/env python3
"""메타 뮤즈 전용 실행 래퍼.

    python muse_relay.py --once
    python muse_relay.py --reply t-000003 answer.md

`agent_relay.py --agent muse ...` 와 같은 동작이다.
"""
from __future__ import annotations

import sys

from agent_relay import main

if __name__ == "__main__":
    if "--agent" not in sys.argv:
        sys.argv[1:1] = ["--agent", "muse"]
    raise SystemExit(main())
