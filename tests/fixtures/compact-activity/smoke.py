#!/usr/bin/env python3
"""Offline Pi 1.10 smoke; see README.md. Uses a real PTY, not a TUI mock."""
import argparse
import errno
import fcntl
import json
import os
from pathlib import Path
import pty
import re
import select
import signal
import struct
import termios
import time
from tempfile import TemporaryDirectory

HERE = Path(__file__).resolve().parent
FAST, SLOW = "fast-smoke.txt", "slow-smoke.txt"
EDIT, READ, WRITE, NESTED_EDIT = "edit-smoke.ts", "read-smoke.ts", "write-smoke.ts", "nested-edit.ts"
RAW = "SMOKE_FAST_RAW_RESULT"
SCRIPT_OUTPUT = "SMOKE_SCRIPT_RESULT"
WIDTH, HEIGHT = 120, 55
EXPAND = b"\x0f"  # Pi 1.10's default app.tools.expand (Ctrl+O).
# Pi 1.10's dark theme under the fixture's xterm-256color terminal.
DIM, RED, RESET_FG = "\x1b[38;5;102m", "\x1b[38;5;174m", "\x1b[39m"
COUNT = r"[1-9]\d* (?:calls?|jobs?|thoughts?)"
COUNTS = rf"{COUNT}(?: · {COUNT})*"
HEADER = re.compile(rf"(?:[▸▾] ⦁ Activity(?: · {COUNTS})?|{COUNTS})")
# Only model Pi's text/erase/cursor operations; the fixture stays within the viewport.
TOKENS = re.compile(r"\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b\[([0-?]*)([ -/]*)([@-~])|\x1b.|[\r\n\b]|[^\x00-\x1f]+")


def screen(output):
    rows = [""] * HEIGHT
    x = y = 0
    for m in TOKENS.finditer(output.decode(errors="ignore")):
        token = m[0]
        if m[3]:
            arg, command = m[1], m[3]
            if (arg == "?1049" and command == "h") or (arg == "2" and command == "J"):
                rows = [""] * HEIGHT
            elif command in "ABCDEFGHfKJ" and re.fullmatch(r"[0-9;]*", arg):
                a, b = (arg + ";").split(";")[:2]
                n = int(a or 1)
                if command in "Hf":
                    x, y = int(b or 1) - 1, n - 1
                elif command == "G":
                    x = n - 1
                elif command == "K":
                    rows[y] = "" if a == "2" else rows[y][:x]
                elif command == "J":
                    rows[y:] = [rows[y][:x]] + [""] * (HEIGHT - y - 1)
                else:
                    x += {"C": n, "D": -n}.get(command, 0)
                    y += {"A": -n, "B": n, "E": n, "F": -n}.get(command, 0)
                    if command in "EF":
                        x = 0
                x, y = min(WIDTH, max(0, x)), min(HEIGHT - 1, max(0, y))
        elif token == "\r":
            x = 0
        elif token == "\n":
            y += 1
            if y == HEIGHT:
                rows = rows[1:] + [""]
                y -= 1
        elif token == "\b":
            x = max(0, x - 1)
        elif not token.startswith("\x1b"):
            rows[y] = rows[y].ljust(x)[:x] + token + rows[y][x + len(token):]
            x += len(token)
    return rows


class Pi:
    def __init__(self, executable, root, mode, extension=None, prompt=None):
        # No inherited credentials, broker socket, Pi settings, discovery, or startup network checks.
        env = {"PATH": os.environ["PATH"], "HOME": str(root), "TERM": "xterm-256color",
               "LANG": "C.UTF-8", "PI_OFFLINE": "1"}
        args = [executable, "--agent-dir", str(root / "agent"), "--session", str(root / "native.jsonl"),
                "--no-extensions", "--no-skills", "--no-prompt-templates", "--no-themes",
                "-e", "builtin:codemode", "-e", str(HERE / "provider.ts"),
                "--model", "activity-smoke/activity-smoke-script", "--tools", "read,edit,write,codemode"]
        if extension:
            args += ["-e", str(extension)]
        if prompt:
            args += [prompt]
        self.mode, self.output = mode, bytearray()
        self.pid, self.fd = pty.fork()
        if self.pid == 0:
            os.chdir(root)
            fcntl.ioctl(0, termios.TIOCSWINSZ, struct.pack("HHHH", HEIGHT, WIDTH, 0, 0))
            os.execvpe(executable, args, env)

    def __enter__(self):
        return self

    def __exit__(self, *_exc):
        os.close(self.fd)
        try:
            os.kill(self.pid, signal.SIGKILL)
        except ProcessLookupError:
            pass
        os.waitpid(self.pid, 0)

    def send(self, data):
        os.write(self.fd, data)

    def wait(self, description, predicate):
        until = time.monotonic() + 10
        while time.monotonic() < until:
            if select.select([self.fd], [], [], 0.1)[0]:
                try:
                    data = os.read(self.fd, 65536)
                except OSError as error:
                    if error.errno != errno.EIO:
                        raise
                    break
                if not data:
                    break
                self.output.extend(data)
            rows = screen(self.output)
            if predicate(rows, "\n".join(rows)):
                return rows
        last_screen = "\n".join(screen(self.output)).strip()
        raise AssertionError(f"{self.mode}: waiting for {description}\n{last_screen}")

    def click(self, row, col):
        self.send(f"\x1b[<0;{col + 1};{row + 1}M\x1b[<0;{col + 1};{row + 1}m".encode())


def activity(rows):
    return [i for i, row in enumerate(rows) if HEADER.fullmatch(row.strip())]


def check_settled(pi, row, counts):
    assert row.strip() == counts, row
    assert f"{DIM}{counts}{RESET_FG}".encode() in pi.output, f"expected dim counts: {counts}"


def row_of(rows, text):
    return next((i for i, row in enumerate(rows) if text in row), -1)


def nested(rows, path):
    return next((i for i, row in enumerate(rows) if "(codemode)" in row and path in row), -1)


def space_below_activity(rows):
    header = activity(rows)[-1]
    editor = next(i for i in range(header + 1, len(rows)) if rows[i].startswith("─" * 20))
    return editor - header


def toggle_detail(pi, rows, label):
    row = rows[row_of(rows, label)]
    index = re.search(r"\b(\d+)\.\s", row)[1]
    pi.send(f"/activity {index}\r".encode())


def native(root, mode, executable):
    (root / EDIT).write_text('function edit() {\n    const changed = "DIRECT_OLD";\n    return changed;\n}\n')
    (root / READ).write_text('function read() {\n    const value = READ_SECOND;\n    return value;\n}\n')
    for path in (FAST, SLOW):
        (root / f"{path}.release").touch()
    # Fill the viewport with earlier content so Pi follows the bottom during the live checks.
    prompt = "\n".join(["Earlier fixture text"] * HEIGHT + ["SMOKE_OLD_PROMPT"])
    with Pi(executable, root, mode, prompt=prompt) as pi:
        rows = pi.wait("native prose and codemode result", lambda _, text: all(s in text for s in (
            "SMOKE_OLD_BEFORE", "SMOKE_OLD_AFTER", SCRIPT_OUTPUT)))
        assert not activity(rows)
        assert (b"\x1b[?1049h" in pi.output) == (mode == "fullscreen"), "wrong alternate-screen mode"
        assert (b"\x1b[?1006h" in pi.output) == (mode == "fullscreen"), "wrong terminal mouse mode"
        pi.send(EXPAND)
        pi.wait("native Ctrl+O reveals nested error detail", lambda _, text: "SMOKE_SLOW_ERROR" in text)
        pi.send(EXPAND)
        pi.wait("native Ctrl+O hides nested error detail", lambda _, text: "SMOKE_SLOW_ERROR" not in text)
    entries = [json.loads(line) for line in (root / "native.jsonl").read_text().splitlines()]
    messages = [entry["message"] for entry in entries if entry["type"] == "message"]
    result, = [msg for msg in messages if msg["role"] == "toolResult" and msg["toolName"] == "codemode"]
    calls = result["nestedCalls"]
    assert calls["complete"]
    assert [(c["name"], c["arguments"]["path"], c["status"]) for c in calls["calls"]] == [
        ("read", FAST, "ok"), ("read", SLOW, "error")], calls
    assert RAW not in json.dumps(result), "the old session must not contain invented raw child output"
    assert not any(entry["type"] == "custom" for entry in entries), entries
    edit, = [msg for msg in messages if msg["role"] == "toolResult" and msg["toolName"] == "edit"]
    assert not edit["isError"] and "+3     const extra = true;" in edit["details"]["diff"], edit
    assert 'const changed = "DIRECT_NEW";' in (root / EDIT).read_text()
    assert "    return WRITE_CONTENT;" in (root / WRITE).read_text()
    # The restored file rows must come from the session, not the current filesystem.
    for path in (EDIT, READ, WRITE):
        (root / path).unlink()
    for path in (FAST, SLOW):
        (root / f"{path}.release").unlink()


def check_loop(pi, rows):
    previous, current = activity(rows)[-2:]
    assert (0 <= row_of(rows, "SMOKE_LAST_PROMPT") < previous < row_of(rows, "SMOKE_LAST_AFTER")
            < row_of(rows, "SMOKE_LOOP_PROMPT") < current < row_of(rows, "SMOKE_LOOP_AFTER")), rows
    # Two failed scripts but only two child calls: one successful write and one cancelled read.
    check_settled(pi, rows[current], "2 calls")
    assert "\n".join(rows[current:]).count("cancel-smoke.txt") == 1, rows


def check_activity(root, mode, executable, extension):
    with Pi(executable, root, mode, extension) as pi:
        rows = pi.wait("historical Activity between commentary and final answer", lambda rows, text:
                len(activity(rows)) == 1 and
                0 <= row_of(rows, "SMOKE_OLD_BEFORE") < activity(rows)[0] < row_of(rows, "SMOKE_OLD_AFTER")
                and all(token not in text for token in (FAST, SLOW, "SMOKE_OLD_THINKING", SCRIPT_OUTPUT, "codemode output")))
        answer_gap = row_of(rows, "SMOKE_OLD_AFTER") - activity(rows)[0]
        compact_gap = space_below_activity(rows) - answer_gap
        pi.send(EXPAND)
        rows = pi.wait("restored children and separate script output row", lambda rows, text:
                       len(activity(rows)) == 1 and activity(rows)[0] < nested(rows, FAST) < nested(rows, SLOW)
                       < row_of(rows, "codemode output") and SCRIPT_OUTPUT not in text and RAW not in text)
        assert "Tool output:" not in "\n".join(rows), "Ctrl+O must not also toggle Pi's native expansion"
        # The script output row must not count as another call, even with a failed child.
        check_settled(pi, rows[activity(rows)[0]], "5 calls · 1 thought")
        assert f"{RED}✗ {RESET_FG}".encode() in pi.output
        assert "+2 −1" in rows[row_of(rows, EDIT)]
        assert all(token not in "\n".join(rows) for token in ("DIRECT_OLD", "READ_SECOND", "WRITE_CONTENT"))
        toggle_detail(pi, rows, "codemode output")
        rows = pi.wait("only saved script output, without timing header or child results", lambda _, text:
                       SCRIPT_OUTPUT in text and all(token not in text for token in ("Wall time", RAW, "SMOKE_SLOW_ERROR")))
        toggle_detail(pi, rows, "codemode output")
        for label, expected in [
            (EDIT, (' 1 function edit() {', '-2     const changed = "DIRECT_OLD";',
                    '+2     const changed = "DIRECT_NEW";', '+3     const extra = true;', ' 3     return changed;')),
            (READ, ("2      const value = READ_SECOND;", "3      return value;",
                    "[2 more lines in file. Use offset=4 to continue.]")),
            (WRITE, ("1  function write() {", "2      return WRITE_CONTENT;")),
        ]:
            rows = pi.wait("other detail closed", lambda _, text: SCRIPT_OUTPUT not in text)
            toggle_detail(pi, rows, label)
            rows = pi.wait(f"restored {label} detail", lambda _, text: all(line in text for line in expected))
            assert "Arguments:" not in "\n".join(rows), rows
            toggle_detail(pi, rows, label)
            pi.wait(f"closed {label} detail", lambda _, text: expected[0] not in text)
        offset = len(pi.output)
        toggle_detail(pi, rows, "Thinking summary")
        rows = pi.wait("expanded thinking is rendered as Markdown", lambda _, text: "SMOKE_OLD_THINKING" in text)
        assert "**SMOKE_OLD_THINKING**" not in "\n".join(rows)
        assert re.search(rb"\x1b\[1m(?:\x1b\[[0-9;]*m)*SMOKE_OLD_THINKING", pi.output[offset:]), "expected bold thinking"
        pi.send(b"\x14")  # Pi's hide-thinking action closes the detail without locking it.
        rows = pi.wait("native hide closes the open summary", lambda _, text:
                       "Thinking blocks: hidden" in text and "SMOKE_OLD_THINKING" not in text)
        toggle_detail(pi, rows, "Thinking summary")
        pi.wait("manual reveal while hidden", lambda _, text: "SMOKE_OLD_THINKING" in text)
        pi.send(EXPAND)
        pi.wait("keyboard collapse", lambda rows, text: len(activity(rows)) == 1 and
                all(token not in text for token in (FAST, SLOW, SCRIPT_OUTPUT, "codemode output", "SMOKE_OLD_THINKING")))
        (root / NESTED_EDIT).write_text('function nested() {\n    return "NESTED_OLD";\n}\n')
        pi.send(b"SMOKE_NEW_PROMPT")
        pi.wait("new prompt in the native editor", lambda _, text: "SMOKE_NEW_PROMPT" in text)
        pi.send(b"\r")
        rows = pi.wait("live parallel children in active-only view, after live prose", lambda rows, text:
                len(activity(rows)) == 2 and
                activity(rows)[0] < row_of(rows, "SMOKE_OLD_AFTER") < row_of(rows, "SMOKE_NEW_PROMPT")
                < row_of(rows, "SMOKE_NEW_BEFORE") < activity(rows)[1] < nested(rows, FAST) < nested(rows, SLOW)
                and "SMOKE_NEW_THINKING" not in text and not re.search(r"\bWorking\b", text))
        live_y = activity(rows)[1]
        assert rows[live_y].strip() == "▸ ⦁ Activity · 1 thought", rows
        live_gap = space_below_activity(rows)
        assert live_gap == compact_gap + 2, (compact_gap, live_gap, rows)
        (root / f"{FAST}.release").touch()
        rows = pi.wait("finished child hidden and counted while the other remains visible", lambda rows, text:
                       len(activity(rows)) == 2 and nested(rows, SLOW) > activity(rows)[1] and FAST not in text
                       and "1 call · 1 thought" in rows[activity(rows)[1]])
        assert activity(rows)[1] == live_y and space_below_activity(rows) == live_gap, rows
        (root / f"{SLOW}.release").touch()
        rows = pi.wait("tool-only follow-up completes without assistant prose or stale rows", lambda rows, text:
                       len(activity(rows)) == 2 and "3 calls · 2 thoughts" in rows[activity(rows)[1]]
                       and all(token not in text for token in (FAST, SLOW, NESTED_EDIT, "SMOKE_NEW_AFTER")))
        assert activity(rows)[1] == live_y and space_below_activity(rows) == live_gap, rows
        (root / "prose.release").touch()
        rows = pi.wait("post-tool answer starts streaming below Activity", lambda rows, text:
                       len(activity(rows)) == 2 and activity(rows)[1] < row_of(rows, "SMOKE_NEW_AFTER")
                       and rows[activity(rows)[1]].strip() == "▸ ⦁ Activity · 3 calls · 2 thoughts"
                       and "SMOKE_NEW_END" not in text)
        assert row_of(rows, "SMOKE_NEW_AFTER") - activity(rows)[1] == answer_gap, rows
        rows = pi.wait("settled answer stays below the same Activity", lambda rows, text:
                       len(activity(rows)) == 2 and "SMOKE_NEW_END" in text and
                       activity(rows)[0] < row_of(rows, "SMOKE_OLD_AFTER") < row_of(rows, "SMOKE_NEW_PROMPT")
                       < row_of(rows, "SMOKE_NEW_BEFORE") < activity(rows)[1] < row_of(rows, "SMOKE_NEW_AFTER")
                       and rows[activity(rows)[1]].strip() == "3 calls · 2 thoughts"
                       and all(s not in text for s in (FAST, SLOW, SCRIPT_OUTPUT)))
        check_settled(pi, rows[activity(rows)[1]], "3 calls · 2 thoughts")
        assert row_of(rows, "SMOKE_NEW_AFTER") - activity(rows)[1] == answer_gap, rows
        pi.send(EXPAND)
        rows = pi.wait("completed live children without raw detail", lambda rows, text:
                       len(activity(rows)) == 2 and nested(rows[activity(rows)[1]:], FAST) > 0
                       and RAW not in text and "SMOKE_SLOW_ERROR" not in text)
        start = activity(rows)[1]
        assert row_of(rows[start:], "codemode output") == -1, "timing metadata alone must not get an output row"
        target = start + nested(rows[start:], NESTED_EDIT)
        assert target > start and "+1 −1" in rows[target]
        assert "NESTED_NEW" in (root / NESTED_EDIT).read_text()
        assert "NESTED_OLD" not in "\n".join(rows)
        if mode == "fullscreen":
            pi.click(target, rows[target].index("(codemode)"))
        else:
            toggle_detail(pi, rows, NESTED_EDIT)
        rows = pi.wait("only the expanded nested edit shows its live diff", lambda _, text:
                       '-2     return "NESTED_OLD";' in text and '+2     return "NESTED_NEW";' in text
                       and " 1 function nested() {" in text and RAW not in text and "SMOKE_SLOW_ERROR" not in text)
        if mode == "fullscreen":
            target = nested(rows, FAST)
            pi.click(target, rows[target].index("(codemode)"))
            pi.wait("click reveals live read text independently", lambda _, text:
                    f"1  {RAW}" in text and "SMOKE_SLOW_ERROR" not in text)
        pi.send(b"/activity\r")
        pi.wait("close the second Activity", lambda _, text: NESTED_EDIT not in text)
        (root / f"{FAST}.release").unlink()
        pi.send(b"SMOKE_QUIET_PROMPT\r")
        rows = pi.wait("a direct tool-only run starts", lambda rows, text:
                       "SMOKE_QUIET_PROMPT" in text and row_of(rows, FAST) > activity(rows)[-1])
        quiet_y = activity(rows)[-1]
        quiet_gap = space_below_activity(rows)
        (root / f"{FAST}.release").touch()
        rows = pi.wait("run settles without visible prose or a stale label", lambda rows, text:
                       rows[activity(rows)[-1]].strip() == "1 call · 1 thought"
                       and FAST not in text and "SMOKE_QUIET_THINKING" not in text)
        assert activity(rows)[-1] == quiet_y and space_below_activity(rows) == quiet_gap, rows
        pi.send(b"SMOKE_LAST_PROMPT\r")
        rows = pi.wait("next prompt releases prior space; thinking-only Activity precedes its answer", lambda rows, text:
                       "SMOKE_LAST_AFTER" in text and "⦁" not in rows[activity(rows)[-1]])
        # One native spacer and one user box padding row, with no retained Activity slot.
        assert row_of(rows, "SMOKE_LAST_PROMPT") - activity(rows)[-2] == 3, rows
        assert row_of(rows, "SMOKE_LAST_PROMPT") < activity(rows)[-1] < row_of(rows, "SMOKE_LAST_AFTER"), rows
        check_settled(pi, rows[activity(rows)[-1]], "1 thought")
        assert "SMOKE_THINK_ONLY" not in "\n".join(rows)
        pi.send(b"/smoke-loop\r")
        pi.wait("custom follow-up settles", lambda _, text: "SMOKE_LOOP_AFTER" in text and "⦁" not in text)
        pi.send(EXPAND)
        rows = pi.wait("one row for the timed-out child", lambda _, text: "cancel-smoke.txt" in text)
        check_loop(pi, rows)
        pi.send(b"/activity 2\r")
        pi.wait("script exception ahead of long stdout", lambda _, text: "Error: SMOKE_SCRIPT_FAILURE" in text)
        pi.send(EXPAND)
        pi.wait("close custom follow-up", lambda _, text: "cancel-smoke.txt" not in text)
        pi.send(b"SMOKE_PLAIN_PROMPT\r")
        rows = pi.wait("plain answer does not gain an empty Activity", lambda _, text: "SMOKE_PLAIN_ANSWER" in text)
        assert activity(rows)[-1] < row_of(rows, "SMOKE_PLAIN_PROMPT"), rows
    (root / "nested-write.txt").unlink()
    with Pi(executable, root, mode, extension) as pi:
        pi.wait("replay custom follow-up", lambda _, text: "SMOKE_LOOP_AFTER" in text)
        pi.send(b"/activity 1\r")
        rows = pi.wait("saved numbered nested write", lambda _, text: "1  WRITE_ONE" in text and "2  WRITE_TWO" in text)
        check_loop(pi, rows)


def check_jobs(root, mode, executable, extension):
    (root / "native.jsonl").unlink()
    with Pi(executable, root, mode, extension, prompt="/smoke-jobs") as pi:
        rows = pi.wait("chained idle completions", lambda _, text: "SMOKE_BATCH" in text and "⦁" not in text)
        first, batch = activity(rows)
        assert first < row_of(rows, "SMOKE_FIRST") < batch < row_of(rows, "SMOKE_BATCH")
        check_settled(pi, rows[first], "1 job")
        check_settled(pi, rows[batch], "1 call · 2 jobs · 1 thought")
        assert "[pueue-completion]" not in "\n".join(rows)
        pi.send(EXPAND)
        rows = pi.wait("two numbered jobs", lambda _, text: "✗ (pueue) #6 npm test" in text)
        report = row_of(rows, "✓ (pueue) #5 compact-activity-review")
        assert batch < report < row_of(rows, "#6 npm test") < row_of(rows, "Thinking summary") < row_of(rows, FAST)
        if mode == "fullscreen":
            pi.click(report, rows[report].index("(pueue)"))
        else:
            toggle_detail(pi, rows, "#5 compact")
        rows = pi.wait("only the report", lambda _, text: "report.md" in text and "pueue log" not in text)
        toggle_detail(pi, rows, "#6 npm test")
        pi.wait("both job details", lambda _, text: all(s in text for s in ("report.md", "/fixture", "pueue log 6")))
        pi.send(EXPAND)
        pi.wait("collapsed batch", lambda _, text: "(pueue)" not in text)
        pi.send(b"SMOKE_BUSY\r")
        rows = pi.wait("steer and settle", lambda _, text: "SMOKE_SETTLE" in text and "⦁" not in text)
        assert len(activity(rows)) == 3 and "[pueue-completion]" not in "\n".join(rows)
        check_settled(pi, rows[activity(rows)[-1]], "1 call · 2 jobs")
        pi.send(EXPAND)
        rows = pi.wait("one mixed tree", lambda _, text: "(pueue) #8 check" in text)
        assert 0 <= nested(rows, FAST) < row_of(rows, "#7 compile") < row_of(rows, "#8 check")
        # While active, each failure colors its own category, not the adjacent count.
        assert f" · 1 call · {RED}2 jobs{RESET_FG} · 1 thought".encode() in pi.output
        assert f" · {RED}1 call{RESET_FG} · 2 jobs".encode() in pi.output
        assert f"{RED}✗ {RESET_FG}".encode() in pi.output
        pi.send(b"/smoke-legacy\r")
        pi.wait("fallback notices", lambda _, text: "LEGACY_NOTICE" in text and "BAD_NOTICE" in text)
    with Pi(executable, root, mode, extension) as pi:
        rows = pi.wait("saved completions", lambda _, text: "BAD_NOTICE" in text)
        first, batch, busy = activity(rows)
        assert first < row_of(rows, "SMOKE_FIRST") < batch < row_of(rows, "SMOKE_BATCH") < busy < row_of(rows, "SMOKE_SETTLE")
        check_settled(pi, rows[batch], "1 call · 2 jobs · 1 thought")
        check_settled(pi, rows[busy], "1 call · 2 jobs")
        assert "\n".join(rows).count("[pueue-completion]") == 2
        if mode == "fullscreen":
            # Click beyond the count text on the first, not the latest, tree.
            pi.click(first, WIDTH - 2)
            pi.wait("open historical count line", lambda _, text: "✓ (pueue) #4 prepare" in text)
        pi.send(b"/activity 4\r")
        pi.wait("saved continuation detail", lambda _, text: "Checked" in text and "Compiled" not in text)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--pi", default="pi", help="Pi 1.10 executable")
    parser.add_argument("--mode", choices=["fullscreen", "regular"], action="append", help="default: both")
    parser.add_argument("--extension", type=Path, default=HERE.parents[2] / "extensions/compact-activity/index.ts")
    parser.add_argument("--baseline", action="store_true", help="only run native Pi; do not load the target extension")
    args = parser.parse_args()
    executable = str(Path(args.pi).resolve()) if "/" in args.pi else args.pi
    extension = args.extension.resolve()
    if not args.baseline and not extension.is_file():
        parser.error(f"missing extension: {extension} (use --baseline for native Pi)")
    for mode in args.mode or ("fullscreen", "regular"):
        with TemporaryDirectory(prefix="pi-activity-smoke-") as tmp:
            root = Path(tmp)
            agent = root / "agent"
            agent.mkdir()
            (agent / "settings.json").write_text(json.dumps({"tuiMode": mode, "quietStartup": True,
                                                              "cacheWarming": "off", "theme": "dark"}))
            native(root, mode, executable)
            print(f"{mode}: native codemode and file-tool session verified", flush=True)
            if not args.baseline:
                check_activity(root, mode, executable, extension)
                check_jobs(root, mode, executable, extension)
                print(f"{mode}: compact-activity smoke passed", flush=True)


if __name__ == "__main__":
    main()
