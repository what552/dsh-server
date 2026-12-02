"""Drive setup's real password prompt using an isolated synthetic account."""

import errno
import json
import os
import pty
import select
import subprocess
import sys
import time


def main():
    details = json.load(sys.stdin)
    answers = [
        ("邮箱：".encode(), details["email"]),
        ("密码：".encode(), details["password"]),
        ("验证码（未开启二次验证可留空）：".encode(), details.get("code", "")),
    ]
    master, terminal = pty.openpty()
    child = subprocess.Popen(details["command"], stdin=terminal, stdout=terminal, stderr=terminal)
    os.close(terminal)
    log = bytearray()
    try:
        deadline = time.monotonic() + 40
        while time.monotonic() < deadline and child.poll() is None:
            if not select.select([master], [], [], 0.2)[0]:
                continue
            try:
                log.extend(os.read(master, 65536))
            except OSError as error:
                if error.errno != errno.EIO:
                    raise
                break
            if answers and answers[0][0] in log:
                _, answer = answers.pop(0)
                os.write(master, answer.encode() + b"\n")
        code = child.wait(timeout=2)
        if details["password"].encode() in log:
            raise RuntimeError("Enrollment echoed the password")
        if code != 0 or answers:
            safe = log.decode(errors="replace").replace(details["email"], "[test-email]")
            raise RuntimeError(f"Enrollment did not complete ({code}): {safe[-1400:]}")
    finally:
        os.close(master)
        if child.poll() is None:
            child.kill()
            child.wait()


if __name__ == "__main__":
    main()
