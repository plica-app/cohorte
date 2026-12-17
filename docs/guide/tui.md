# The screen (TUI)

```sh
cd my-project
cohorte
```

Typed alone at a terminal, `cohorte` opens one screen over [the company flow](/guide/company-flow): the tickets on the
left, the chosen one on the right, what you can do at the bottom.

The list puts what waits on you first, then what runs, the open pull requests, what is left to do, and the last tickets
done. Epics are not listed: they are followed through their tickets.

## Keys

| Key | Does |
| --- | --- |
| `↑` `↓` (or `k` `j`) | choose a ticket |
| `Enter` | the answer the flow waits for on it; nothing while a stage runs |
| `Tab`, or `1` `2` `3` | activity (stages, findings, live log), plan, ticket |
| `PgUp` `PgDn` (or `[` `]`) | scroll the details |
| `g` | this project, or every project of the Claude profile |
| `h` | show or hide the older done tickets |
| `u` | pull the tickets from your tracker |
| `?` · `q` | the keys · quit |

The other keys depend on where the ticket stands, and are written at the bottom of the screen:

| It stands at | Keys |
| --- | --- |
| to validate (CP0) | `v` validate · `r` reject |
| backlog | `t` take |
| the lead waits | `c` reply |
| CP1, the plan | `a` approve · `c` reply to the lead · `x` abandon |
| a question | `a` answer: a number, or your own words |
| a stage running | `p` pause after it · `s` stop now |
| CP2 | `o` continue · `c` correct · `f` reframe · `d` defer (when the review does not converge) · `x` abandon |
| CP3 | `a` ship · `c` correct · `x` abandon |
| an open PR | `m` merge |
| stopped | `o` resume |

## What it does not change

- **The rules are the verbs'.** A decision typed here is recorded as yours. Validating, taking, shipping, merging and
  stopping ask to confirm. A security finding is never continued.
- **Closing it stops nothing.** Every stage runs in a background drive, as with `--detach`.
- **Some things stay in the plain terminal**: abandoning a feature, and a project whose gate asks before a worktree is
  created. The screen hands them over, then comes back. A permission asked by a stage you started in another terminal is
  answered there.
- In a pipe, in CI, or for an agent of a run, `cohorte` alone prints the usage.
