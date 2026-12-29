# Tickets — the canonical format

Cohorte owns one format for epics and tickets, whatever tracker the project uses. A provider maps it to its
platform (today: Obsidian or local Markdown notes, or Jira); the product owner's proposals, `cohorte ticket create` and the
orchestrator all check it with the same rules (`engine/shared/ticket-format.ts`).

## The fields

| Field | What it holds |
| --- | --- |
| `title` | One line, at most 200 characters. The id is derived from it (`export-as-csv`). |
| `type` | `epic`, `feature`, `bug` or `tech`. |
| `need` | The context in business words: who, and what for. For a bug, the symptom. |
| `value` | Why it is worth doing (time saved, risk removed). |
| `criteria` | Numbered acceptance criteria, in business language — `C1`, `C2`… |
| `outOfScope` | What this ticket deliberately does not do. |
| `parent` | The epic it belongs to. |
| `dependsOn` | The tickets that must be done first. The orchestrator orders and parallelises with it. |
| `priority`, `size`, `requester`, `status` | As on the board. |

## The rules

| Type | Required |
| --- | --- |
| `epic` | a title and its context (`need`); no parent |
| `feature` | a title; for the requester's validation (CP0): the need and at least one criterion |
| `bug` | a title; for CP0: the symptom (`need`) and what "fixed" looks like (criteria) |
| `tech` | a title |

An epic's status follows its tickets: done once every ticket of it is done (a rejected one does not count), back to
the backlog when a ticket that is not done joins it or moves back. The flow sends that change to your tracker.

A developer's own backlog ticket (`cohorte ticket create` without `--status validate`) may be terse. A proposal on
its way to the requester must be complete: `cohorte ticket create --status validate` refuses an incomplete one, and
a product-owner proposal that misses something is filed with a note saying what to complete.

`dependsOn` must name ticket ids, never the ticket itself; a loop of dependencies is refused by the orchestrator.

## In a note

```markdown
---
id: export-as-csv
title: "Export appointments as CSV"
type: feature
status: backlog
parent: billing
depends_on: [auth, export-base]
…
---
# Export appointments as CSV

## Need
## Value
## Acceptance criteria
- C1 — a CSV downloads
## Out of scope
```

```sh
cohorte ticket create --title "Billing" --type epic --need "Invoices for every appointment"
cohorte ticket create --title "Export as CSV" --type feature --parent billing --depends-on auth \
  --need "The office exports by hand" --criteria "a CSV downloads" --status validate
```

## Providers — where the team's tickets live

The flow always works on the local store (the project's Obsidian board, or local notes). A **provider** mirrors it to
the team's tracker. `/cohorte-setup` asks which one and writes it in the profile:

```yaml
tickets:
  provider: jira        # or markdown (the default)
  jira: { project: COH, site: acme }
```

| Provider | What `pull` / `push` do |
| --- | --- |
| `markdown` | nothing to mirror: the notes are the tracker |
| `jira` | an agent session reads and writes Jira through the Atlassian MCP server — Cohorte holds no credential (below) |

```sh
cohorte ticket pull --epic COH-3   # the epic and its tickets into the local store
cohorte ticket push export-as-csv  # one ticket to the tracker; its key (COH-17) is kept on the note
```

A ticket created or moved with `cohorte ticket` is pushed at once when the provider is remote. While a feature runs, the
process that drives it moves the issue too, with or without `cohorte run`: in progress, in review, done — one session
per move. A move that fails is said in the log and not retried until the next one; `cohorte ticket push <id>` retries it.

**A create is never doubled.** Each issue Cohorte creates carries the label `cohorte-<ticket id>`, and a create first
searches the project for it: an issue an earlier attempt made (a session that timed out or replied without a key) is
updated and its key kept, not created again. When `cohorte ticket create` filed the ticket but could not mirror it, it
says so: run `cohorte ticket push <id>`, not `ticket create` again (that would be a second ticket).

**The issue already exists?** `cohorte ticket create … --key ORB-412` links the new ticket to it: nothing is created or
changed in the tracker, and later pushes (a move, `ticket push`) update that issue. One local ticket per key: a key
already linked is refused.

### Jira

Each `pull` or `push` is one `claude -p` session (the `claude` on your PATH, or `COHORTE_CLAUDE_BIN`) that loads
**your** MCP servers and follows the installed `cohorte-tracker-jira` agent sheet. It replies with one fenced block the
engine parses: ` ```cohorte-tickets ` (pull: each issue's `key`, type, status and links), ` ```cohorte-ticket-key `
(push: `{ "key": "COH-12" }`) or ` ```cohorte-tracker-error ` (`not-connected`, `failed`) — which fails the command.

On a pull, the session searches and classifies; the titles and descriptions are read by the engine in Jira's own answers,
so they are exact and whole. An issue whose text did not come through is left as it is and named: pull again.

| Jira | Cohorte |
| --- | --- |
| Epic · Story · Bug · Task | `epic` · `feature` · `bug` · `tech` |
| description sections Need / Value / Acceptance criteria / Out of scope / Notes | `need` · `value` · `criteria` · `outOfScope` · `notes` |
| any other section of the description | `notes`, under its heading |
| parent epic · "is blocked by" links | `parent` · `dependsOn` (local ids; a key not in the local store is dropped) |
| To Do · In Progress · In Review · Done · Won't Do (or Rejected, Abandonné, Annulé, Cancelled) | `backlog` · `building` · `pr` · `done` · `rejected` |
| Done with the label `cohorte-rejected` (a project with no Won't Do) | `rejected` |

A pull without `--epic` reads the open issues, and the closed ones that are still open here: a ticket finished in Jira is
finished here too. A key found neither way is named, and its ticket left as it is.

A pulled issue updates the local ticket with the same `key`, or creates one whose id comes from its title. While the
flow works on a ticket (framing → pr), or while it waits for a person (discussion, validate — a To Do in Jira never
validates a ticket), its local status is kept unless Jira says done or rejected. A ticket the flow never took, or that was
abandoned, follows Jira. Comments are not pulled: the open
issues that have some are named, with their number — put what matters in the description.

Tickets belong to one Claude profile (`CLAUDE_CONFIG_DIR`). When this project has none in the current profile but has
some in another `~/.claude*` folder, `cohorte ticket` says which, with the `export` to run.

```yaml
tickets:
  provider: jira
  jira:
    project: COH                 # required
    site: acme                   # acme.atlassian.net — told to the agent
    mcp: [atlassian]             # optional: the MCP server name(s) to allow (default atlassian, claude_ai_Atlassian, atlassian-remote)
    model: sonnet                # optional
```

Each call is a `claude -p` session on your quota. When the Atlassian server is declared in your Claude Code config
(`claude mcp add`), the session loads that server only: a pull of a few tickets costs about $0.06. Through the claude.ai
connector, your other MCP servers are loaded too, and it costs about three times more.

`COHORTE_TRACKER_TIMEOUT_MS` bounds one session (default 15 minutes for a pull, 5 for a push).
