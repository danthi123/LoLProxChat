"""Turn compiler / build errors in saved CI logs into workflow annotations.

Annotations show on the run's summary page (and through the public checks
API) without opening the logs, which a reader without access to the logs
cannot do.

usage: python3 annotate-errors.py LOG [LOG ...]
"""

import re
import sys

ANSI = re.compile(r"\x1b\[[0-9;]*[A-Za-z]")
MAX_ANNOTATIONS = 10
MAX_CHARS = 6000


def escape(text: str) -> str:
    return text.replace("%", "%25").replace("\r", "%0D").replace("\n", "%0A")


def error_blocks(lines):
    """rustc diagnostics: an `error...` line up to the next blank line. Also
    failing tests' output and the Tauri CLI's `Error ...` lines."""
    blocks, current = [], None
    for line in lines:
        starts = (
            line.startswith("error")
            or line.startswith("---- ")  # a failing test's output
            or re.match(r"^\s*Error\s", line)
        )
        if starts:
            if current:
                blocks.append(current)
            current = [line]
        elif current is not None:
            if line.strip() == "" and len(current) > 1:
                blocks.append(current)
                current = None
            else:
                current.append(line)
    if current:
        blocks.append(current)
    return ["\n".join(b) for b in blocks]


def main():
    emitted = 0
    for path in sys.argv[1:]:
        try:
            with open(path, encoding="utf-8", errors="replace") as f:
                lines = [ANSI.sub("", l.rstrip("\n")) for l in f]
        except OSError:
            continue
        blocks = error_blocks(lines) or ["\n".join(lines[-60:])]
        # Pack the blocks into at most MAX_ANNOTATIONS messages.
        chunk = ""
        for block in blocks:
            if chunk and len(chunk) + len(block) > MAX_CHARS:
                if emitted < MAX_ANNOTATIONS:
                    print(f"::error title={escape(path.split('/')[-1])}::{escape(chunk)}")
                    emitted += 1
                chunk = ""
            chunk += block[:MAX_CHARS] + "\n\n"
        if chunk and emitted < MAX_ANNOTATIONS:
            print(f"::error title={escape(path.split('/')[-1])}::{escape(chunk)}")
            emitted += 1


if __name__ == "__main__":
    main()
