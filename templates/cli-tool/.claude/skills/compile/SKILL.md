---
name: compile
description: Compile the CLI to a standalone binary and check that it runs.
---

1. `bun run compile auto` builds for this machine, `bun run compile all` for every platform.
2. Run the binary for this machine with `version`.
3. If it fails, look at the entrypoint (`scripts/entrypoint.ts`), the target and the `--define`s in
   `scripts/compile/`.

Report the paths of the binaries.
