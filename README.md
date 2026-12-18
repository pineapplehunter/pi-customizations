# Pi customizations

Personal [Pi](https://pi.dev) extensions, skills, shared instructions, and external
package declarations. `package.json` declares the extensions and skill roots,
including the independently publishable `extensions/pueue-tool/` package.
Nix is optional for using the resources; the starter flake is only a dev shell.

Skills are grouped by provenance:

- `skills/personal/` — personal skills maintained here.
- `skills/anthropic/` — vendored Anthropic skills tracked in `upstream.json`.

Pi discovers both groups recursively. The Pueue skill lives with its standalone
package at `extensions/pueue-tool/skills/pueue/`. `pi-update` installs both
complete trees. Use `skills/<group>/<name>/` in path-based package filters
for grouped skills.

## Personal update workflow (NixOS)

`pi-update` is implemented and installed by
[nixos-config](https://github.com/pineapplehunter/nixos-config/tree/main/home/pi-coding-agent),
not this repository. After activating Home Manager/NixOS to install it:

```sh
pi-update
# Or install from a local source checkout:
pi-update --local /absolute/path/to/pi-customizations
```

Plain `pi-update` shallow-clones
`https://github.com/pineapplehunter/pi-customizations` at `main`; override it with
`--repo URL`, `--branch NAME`, `PI_CUSTOMIZATIONS_REPO`, or
`PI_CUSTOMIZATIONS_BRANCH`. `--local` copies uncommitted edits without modifying
or fetching the source checkout.

Both modes run `npm ci` for runtime dependencies before replacing the active
checkout at `~/.pi/agent/pi-update/checkout`. They do not install Pi peer
dependencies or run dependency scripts. Pi loads the checkout as a local
package using `package.json`; the updater does not update Pi itself.

The updater tracks the external package entries it adds, copies `AGENTS.md`,
and refreshes global packages. It preserves manual package choices, unrelated
settings, auth, and sessions. An external update failure can leave the new
customizations installed. Fix the error and rerun. Restart Pi after updating.

## Use with ordinary Pi (Ubuntu and other systems)

With a current Pi and Node.js 22.18 or newer:

```sh
pi install git:github.com/pineapplehunter/pi-customizations@main
# Or install runtime dependencies and try a checkout for one invocation:
cd /absolute/path/to/pi-customizations
npm ci --omit=dev --ignore-scripts
pi -e .
```

Those are native Pi operations and may load a Git/local package directly; only
`pi-update` implements the personal workflow above. `pi install` loads the
extensions and skills, **not** the updater-specific `settings.json` or shared
`AGENTS.md`. To adopt those too, install the sources listed in `settings.json`
with `pi install <source>` and merge the instructions into your agent directory.
Native Git updates use `pi update --extensions`.

Portable resources work without Nix. Nix Bash/Search register only when their
executables exist; `/open-file` requires the separate host chooser;
`/subagents` requires the host launcher and `PI_CODING_AGENT_DIR`. Pueue requires
`pueue` and `pueued` on PATH; its standalone extension now initializes its own
private daemon/config/callback on Linux and macOS. The `codex-host` provider
requires the Nix-managed host broker. `/fast` toggles priority for the
current session. Use
`/fast default YYYY-MM-DD` to enable it for all host Codex sessions using
this Pi agent directory until midnight UTC at the **start** of that date.
Use `/fast default on` for no expiry or `/fast default off` to remove the
default. Existing sessions pick up changes on reload. Fast is only enabled
when the broker verifies support, and priority can use more quota.
Installing this package does not provide the sandbox, brokers, or subagent
launcher.
See [brokered web tools](extensions/codex-host/web/README.md) for web setup and
[Pueue](extensions/pueue-tool/README.md) for independent installation and
completion delivery/log browsing. The private
[subagent adapter](extensions/subagent-pueue/README.md) is not part of that package.
See [Review inbox](extensions/review-inbox/README.md) for asynchronous browser Q&A,
SSH forwarding, and the setup and development instructions.

Use `/loop <prompt>` to arm a repeat prompt without starting a run. Use `/loop`
by itself to see usage and, if a loop is armed, its current prompt. This
doesn't change the loop or start a run. After the agent finishes, the loop
checks Pi's private Pueue queue before sending another prompt. Running jobs,
queued jobs in a running group, and undelivered or unprocessed completions
with notifications enabled defer the repeat. Pueue delivers results as usual;
the loop checks again after the agent handles them.

For a long-lived job, put it in a dedicated group (e.g. `pueue group add monitor`
and `pueue add --group monitor -- '<monitor command>'`) and arm the loop with
`/loop --ignore-group monitor <prompt>`. Repeat `--ignore-group <group>` to
exclude multiple groups. This only changes what blocks that loop; Pueue
notifications are unaffected.

If the queue cannot be checked, the loop stops with a warning. Without Pueue,
the loop runs normally. When the agent calls `stop_loop` to disarm a loop,
it provides a `progress` summary of what was accomplished since the task began.
Pi shows a stop notification and sends the summary to Discord if the
`notifications` MCP tool is available. You can stop the loop yourself with `/loop off`.
Aborting a run, changing sessions or branches, or reloading also disarms the loop.

[Compact Activity](extensions/compact-activity/) replaces `pi-compact-tools`
with one inline **Activity** tree per prompt in Pi 1.10 when there are
calls, Pueue jobs or thoughts to show. It sits after any pre-tool commentary
and before the final answer. While the response is active, the header counts
completed calls, completed jobs and thoughts; a failure colors the corresponding
count. Once the response settles, the header becomes a dim count-only line,
for example `4 calls · 1 job · 1 thought`.
While collapsed, the tree shows running calls; expand it to see results and
available thinking from native session history. Failed entries still show a red `✗`.
In fullscreen, click any header (including a settled count line) or row to toggle it.
In either mode, Pi's tool-expand key (default **Ctrl+O**) or `/activity` toggles
the latest tree; `/activity N` toggles its numbered row. The keyboard path
always targets the latest tree, not the one you scrolled to. Regular mode
leaves mouse input and scrollback to the terminal; use fullscreen to expand
older trees in place. If you installed `pi-compact-tools` separately, disable
it to avoid conflicting transcript hooks. Compact Activity was inspired by Dong
Hyeong Lee’s [pi-compact-tools](https://github.com/nedleeds/pi-compact-tools),
including its transcript integration approach and activity pulse.

Finished calls disappear from the collapsed live list immediately. Blank
space keeps the header steady until the next assistant text or prompt, up to
one third of the terminal height. In regular mode, this does not reposition
lines already in the terminal’s scrollback.

Nested codemode calls appear alongside direct calls. If the script also prints
or returns output, expand its separate `codemode output` row. Details show a
bounded preview; resumed child output is unavailable unless Pi saved it (e.g.
a recorded error excerpt). Saved write arguments can also supply a numbered
preview. Hiding thinking in Pi closes open summaries; you can still reopen
individual rows.

Pueue jobs appear where Pi processes their completion, not where it queued
them. An idle completion starts a new tree; a completion during a run joins
that tree. Expand a job for its saved notice, not the full log. Older or
unrecognized notices keep Pi's native display.

Custom messages that start a run get their own tree live. On replay, Activity
recognizes `loop-prompt` and the trigger flag saved on new TUI Pueue notices.
Pi doesn't otherwise record which custom messages started a run, so the rest
stay in the surrounding prompt. Activity writes no session entries of its own.

The [Git status extension](extensions/git-status.ts) shows compact flags on
Pi’s bottom status row, e.g. ` !?`, without replacing the default footer.
It shows conflicts (`=`), staged changes (`+`), worktree edits (`!`), renames (`»`),
deletions (`✘`), untracked entries (`?`), and locally known ahead (`⇡`) and
behind (`⇣`) status. Staged renames and deletions also show `+`. The status is
hidden when there’s nothing to report. Requires Git 2.45 or later.

Two virtual skills link to upstream guidance instead of bundling it:

- [`grill-me`](skills/personal/grill-me/SKILL.md) runs Matt Pocock's design
  interview in the browser review inbox.
- [`modern-web-guidance`](skills/personal/modern-web-guidance/SKILL.md) routes
  web work to Chrome's current platform guides.

The TODO directory/status and skill initializer helpers use dependency-free
TypeScript, directly runnable with `node scripts/<helper>.ts`. The skill YAML
validator still requires Python 3 and PyYAML. Individual vendored skills have
their own optional runtime/tool requirements; install those only when needed.

## Editing and checks

Add extensions under `extensions/` or full personal skills (scripts/assets
included) under `skills/personal/`. Keep reviewed Anthropic copies under
`skills/anthropic/`. Edit external package sources in `settings.json`. Adding
other managed Pi settings requires an explicit updater change rather than
overwriting users' preferences. Project-specific NixOS skills remain in nixos-config's `.pi/skills`.

```sh
npm ci --ignore-scripts
npm test
```

`references/SUBAGENTS.md` documents the separate host integration; the authoritative
runtime sources remain in nixos-config. The design in `extensions/pueue-tool/`
also describes the host-side requirements.

## Licenses and upstream refreshes

This repository’s original work is licensed under GPL-3.0-or-later.
Vendored Anthropic skills and their assets keep their upstream licenses.
The [upstream inventory](CREDITS.md#patched-tools-and-compatibility-references)
records the original projects, pinned releases, and upgrade instructions for
patched tools and compatibility references. See also `NOTICE`, `upstream.json`,
and the original licenses kept with vendored skills and font assets.
`doc-coauthoring` is intentionally omitted pending clear license permission.

To refresh Anthropic skills, fetch the desired revision of `anthropics/skills`,
review each selected directory's license (and nested assets), replace only the
directories under `skills/anthropic/` listed in `upstream.json`, and update its
revision and credits in the same commit. `pi-update` installs the repository's
reviewed copies; it does not silently refresh vendored upstream work.
