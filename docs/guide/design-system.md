# Design system integration

Optional, profile-driven (`design` block in `PIPELINE.md`). When `design.enabled` is false, every
design step in the pipeline is a silent no-op — backend-only projects never pay for it.

## The model: design → code, one direction

The design system (Figma or Claude Design, per `design.provider`) is the **source of truth**; the
code UI kit (`design.ui_kit_path`, e.g. `apps/web/src/components/ui`, plus
`design.tokens_path`) is its materialization. Cohorte never pushes code → design for a curated
DS — that would overwrite it.

Two granularities:

- **The design system project** (`design.design_system_project`) — the UI kit: primitives,
  tokens, foundations. Long-lived.
- **Feature designs** — the pages a specific feature touches, referenced from the spec.

## How a stage opens a design: one server of `.mcp.json`

Every run of the flow — the lead, the build, each fix — is a headless Claude Code session that loads **only
the servers of the repo's `.mcp.json`**. Not the servers of your own configuration, and not your claude.ai
connectors: a Figma connector that works in your interactive session does not exist in a stage. So design
access is one named entry of `.mcp.json`, `design.mcp_server`:

| Provider | Entry | Wired by | You do, once per machine |
| --- | --- | --- | --- |
| `figma` | `figma` — Figma's remote server, `https://mcp.figma.com/mcp` | `cohorte sync` (it also allows the server's read tools) | `claude mcp login figma` in the project folder |
| `claude-design` | the entry you name in `design.mcp_server` | you (`claude mcp add --scope project …`) | sign in to that server, if it asks |

The design surface's agent lists that server's **read** tools by name (`mcp__figma__get_design_context`,
`mcp__figma__get_screenshot`, `mcp__figma__get_metadata`, `mcp__figma__get_variable_defs`,
`mcp__figma__create_session`) — never a write tool: the direction is design → code. Commit `.mcp.json`
and merge it: a feature's worktree only has what the default branch has.

Three places say so **before** a build when access is missing:

- **`cohorte doctor`** (and `/cohorte-check`): the *Design system* row is red when `.mcp.json` has no such
  entry, when a design agent lists tools no run loads (`mcp__claude_ai_Figma__…`, `DesignSync`), or when the
  server is not signed in — each with its command.
- **CP1**: when the spec names design files the stages cannot open, the line is first in *To look at before
  approving*, with the fix. The flow adds it itself — from the worktree's files and from what the lead's own
  run loaded — whether or not the lead wrote it.
- **The build's design gate**: the lead of the build opens the first link before dispatching anyone. It does
  not open ⇒ `NOT-READY`, no agent starts. (You can still choose to build from the written brief: tell the
  lead at CP1, it records it in the spec.)

And if a link stops opening mid-flight, the implementer's **first line** is `DESIGN NOT OPENED — <link> —
<reason>`, its handoff lists the screens not matched to the design, and the build reports that surface as
*built WITHOUT its design* with an open remediation item — never as a plain success.

The same holds after the build. "Compare the screen with the Figma frames", as a correction at CP2 or as a
review finding, is an item **no stage can do** while no run can open the design: the fix stage and the review
say so (`out_of_reach`), and CP2 opens at once with what is missing — sign in (`claude mcp login <entry>`) then
`correct`, or `defer` it to CP3. It is never turned into a finding whose fix is "in a session with Figma
access", which a fix round would meet again and again.

### Already set up with Figma on an older cohorte?

Your agents may list the claude.ai connector's tools. Three steps:

```bash
npm i -g @plica/cohorte@latest && cohorte update
cohorte sync            # adds the figma server to .mcp.json, allows its read tools
claude mcp login figma  # once per machine — yours to run
```

then `/cohorte-update` in Claude Code (it moves the design surface's tools to `mcp__figma__…` and re-renders
the agent), commit `.mcp.json`, `PIPELINE.md` and `.claude/`, and check with `cohorte doctor`.

## Feature design links — self-contained by construction

A feature lists its design frames in the spec front-matter `design_files` as **full links**:

```
https://www.figma.com/design/<fileKey>/<name>?node-id=<id>     # Figma — one link per frame
https://claude.ai/design/p/<projectId>?file=<file>             # Claude Design
```

Each link carries its own file and frame, so agents extract both and read them through the design
server's read tools. **No stored project id** — a design-system rebuild (new project) just means
pasting new links; nothing in the profile goes stale. (Bare file names are legacy, resolved against
the optional `design.design_project` fallback.)

## Where design enters the pipeline

1. **`/cohorte-spec`** captures the design brief interactively and authors it to
   `specs/design/<id>.md` (spec §8 keeps only a summary + pointer, so non-design surfaces never
   re-read the full brief). You copy the brief into your design tool, produce the pages, and
   paste the links into `design_files` — or hand them to `/cohorte-build`'s design gate.
2. **`/cohorte-build`'s design gate** — for a UI feature with empty `design_files`, the lead asks for
   the links before dispatching, then opens the first one to check the stages can. Fix loops whose
   open items are all non-visual pass `none` instead, skipping the design fetch entirely.
3. **The design-surface implementer** (rendered with `uses_design: true`) pulls the feature
   design first, then translates it into the **code design system** — `@/components/ui/*`
   primitives, `cn()` + CVA, tokens — never ad-hoc CSS, always **mobile-first**. It reads a DS
   primitive from the design only if it's missing or stale in code.
4. **`/cohorte-review`** audits mobile-first/responsive from the code (base styles small-screen, additive
   `sm:/md:/lg:`, no fixed widths) whenever a touched surface `uses_design`.
