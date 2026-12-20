# Changelog

## 1.0.1 — 2026-12-20

### Host route admission

- Every panel route (`/state`, `/action`, `/pending`) now asks the composition's
  `connection` service for a rejection first (`requestRejection`): the Host/Origin
  fence plus browser login state gate every caller, the same admission the
  composition's own route-bearing plugins use.
- The loopback gate (custom header + `Host`/`Origin` check) stays as a second
  layer, and is also the fallback for hosts that do not provide the `connection`
  service or predate `requestRejection` (DSH < 0.2.2-rc.3) — there the plugin
  keeps its previous security model instead of failing to serve.

## 1.0.0 — 2026-12-09

First public release.

### The lane graph

- A row is a **content state**, not a commit: rows are grouped by tree hash, merge commits get no
  row, and commits with the same tree fold into one row.
- Lane 0 is the trunk. A branch that meets the trunk is drawn as joining it rather than pushing it
  sideways, so the trunk never changes colour.
- Every lane in use keeps a faint vertical track across the whole graph, so a branch that leaves
  and re-enters a row can still be followed.
- Lane assignment is decided by one function in `src/graph.js`, and the panel and the model tools
  read the same result.

### Ahead / behind by content

- Ahead and behind are a file-and-line diff against the merge-base of the base branch, not a
  commit count. A branch that merged the base in and changed nothing is not ahead.
- Commit counts are still reported alongside, in the detail panel and in the tool output.
- The row no longer shows "committed" next to "ahead" — they were the same number under two
  labels.

### Merging

- Three strategies: fast-forward only, merge commit, rebase.
- `git merge-tree --write-tree` previews the merge and the conflict set without writing anything.
- The panel offers the three strategies in a dialog; each one is lit or greyed out with the
  reason ("target is not an ancestor of the source", "code conflicts", "source checkout has
  uncommitted changes", "the private design docs conflict").
- One pure planner (`src/merge.js` → `planStrategies`) decides what is possible, so the panel and
  the agent can never disagree.
- The merge button is hidden when there is nothing to merge.

### Model tools

- Five tools: `worktree_list`, `worktree_status`, `worktree_merge_preview`, `worktree_branch`,
  `worktree_merge`.
- `worktree_merge` requires an explicit `strategy`; nothing is defaulted on the agent's behalf.
- The plugin's own repository cannot be merged into through these tools.
- Only look and merge are exposed. Creating and discarding checkouts stay human-driven.
- `@deepseek-ai/dsh-tools` is optional: the tool layer falls back to a bundled implementation with
  the same shape instead of failing to load.

### Private design docs

- Each checkout gets its own private-docs directory (default `design`), kept in an inner git
  store (default `.design-store`, branch `design`).
- Merging a checkout does a three-way merge of those docs (base = store HEAD, ours = primary,
  theirs = source); changes on both sides become an explicit conflict.
- Directory names are configurable (`privateDocs` / `storeDir`).

### Project shapes

- The plugin detects Minecraft projects and adapts: `run/<instance>/` detection, jar artifacts,
  launching the client, the shared reference directory, and build-cache seeding.
- Everything else works as a generic repository; `profile: mc` / `profile: generic` forces it.
- The panel hides Minecraft-only affordances when the project is not a Minecraft one, and shows
  the project shape in its title.

### Housekeeping

- `index.js` split into one module per concern: `git.js`, `graph.js`, `merge.js`, `tools.js`,
  `design-store.js`, `names.js`, `project.js`, `adapter-mc.js`, `win-disk.js`.
- Fixed a launch path that called a function that was never defined.
- Removed an unused helper and an unused import; removed a duplicate statistic from the row.
- Test suite: lane-graph geometry, merge planner, private-docs three-way merge, display-name
  rules, project detection, tool contract, and a headless render of the panel.
