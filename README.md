# dsh-worktree-board

A right-sidebar panel for [DeepSeek Harness](https://github.com/deepseek-ai) (DSH) that shows
every checkout of a repository — the primary checkout plus its worktrees — and lets you move the
current session into one of them.

The point is not "list worktrees". It is to answer two questions that `git worktree list` plus
`git status` cannot answer on their own:

- **How much real content is this checkout ahead of the base branch?** Not "how many commits" —
  commits can be merges, reverts, or bookkeeping that change nothing.
- **What is on screen right now?** Every checkout in one screen, including which one the session is
  standing in and which ones are dirty.

## Two ideas that differ from the usual worktree panel

### A row is a content state, not a commit

The lane graph groups by **tree hash**, not by commit:

- A merge commit (`merge: main → agent/wt-3e460e`) is bookkeeping between branches, not a new
  state. It gets **no row** — it only shows up as geometry between lanes.
- Two commits with the same tree are the same content, so they **fold into one row**. A change
  that was reverted and later redone lands back on the row it came from.

So the graph answers "which distinct states of this repository exist and how do they relate",
which is what you actually want when several agents have been working in parallel.

### Ahead / behind is measured by content

`领先 / 落后` is a file-and-line diff against the merge-base of the base branch
(`git diff --shortstat base...HEAD`), not `git rev-list --left-right --count`. A branch that
merged the base in and changed nothing is **not** ahead. A branch with one big commit is one
commit but many files.

The commit counts are still available — the detail panel and the model tools report both — but
the headline number is the content.

## What the panel shows

**Top half — the lane graph.** Every content state on its own row, coloured by lane. Lane 0 is
the trunk. Every lane in use keeps a faint vertical track across the whole graph, so you can
follow one branch from top to bottom even when it leaves and re-enters a row. A checkout sitting
on a row is tagged with its name; clicking a tag selects that branch as the base for new
checkouts.

**Bottom half — one row per checkout.** Two lines: name / branch / ahead / behind, then either
the uncommitted changes or `clean`. Buttons:

| Button | What it does |
|---|---|
| **进入 / Enter** | Move the session's working directory into this checkout (host `workingDirectory.set`, the same service behind the agent's `working_directory` tool — the model sees the new cwd next turn) |
| **▶ 打开 / Open** | Minecraft projects only: launch the client from that checkout; becomes **Stop** while it runs |
| **合并 / Merge** | Merge this checkout into the primary one. Opens a dialog that offers fast-forward / merge-commit / rebase, each one lit or greyed out with the reason |
| **✕** | Discard the checkout (asks first, refuses while it holds a running instance) |

The merge button is hidden when there is nothing to merge. A button that can never do anything
just makes the panel look broken.

## The merge path

Merging is the destructive thing, so it is deliberately narrow:

1. **Preview first.** `git merge-tree --write-tree` computes the merge and the conflict set
   *without writing anything*.
2. **The strategy is explicit.** Fast-forward only, a merge commit, or rebase. Nothing is
   defaulted on the agent's behalf — the model has to pass `strategy` on purpose, and the human
   picks one in the dialog.
3. **Refusals are explained.** "Target is not an ancestor of the source" / "code conflicts" /
   "source checkout has uncommitted changes" / "the private design docs conflict" — the reason
   travels with the refusal instead of a bare error.

## Model tools

The panel is for humans; these five tools are for the agent. They exist so that touching git goes
through a checked path instead of raw shell commands.

| Tool | What it gives |
|---|---|
| `worktree_list` | Every checkout: branch, path, content ahead/behind, dirty state |
| `worktree_status` | One checkout in detail, plus the list of changed files |
| `worktree_merge_preview` | What merging it into the primary checkout would do — content delta, conflicting files, and what blocks it. Computes only |
| `worktree_branch` | Look up branches and tags, and which checkout holds each |
| `worktree_merge` | Perform the merge. `strategy` is **required** (`ff` / `merge` / `rebase`), conflicts are checked first and refuse the merge |

Guard rails built into the tools:

- The plugin's **own repository cannot be modified** through these tools — it cannot be turned
  into a back door.
- Only *look* and *merge* are exposed. Creating and discarding checkouts stay human-driven on the
  panel.
- The same pure function (`src/merge.js` → `planStrategies`) decides which strategies are
  available, so the panel and the agent can never disagree about whether a merge is possible.

## Private design docs

Many projects keep a `design/` directory of private notes that only the author should read, and
which must not end up in the public repository. Each checkout gets its own copy, and the plugin
keeps them in sync through an **inner git repository** (default `.design-store`, branch `design`):

- The store holds the last agreed state.
- Merging a checkout into the primary one does a three-way merge of the private docs
  (base = store HEAD, ours = primary, theirs = source).
- Unchanged-on-one-side changes are taken; changes on both sides become an explicit conflict.

The directory names are configurable (`privateDocs` / `storeDir`), so the mechanism is not tied to
the name `design`.

## Minecraft projects and everything else

The plugin detects the project shape and adapts:

| | Minecraft | Generic |
|---|---|---|
| `run/<instance>/` detection, jar artifacts | yes | — |
| Launch / stop the client | yes | — |
| Shared reference directory (e.g. `Deprecated&References`) | yes | — |
| Build cache seeding (`.gradle`, `build/neoForm`) | yes | — |
| Worktree board, lane graph, merge, private docs | yes | yes |

Detection is automatic (`gradlew.bat` + `build.gradle`) and can be forced with `profile: mc` or
`profile: generic`.

## Install

```sh
dsh plugin --profile web add /absolute/path/to/dsh-worktree-board
```

No build step and no runtime dependencies — `client.js` is served as-is, and `src/*.js` runs on the
host. `@deepseek-ai/dsh-tools` is optional: if the host cannot resolve it, the tool layer falls
back to a bundled implementation with the same shape instead of failing to load.

## Configuration

In `cordis.patch.yml`:

```yaml
- insert:
    - id: worktree-board
      name: dsh-worktree-board
      config:
        repository: 'D:\path\to\repo'   # primary checkout; empty = discover from the session cwd
        base: main                     # base branch; empty = auto-pick main → master
        profile: auto                  # auto | mc | generic
        privateDocs: design            # private docs directory, relative to each checkout
        storeDir: .design-store        # inner git store for those docs
        graphDepth: 30                 # how many commits the lane graph walks back
        syncIgnored: false             # also sync .gitignore'd files when merging
```

## Security boundaries

- Every route first passes the host's route admission (`ctx.connection.requestRejection`): the
  Host/Origin fence and the browser login state gate every caller, the same admission the
  composition's own route-bearing plugins use.
- The panel API is reachable only from a loopback page (`127.0.0.1`, `localhost`, `[::1]`) on the
  host's expected port, with a custom request header and a matching `Origin`. A remote page cannot
  borrow the channel. The loopback gate is the second layer, and also the fallback on hosts that
  do not provide the `connection` service (DSH < 0.2.2-rc.3).
- Requests must be `application/json` and are size-capped.
- "Enter" only ever moves to a checkout that is already registered in this repository — never to an
  arbitrary path.
- The plugin never edits build files or project sources. Its write operations are: move the
  session directory, create a checkout, merge, and maintain the private-docs store.
- If the session is not running, switching directories fails and says so instead of pretending to
  have succeeded.

## Development

```sh
git clone https://github.com/catoxide/dsh-worktree-board.git
cd dsh-worktree-board
node --test
```

No build step. The suite covers the lane-graph geometry, the merge-strategy planner, the
three-way merge of the private docs, display-name rules, project-shape detection, the tool
contract, and a headless render of the panel (`node:vm` + a minimal React double) that checks the
panel still renders and shows the right things.

| Path | Role |
|---|---|
| `index.js` | Host: HTTP API for the panel, git orchestration, plugin wiring |
| `src/git.js` | git plumbing wrappers (`worktree list`, `log`, `rev-list`, `diff`, `merge-tree`, …) |
| `src/graph.js` | Lane graph: content rows, lane assignment, joins |
| `src/merge.js` | Pure merge-strategy planner (the single source of truth) |
| `src/tools.js` | The five model tools and their guard rails |
| `src/design-store.js` | Private docs: inner store, three-way merge |
| `src/names.js` | Display names vs. registry names |
| `src/project.js` | Project shape detection (Minecraft / generic) and layout |
| `src/adapter-mc.js` | Everything Minecraft-specific (instances, artifacts, launching) |
| `src/win-disk.js` | Windows: release file locks, remove directories |
| `client.js` | Browser module: the right-sidebar tab |
| `test/` | `node --test` suite |

## License

MIT — see [LICENSE](LICENSE).

Parts of this project are derived from
[dsh-mc-instances](https://github.com/xin070710/dsh-mc-instances) (MIT,
© dsh-mc-instances contributors): the tool-definition fallback layer and the panel's HTTP
loopback gate. See [NOTICE](NOTICE) for the details and the original notice.
