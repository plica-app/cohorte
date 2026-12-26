## Design access — how a stage opens a design file

A stage reads a design through **one MCP server of this repo's `.mcp.json`**, and through nothing else.

Why: every run the flow starts (the lead, the build, each fix, review and verify — `cohorte take`,
`cohorte autopilot`, `cohorte ui`) is `claude -p --strict-mcp-config --mcp-config <checkout>/.mcp.json`. It
loads the servers of that file only: no server of the developer's own configuration, and **no claude.ai
connector**. A subagent inherits its lead's servers; one it declares itself is refused under that flag. So a
tool named `mcp__claude_ai_<Name>__…` (a connector) or `DesignSync` exists in an interactive session at
best — never in a stage. An agent rendered with such a name starts with no design tool, and a `tools:`
entry that matches nothing raises no error: the agent just cannot open the frame.

### The server, by provider

`design.mcp_server` names the `.mcp.json` entry. Its tools are `mcp__<entry>__<tool>`.

| `design.provider` | Entry (default name) | What it is | Read tools a design surface lists |
| --- | --- | --- | --- |
| `figma` | `figma` | Figma's remote server — `{"type": "http", "url": "https://mcp.figma.com/mcp"}` | `mcp__figma__create_session`, `mcp__figma__get_metadata`, `mcp__figma__get_design_context`, `mcp__figma__get_screenshot`, `mcp__figma__get_variable_defs` |
| `claude-design` | none known — set `design.mcp_server` to the entry that serves your pages | the server you added | that server's read tools, by their full names |
| `none` | — | designs are handed over as files or images in the repo | — |

- **`<sync>` writes the `figma` entry** when it is missing, and allows the read tools in `.claude/settings.json`
  (a stage never stops on a prompt to open a frame). It never adds a write tool: `design.direction` is
  design-to-code, no stage changes the design file. An entry that already points at the provider's server
  under another name is kept: set `design.mcp_server` to that name.
- **A design surface lists the read tools by name** in `surfaces[].tools` and in its agent's `tools:` line
  (`mcp__<entry>` alone would give the write tools too). A surface that does not use designs lists none.
- **Commit `.mcp.json`**: a feature's worktree is a checkout of the default branch — it has the entry only
  once the entry is merged there.
- **Sign in once per machine**: `claude mcp login <entry>` in the project folder (or `claude` there, then
  `/mcp` → `<entry>` → Authenticate). The sign-in is the developer's — never run it for them, never ask for a
  token. A headless run cannot sign in: it starts without the server's tools and the flow says so in the
  run's first line.

### Links

A spec lists the feature's designs in its front-matter `design_files`, as full links that carry everything
needed to open them:

- Figma: `https://www.figma.com/design/<fileKey>/<name>?node-id=<a>-<b>` — the file key is the path segment,
  the node id is the query (`-` becomes `:`). One link per frame; never a whole page.
- Claude Design: `https://claude.ai/design/p/<projectId>?file=<file>`.

### The probe — can THIS run open THESE files?

You run with the same servers as every other stage of the feature, so what you can open is what they can.
When a spec, a ticket or a dispatch names design files:

1. Do you have a tool of the design server (`mcp__<entry>__…`)? None ⇒ no access.
2. Open the **first** link the cheapest way the server has (Figma: `create_session` if the server asks for
   one, then `get_metadata` on the node). An error (not signed in, no access to the file, unknown node) ⇒
   no access to that file — keep the server's own words.

One call, once. Never loop on it, never try another route (a web fetch of the link, a screenshot found
elsewhere, a connector).

### When a design file does not open

Say it **at once, in your first lines** — not at the end of the work:

- which file, through which server, and the server's own reason (or "no tool of the `<entry>` server in this run");
- the fix, as a command: `cohorte doctor` (it names the exact one — usually `cohorte sync`, then
  `claude mcp login <entry>`);
- what you do meanwhile: the lead writes it in the plan's `coherence` list (what the developer reads before
  approving); `/cohorte-build` makes it a `design` readiness gap, `NOT-READY`; an implementer builds
  the behaviour from the spec and the written brief, and reports the screen as **not matched to the design**
  in its handoff (`## Design files`).

Never present a screen built from the written brief as built from the frames.
