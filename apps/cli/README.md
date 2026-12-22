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

## Live date-fns

The workspace entrypoint supplies the trusted date-fns adapter. Direct callers of `runCli` must explicitly supply in-process live ports. Config cannot load adapter code. Live execution is pinned to `Rahmat9009/safety-net-date-fns` and its separate SonarCloud project. `verify --level submission` still requires a separate submission-evidence port.

1. Set `dateFns.repoDir` to a trusted, clean mirror checkout and replace the example `targetRevision` with its full pinned SHA. Install its lockfile dependencies and the separate Stryker harness as documented in [the target adapter guide](../../packages/targets/README.md). Keep `.safetynet` outside the mirror. `dateFns.snapshot` points to a recorded scan (`schemaVersion: 1`, `revision`, `analysisId`, `issues` with Sonar text ranges). Omit `snapshot` to read SonarCloud at the pinned main analysis using `SONAR_TOKEN`.
2. Install Bubblewrap at `/usr/bin/bwrap`, an actual ELF `tirion` executable (not a script), and local Ollama with `qwen3:4b-instruct-2507-q4_K_M`. `dateFns.tirionBin` and `dateFns.ollamaBaseUrl` override `TIRION_BIN` and `OLLAMA_BASE_URL`. Both writers run offline in Bubblewrap, with at most 20 minutes each, further bounded by the shift deadline and (for Fixer) its permit. Omega and the writer proxy share the 108-request ledger; there is no paid fallback.
3. Mapping alone does not authorize a repair. Omit `dateFns.calibration` for inventory-only work, or point it at private operator-approved JSON with `schemaVersion: 1`, `revision`, and `cases`. Each case needs `issueKey`, `sourceHash` (SHA-256 of the pinned source), `contractId`, `decisionId`, `publicContract`, `baselineMs`, optional pinned runtime import `readPaths`, and 1–3 `faultControls` with positional `args` and a `mapping` (`originalFaultId` is the Stryker fingerprint; see `FaultMapping` for the logical mutation and named assertion fields). `challengeAxes` lists approved argument values per position for independent controller-side sampling; allow enough distinct non-public tuples for 32 comparisons plus reserves. Unapproved findings cannot reach a writer. No sample mutation, witness, or scope is treated as live calibration.
4. To publish, set `dateFns.publication.enabled` to `true` and supply the numeric ID of the target `.github/workflows/ci.yml` as `dateFns.publication.workflowId`. Export `SONAR_TOKEN` and the GitHub App variables in `.env.example`. Keep the RSA private key owner-only; the default is `~/.config/safety-net/github-app.pem`. Gatekeeper verifies the required target protections and polls the bound Actions attempt and SonarCloud analysis. It does not merge PRs.

```bash
npm run sn -- doctor --mode live --target date-fns
npm run sn -- discover --mode live --target date-fns
npm run sn -- plan --mode live --target date-fns --issue AaKCM8NXoyo25p_6uYWJ
npm run sn -- run --mode live --target date-fns --issue AaKCM8NXoyo25p_6uYWJ --shift-id gate-2
npm run sn -- resume --mode live --target date-fns --issue AaKCM8NXoyo25p_6uYWJ --run gate-2
npm run sn -- reconcile --mode live --target date-fns --case <case-id>
```

`--issue` is repeatable and overrides `dateFns.issueKeys`; omit both for the backlog. Set optional `excludeIssueKeys` in the config to omit findings even when explicitly selected. New shifts record configured exclusions and skip issues with published, merged, or unreconciled publication records in the same target repository and state directory. Resume with the same filter and pinned inputs. After a shift seals with a bound PR, repeat `reconcile` to check CI, SonarCloud, and eventually the exact merge on main. The sealed report is never rewritten.

Exit codes: `0` success, `2` usage, `3` prerequisites or authority, `4` state conflict, `5` evidence or policy failure, `130` interruption.
