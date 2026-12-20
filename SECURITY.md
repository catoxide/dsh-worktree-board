# Security

## Scope / 范围

This plugin is a local developer tool for the machine running DeepSeek Harness. It:

- reads git state of the repository the session is in;
- writes git state in that repository (creating a checkout, merging a checkout into the primary
  one, replaying commits during a rebase);
- maintains an inner git store for the private design documents of each checkout;
- launches Gradle wrappers for Minecraft projects;
- exposes a local HTTP API for the right-sidebar panel.

## Design boundaries / 设计边界

- Every route first passes the host's route admission
  (`ctx.connection.requestRejection`): the Host/Origin fence plus browser login
  state, the same admission the composition's own route-bearing plugins use. On
  hosts without the `connection` service (DSH < 0.2.2-rc.3) the loopback gate
  below is the security model, as before.
- The panel API is reachable only from a loopback page (`127.0.0.1`, `localhost`, `[::1]`) on the
  Host's expected port + a custom request header, and the `Origin` has to match the `Host`.
  Remote entries such as dsh-pocket cannot call it.
- Requests must be `application/json` and are size-capped.
- "Enter" only moves the session to a checkout that is already registered in this repository, never
  to an arbitrary path.
- The plugin never edits build files or project sources. Its write operations are: move the
  session directory, create a checkout, merge, and maintain the private-docs store.
- The model-facing tools can look and merge. They cannot create or discard checkouts.
- The plugin refuses to merge into the repository it lives in, so the tools cannot be used to turn
  the plugin into a back door.
- Merges are previewed with `git merge-tree --write-tree` before anything is written, and a
  conflicted merge is refused rather than left half-done.
- A rebase that fails is aborted, so the source checkout is never left mid-replay.

## Reporting / 报告问题

Please use GitHub Security Advisories:

<https://github.com/catoxide/dsh-worktree-board/security/advisories/new>

Do not open a public issue for a vulnerability that could lead to command execution or arbitrary
file access. Include the DSH version, the plugin version, and a minimal reproduction.
