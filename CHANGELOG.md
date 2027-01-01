# Changelog

## [0.6.0](https://github.com/vikramsg/evals/compare/v0.5.0...v0.6.0) (2027-01-01)


### ⚠ BREAKING CHANGES

* **api:** /api/run* is now /api/runs*, /api/schema/suite is /api/schemas/benchmark, and POST /api/calibrate requires `kind`.
* **cli:** `Definition`, `evals run` and `/api/schema/definition` are removed; suites, the config and candidate files replace them. Earlier run directories and `run.json` files are not read.

### Features

* **api:** unify all actions under /api/ with typestate runs, trials and thin CLI sugar ([#57](https://github.com/vikramsg/evals/issues/57)) ([e2a79b2](https://github.com/vikramsg/evals/commit/e2a79b274c1e5e691ea00a44c58020080b88a6c9))
* **cli:** decouple suite, harness config and candidates with pilot, search, compare and resume ([#51](https://github.com/vikramsg/evals/issues/51)) ([1bcff85](https://github.com/vikramsg/evals/commit/1bcff85c9d48c580bb3f3d30554d5e05c6f9d5e9))
* **skill:** align docs and agent-eval skill with benchmark and unified API ([#58](https://github.com/vikramsg/evals/issues/58)) ([7a51fdf](https://github.com/vikramsg/evals/commit/7a51fdf0b518b9e4520ad9423a612b6f457af387))
* **skill:** overhaul agent-eval workflow and align docs with suite CLI ([#52](https://github.com/vikramsg/evals/issues/52)) ([0f0a889](https://github.com/vikramsg/evals/commit/0f0a88989c708294e1eff2591bb45117ea44e5ae))


### Bug Fixes

* **docs:** break walls of text in docs and agent-eval skill into scannable lists ([#55](https://github.com/vikramsg/evals/issues/55)) ([24a3201](https://github.com/vikramsg/evals/commit/24a32017da6ef47b317d8e6441d95e8c9b398c03))
* **skill:** require GEPA diffs in reports and add scannable writing rules ([#60](https://github.com/vikramsg/evals/issues/60)) ([ed03bf6](https://github.com/vikramsg/evals/commit/ed03bf69a70c2a11b303c9d65f849884e78c4def))


### Performance Improvements

* **run:** pool trials across tasks and overlap blind judging ([#50](https://github.com/vikramsg/evals/issues/50)) ([3a24199](https://github.com/vikramsg/evals/commit/3a2419904790a19e9736db56d1e9546c38b47e6a))

## [0.5.0](https://github.com/vikramsg/evals/compare/v0.4.0...v0.5.0) (2026-12-29)


### ⚠ BREAKING CHANGES

* **optimize:** `ContextOptimization` no longer accepts `optimizer` or `ace`. An `optimization` is a strict object of `maxProposals`, `trialsPerProposal` and `editablePaths`, and any other key, including `optimizer: "gepa"`, fails to parse.

### Bug Fixes

* **optimize:** pass problem to GEPA and bottleneck critic feedback ([#47](https://github.com/vikramsg/evals/issues/47)) ([f3278e2](https://github.com/vikramsg/evals/commit/f3278e28dc29c8f5d5551e82171de2577ade8f98))


### Code Refactoring

* **optimize:** remove ACE and Ax references ([#49](https://github.com/vikramsg/evals/issues/49)) ([0454c6f](https://github.com/vikramsg/evals/commit/0454c6fa1abd3fe552304f8f23475cfbcfd26615))

## [0.4.0](https://github.com/vikramsg/evals/compare/v0.3.0...v0.4.0) (2026-12-29)


### ⚠ BREAKING CHANGES

* **harness:** `environment.sessionModel` is removed. A definition names its session agent and model in `execution.harness`, either `{ kind: "opencode", model, agent, permissions }` or `{ kind: "agy", model, permissions }`; `environment` holds only the judge and optimizer `model`. `run.json` records `execution.harness` with `execution.sessionTimeoutMinutes`, and `environment.session` holds only `maxStepsPerSession`.

### Features

* **harness:** run task sessions on OpenCode or agy (ACP) ([#42](https://github.com/vikramsg/evals/issues/42)) ([2a1ef4f](https://github.com/vikramsg/evals/commit/2a1ef4fdf577e13d5d81c16012d51ee219a6a5e1))


### Bug Fixes

* **session:** record OpenCode failure reason and retry failed sessions once ([#36](https://github.com/vikramsg/evals/issues/36)) ([17f9938](https://github.com/vikramsg/evals/commit/17f99385ca57ce80a2ea029c7db37da634cf6eee))

## [0.3.0](https://github.com/vikramsg/evals/compare/v0.2.0...v0.3.0) (2026-12-28)


### Features

* **calibrate:** add Case model and evals calibrate command ([#32](https://github.com/vikramsg/evals/issues/32)) ([391af4f](https://github.com/vikramsg/evals/commit/391af4fd29ee62ac52f36ce9cfc32b2b04a09274))
* require problem statement, report per-check pass counts and pilot guardrail check ([#34](https://github.com/vikramsg/evals/issues/34)) ([248f76e](https://github.com/vikramsg/evals/commit/248f76eebd8a77c3c0dcf0a83f6e2a54296b30b9))
* **sandbox:** add stand-in commands and a stand-in gh for task sessions ([#27](https://github.com/vikramsg/evals/issues/27)) ([f647ca6](https://github.com/vikramsg/evals/commit/f647ca6eb70fc9475d3cb8ab1f8b5b8a19b2e387))


### Bug Fixes

* tighten README install and agent-eval skill ([#35](https://github.com/vikramsg/evals/issues/35)) ([1b6adee](https://github.com/vikramsg/evals/commit/1b6adee9dc5dedb9dbbf609494928ebf3d583170))

## [0.2.0](https://github.com/vikramsg/evals/compare/v0.1.3...v0.2.0) (2026-12-28)


### Features

* **opencode:** unify model calls and sandbox auth on OpenCode SDK ([#17](https://github.com/vikramsg/evals/issues/17)) ([821aa7b](https://github.com/vikramsg/evals/commit/821aa7bef0d3a3d480dfdb4099bf97b2f9700d99))
* **optimize:** add OpenCode SDK GEPA and ACE optimizers ([#18](https://github.com/vikramsg/evals/issues/18)) ([462e8ad](https://github.com/vikramsg/evals/commit/462e8ad55668df4ad8ff4ba1ea56dcc3bc37afa2))


### Bug Fixes

* **skill:** move problem statement guidance into workflow reference ([#25](https://github.com/vikramsg/evals/issues/25)) ([5cf6e3f](https://github.com/vikramsg/evals/commit/5cf6e3fd401d85bde9cbd649e3049f9776926345))

## [0.1.3](https://github.com/vikramsg/evals/compare/v0.1.2...v0.1.3) (2026-12-27)


### Bug Fixes

* **release:** publish with npm CLI so package README renders on npmjs ([#14](https://github.com/vikramsg/evals/issues/14)) ([a54eb49](https://github.com/vikramsg/evals/commit/a54eb498928fb4d3b1815deb0851e2e933daf6cc))

## [0.1.2](https://github.com/vikramsg/evals/compare/v0.1.1...v0.1.2) (2026-12-27)


### Bug Fixes

* **release:** remove macOS gate from release workflow ([#12](https://github.com/vikramsg/evals/issues/12)) ([c7e36f5](https://github.com/vikramsg/evals/commit/c7e36f5f22df898ddb43825cdce3b8f7249e1c61))

## [0.1.1](https://github.com/vikramsg/evals/compare/v0.1.0...v0.1.1) (2026-12-27)


### Bug Fixes

* **release:** publish via npm OIDC trusted publishing without static token ([#10](https://github.com/vikramsg/evals/issues/10)) ([2ec063d](https://github.com/vikramsg/evals/commit/2ec063d3272182712cdce09f5cf0b5bb0fe53610))

## 0.1.0 (2026-12-27)


### Features

* prepare 0.1.0 initial release and scope changelog to standalone repo ([#7](https://github.com/vikramsg/evals/issues/7)) ([13fd401](https://github.com/vikramsg/evals/commit/13fd4013d7656bad4974e924cbb396275fb53e1d))
