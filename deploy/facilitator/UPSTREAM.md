# Upstream pin — reference facilitator

| | |
|---|---|
| Repo | https://github.com/DrVelvetFog/sui-x402-facilitator |
| License | Apache-2.0 © UIG Studios LLC. Files under `conformance/` are AGPL-3.0-or-later; our image does not include them |
| Pinned commit | `7b37727254dddd6e65d4612d5d60e9a9058bc430` |
| Commit date | 2026-12-25 ("fix(verify): refuse a payment whose coins were already spent") |
| Pinned on | 2026-12-25, after reading the changes since `05e076c` ([result](../../docs/status.md#known-upstream-issues)) |
| Vendored as | git submodule at `deploy/facilitator/upstream` — **unmodified** |

Rule: we never edit files under `upstream/`. All deploy config (Dockerfile,
Fly/Railway manifests, env) lives beside it in `deploy/facilitator/`.

## Update procedure

```sh
cd deploy/facilitator/upstream
git fetch origin && git log --oneline HEAD..origin/main   # review the diff first
git checkout <new-sha>
cd ../../..
git add deploy/facilitator/upstream
# then: update the table above, rebuild the image, re-run the smoke test
# (docs/facilitator-runbook.md), refresh packages/core/fixtures/ if /supported changed.
```

## Fresh clone

```sh
git submodule update --init deploy/facilitator/upstream
```
