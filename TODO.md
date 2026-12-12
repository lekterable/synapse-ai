# TODO

- [ ] papercut: tried `synapse blocks check --repos ~/.config/projects.yaml` from the README, expected a check across every listed repo, got ENOENT because the list is now `~/.config/projects.json`; the README, the `--help` example (`src/cli.tsx`) and a comment in `src/blocks.ts` still name `projects.yaml`; workaround: `synapse blocks check --repos ~/.config/projects.json` (the parser reads JSON) ^3e6d
