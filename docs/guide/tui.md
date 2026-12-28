# The screen (TUI)

```sh
cd my-project
cohorte
```

Typed alone at a terminal, `cohorte` opens one screen over [the company flow](/guide/company-flow): the tickets on the
left, the chosen one on the right, what you can do at the bottom.

In a project, it shows that project. In a folder that holds projects (one or two levels down), it shows the tickets of
all of them. Anywhere else, every project of the Claude profile.

**The list** puts what waits on you first — a red PR, then one to merge, then what asks for an answer — then what runs,
the pull requests still in their checks, and what is left to do, in the order to take it, under its epic: priority, not
blocked by another ticket, then your tracker's order. Under each ticket on its way, a bar and the name of its stage. An
epic shows its progress, and opens on all its tickets and its goal. The header counts what waits on you: *3 waiting on
you: 1 PR red, 1 to merge, 1 to answer* (the total alone on a terminal narrower than 96 columns).

**The details** open on why the ticket stands where it stands, under the stepper Ticket → Plan → Build → Review → Verify
→ Ship → Merge. Below: the question to answer when there is one, the activity (stages, findings, live log), the plan,
the ticket — and, while the ticket waits for a decision of yours, what there is to decide and what it changed.

## When a ticket waits for a decision

At CP2, at CP3 and on a PR whose checks are red, the details open on a first tab, **Decide**:

| It waits at | Decide shows |
| --- | --- |
| CP2, points the spec left open | each point, where it is, what it needs from you, and what each key does |
| CP2, something no stage can do | each item, why no run can do it, what it needs; the findings of the review that are still open |
| another CP2 | the reason in full when it is too long for the top of the screen, the findings still open, what each key does |
| CP3 | the criteria **not proven**, each with its reason, what was **decided on your behalf** (each choice, its answer and what settled it: shipping confirms them), then the criteria proven and by what, the findings left aside, the size of the changes, the cost, the time it worked and the time it waited on you |
| a red PR | the jobs that failed with their first errors, what passed, the tickets that cannot start before it is merged, what `o` does |

The errors of a red PR are there before you press anything: while the screen is open it asks the forge about the open
PRs every minute, and reads the log of a failing job once. It only reads: nothing starts until you press `o`. When
cohorte would not repair it, `o` is not offered and Decide says why: no job failed on the code, the project allows no fix
round, the worktree is gone, or the checks are of a commit the worktree does not have.

A reason nobody wrote is said to be missing (*no reason was recorded*), never guessed: tickets built before 1.10 show
that. When the spec cannot be read, or its worktree is gone, Decide says that what is proven is not known. The findings
of a review are shown while the code is the one it read: after a fix, only the next review says what is left.

The **Changes** tab lists the files the ticket changed against the default branch, by part of the project, with the
lines added and removed. `↑` `↓` choose one, `Enter` or a click opens it on the whole width of the terminal, `→` goes to
the next file, `←` comes back. No key decides anything while a file is open. Git is only read. A very large file is cut,
and says so; a binary one is only named.

## A new ticket

`n` opens a new ticket in the project you are looking at (with several projects shown, it asks which first: `1` `2`
`3`). Say what you need in your words, then `Enter`: the product owner — the agent of `/cohorte-ticket` — takes it in
the background, as `cohorte ticket ask "<need>" --detach` would. Closing the screen stops nothing.

The conversation is a row of the list: *Ticket · the PO is writing* while it thinks, then *Ticket · 2 questions* in
**Waiting on you** when it asks something. Answer as you answer the lead (a number, a click, or your own words), `c`
replies freely, `x` drops it. Once it has what it needs, it writes the ticket: it waits for your validation (CP0, `v`
or `r`) like a ticket from your tracker, and is sent to your tracker (Jira) at once. `c` on it asks the product owner
for a change, in the same conversation: it updates that ticket, never files a second one. Its questions always come
as questions you answer here, never buried in its text. A ticket filed under an epic that was done reopens it.

## One project at a time

With several projects on the screen, `g` narrows it to the project of the selected ticket — its name is in the header —
and `g` again goes back to all of them. There, `Tab` and `Shift-Tab` go round the projects, and `n` creates the ticket
in the one shown.

## Keys

| Key | Does |
| --- | --- |
| `↑` `↓` (or `k` `j`) | choose a ticket; in the details, scroll, or choose an answer or a file |
| `→` `←` | go into the details, back to the list |
| `Enter` | the answer the flow waits for; a plan is opened before it is approved; nothing while a stage runs; in Changes, opens the file |
| `1` `2` `3` …, or `Tab` | the tabs of the details (`Tab` goes to the next project when the screen shows one) |
| `PgUp` `PgDn` (or `[` `]`), `Space` | scroll the details a page |
| `n` | a new ticket: the product owner writes it with you (see below) |
| `g` | the project of the selected ticket only, or back to all of them |
| `Tab` · `Shift-Tab` | with one project shown: the next one, the one before |
| `G` | every project of the Claude profile, or back to what you opened |
| `h` | show or hide the done tickets |
| `u` | pull the tickets from your tracker |
| `?` · `q` | the keys · quit |

**Mouse**: click a ticket, a tab, an answer or an action; the wheel scrolls what is under it. Hold Shift or Option to
select text, as in any full-screen program. `COHORTE_MOUSE=0 cohorte` leaves the mouse to the terminal.

The other keys depend on where the ticket stands, and are written at the bottom of the screen:

| It stands at | Keys |
| --- | --- |
| to validate (CP0) | `v` validate · `r` reject |
| backlog | `t` take · `r` reject (nobody works on it: a duplicate, a ticket no longer wanted) |
| an epic | `r` run it ([`cohorte run`](/reference/commands), in the background) · `p` pause or `o` resume · `s` stop |
| an epic whose run stopped | `r` start the run again — its line says `○ stopped` when nothing drives it any more and you did not ask for that (its process was killed, the machine restarted), `you stopped` when you did; either way the tickets not started yet wait for it |
| the lead waits | `c` reply |
| CP1, the plan | `a` approve · `c` reply to the lead · `x` abandon (only `x` when your Claude Code session is the lead) |
| a question | `a` or `Enter`, then `↑` `↓` and `Enter`, or its number; the last choice is your own words |
| a stage running | `p` pause after it · `s` stop now |
| a pause asked, not applied yet | `o` withdraw it |
| CP2 | `o` continue · `c` correct · `f` reframe · `x` abandon — `d` defer too when the review does not converge |
| CP2, something no stage can do | `d` defer to CP3 · `c` correct · `f` reframe · `x` abandon (no `continue`: it would leave the item open too, without saying so) |
| CP3 | `a` ship · `c` correct · `x` abandon |
| an open PR | `m` merge — its checks red: `o` read what failed (the fix round starts, or its question comes up as a stop) |
| stopped | `o` resume |

## Notifications

While the screen is open, even in a tab you are not looking at, it tells you outside it when something starts waiting
on you: a plan to approve, a question, a stop, a ticket ready to ship, a PR whose checks are green or red. A merge and
an epic finished are told too, with another sound. Nothing is told while a stage runs, nor what already waited when
you opened it; a pull that brings many tickets to validate makes one notification.

| Where it runs | How you are told |
| --- | --- |
| [herdr](https://herdr.dev) | herdr's own notification, with its sound |
| iTerm2 | the terminal's notification (OSC 9) |
| Ghostty, WezTerm | the terminal's notification (OSC 777) |
| any other terminal, on macOS | the macOS notification centre |
| elsewhere | the bell |

`COHORTE_NOTIFY=off` turns them off. The screen closed, nothing is told.

## What it does not change

- **The rules are the verbs'.** A decision typed here is recorded as yours. Validating, taking, shipping, merging and
  stopping ask to confirm. A security finding is never continued.
- **Closing it stops nothing.** Every stage runs in a background drive, as with `--detach`.
- **Some things stay in the plain terminal**: abandoning a feature, and a project whose gate asks before a worktree is
  created. The screen hands them over, then comes back. A permission asked by a stage you started in another terminal is
  answered there.
- In a pipe, in CI, or for an agent of a run, `cohorte` alone prints the usage.
