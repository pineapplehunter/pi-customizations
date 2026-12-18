# Compact Activity offline smoke

Run from the repository root with Pi 1.10.0 and Python 3 on a POSIX host with PTYs. No GUI or Python packages needed.

```sh
# Exercise stock Pi in both modes and validate the saved session:
python3 tests/fixtures/compact-activity/smoke.py --baseline

# Generate that same native session, then resume and test the extension (both modes):
python3 tests/fixtures/compact-activity/smoke.py
```

Use `--mode fullscreen` or `--mode regular` to run just one mode, `--pi /path/to/pi` for a different Pi binary, and `--extension /path/to/index.ts` for a different checkout. The fixture uses temporary HOME/config/session paths, `PI_OFFLINE=1`, no discovery, and Pi's in-process `fauxProvider`. The native read, write, edit, and Codemode tools run on disposable files; two fixture reads are gated to check parallel Activity rendering.

The native leg verifies mouse/alternate-screen mode, prose, Ctrl+O, and
saved Codemode results. The extension leg checks keyboard expansion on resume
and separate script/child detail rows, with no output row for timing metadata
alone. It checks that one Activity sits between pre-tool commentary and the
answer, with the active header during streaming and only dim counts after
settlement and on replay. Thinking without tools gets a tree before the
answer; a plain answer gets no empty tree. A provider's `**bold**` summary
displays in bold without literal markers. In fullscreen it clicks live child
rows and a historical count line to expand them. Ctrl+O must not also expand
Pi's native output. Hiding thinking closes open summary details without
preventing an explicit reveal.

A custom `loop-prompt` starts a separate tree, live and on replay. Its scripts
exercise a restored nested write, an exception after long stdout, and a timed-out
read that must appear only once.

The transcript fills the viewport to exercise bottom-following in both modes.
The Activity header stays at the same screen row while two gated children
finish and a tool-only follow-up completes. Completed labels disappear and
counts update immediately. Visible prose clears the gap. A later tool-only run
settles with its gap intact until the next prompt moves that tree into history.

The fixture verifies a live nested edit in both modes and resumes a native session after deleting the directly edited/read/written files. It checks the stored edit's context, old-file numbers for removals and unchanged lines, new-file numbers for additions, and the row's change counts. It also checks read offset numbering and an unnumbered continuation notice, and write content from the saved arguments.

A fresh session uses scripted Pueue notices (no daemon required) to exercise
idle triggers, steering and before-settle continuation in Pi. It checks saved
grouping, batch order, independent detail expansion, native fallback for old
or malformed notices, and unchanged model text. It checks that failed
categories are red only while active, and failed entries keep their red `✗`
when opened.

This does not exercise terminal-owned regular-mode scrollback, retries/abort,
theme or width changes, or detached extensions.
