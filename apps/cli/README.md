# Safety Net CLI and read-only dashboard

Run commands from the repository root after `npm ci`. Copy `safety-net.example.json` to the Git-ignored `safety-net.local.json`, or pass `--config` explicitly. CLI options override that config, then exported `SAFETY_NET_MODE` and `SAFETY_NET_STATE_DIR` supply defaults. `.env.example` is a template; the CLI does not load it automatically.

```bash
npm run sn -- doctor --mode local
npm run sn -- plan --target boundary --hours 7 --json
npm run sn -- run --mode local --fixture boundary --shift-id local-example
npm run sn -- status --run local-example
npm run sn -- report --run local-example
npm run sn -- verify --run local-example --level local
npm run sn -- serve --run local-example
npm run sn -- drill --scenario pr-pending
```

The boundary command runs the real durable shift queue and Omega case controller with an explicitly synthetic control. It checks the boundary without authorizing a repair, running a model, or claiming mutation proof. The PR-pending drill kills a Gatekeeper child after the fixture service accepts PR creation, then resumes against the same database and checks for duplicate effects. It never uses a live destination. Each mode has its own database and bundle tree. The dashboard reads verified **sealed** evidence only; its event cursor pages an existing timeline, not private in-progress state.

`discover --target date-fns` requires a local recorded scan and pinned checkout (`dateFns.repoDir`, `dateFns.targetRevision`, `dateFns.snapshot`). Mapping a location does not authorize writing to it. A trusted host can call `runCli` with in-process `LivePorts` to supply production cases, calibration, publication reconciliation, and submission-evidence checks. The standalone entrypoint does not assume this authority or accept executable adapter paths from config. It refuses live execution without those ports. `verify --level submission` never treats a locally verified bundle as a qualified live submission.

Exit codes: `0` success, `2` usage, `3` prerequisites or authority, `4` state conflict, `5` evidence or policy failure, `130` interruption.
