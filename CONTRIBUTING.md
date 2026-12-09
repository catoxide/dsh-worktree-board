# Contributing / 贡献指南

Thanks for helping! / 感谢参与！

## Development / 开发

Requirements: Node.js 20+ and a DeepSeek Harness installation for manual testing.

```sh
git clone https://github.com/catoxide/dsh-worktree-board.git
cd dsh-worktree-board
node --test
```

The plugin has **no build step** and no runtime dependencies. `client.js` is served as-is;
`src/*.js` runs on the Host. `@deepseek-ai/dsh-tools` is optional at test time — the tool layer
falls back to a bundled implementation when it cannot resolve.

Install a local checkout into a DSH profile:

```sh
dsh plugin --profile web add /absolute/path/to/dsh-worktree-board
```

## Layout / 目录

| Path | Role |
|---|---|
| `index.js` | Host: panel HTTP API, git orchestration, plugin wiring |
| `src/git.js` | git plumbing wrappers (`worktree list`, `log`, `rev-list`, `diff`, `merge-tree`, …) |
| `src/graph.js` | Lane graph: content rows, lane assignment, joins |
| `src/merge.js` | Pure merge-strategy planner — the single source of truth |
| `src/tools.js` | The five model tools and their guard rails |
| `src/design-store.js` | Private docs: inner store, three-way merge |
| `src/names.js` | Display names vs. registry names |
| `src/project.js` | Project-shape detection (Minecraft / generic) and layout |
| `src/adapter-mc.js` | Everything Minecraft-specific (instances, artifacts, launching) |
| `src/win-disk.js` | Windows: release file locks, remove directories |
| `client.js` | Browser module: the right-sidebar tab |
| `scripts/make-icon.py` | Regenerates `assets/icon-180.png` / `icon-512.png` from the icon geometry (PIL) |
| `test/` | Node test suite (`node --test`) |

## Pull requests / 提交 PR

- Keep changes focused; add or update a test for behavior changes.
- Run `node --test` before opening the PR.
- Never commit real repository paths, usernames, tokens, logs or build artifacts.
- The panel is a local tool: keep the loopback-only API gate intact.
- The merge path is the destructive part: keep the preview first, keep the strategy explicit, and
  keep every refusal carrying a reason.
- The agent-facing tools are deliberately narrow. Adding a tool that can create or discard
  checkouts needs a good reason — those are human decisions today.
- For UI changes, include a screenshot or a short recording in the PR when possible.

## Plugin market / 上架

The community catalog is [awesome-dsh-plugin](https://github.com/awesome-dsh-plugin/awesome-dsh-plugin).
One YAML file per plugin lives in `data/plugins/`; the repository README and the market's index
are generated from it. The package declares `dsh.bundle` + `cordis.patch.yml`, which is what
makes it installable, and the repository needs the `dsh-plugin` topic for discovery.

This repo's own entry is kept at `docs/market-entry.yml` — it is byte-identical to the file
submitted to the catalog, so a resubmission copies it as-is. The catalog refuses comments in
that file, so this copy carries none either.

## Attribution / 归属

Parts of this project are derived from
[dsh-mc-instances](https://github.com/xin070710/dsh-mc-instances) (MIT, © dsh-mc-instances
contributors). If you add code derived from it, keep `NOTICE` accurate.
