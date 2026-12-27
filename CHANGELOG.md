# Changelog

## 1.0.0 (2026-12-27)


### Features

* **evals:** add ACE search and portable agent evals ([#701](https://github.com/vikramsg/evals/issues/701)) ([b179026](https://github.com/vikramsg/evals/commit/b179026a39852cbc2047205fbeedf61eeb2efbb4))
* **evals:** add question-asking experiment and calibrated candidates ([#695](https://github.com/vikramsg/evals/issues/695)) ([bb45e11](https://github.com/vikramsg/evals/commit/bb45e11e0d9867190caa78407f1c5cb4c96f3aef))
* **evals:** bundle the agent-eval skill ([#728](https://github.com/vikramsg/evals/issues/728)) ([415d8ce](https://github.com/vikramsg/evals/commit/415d8ce5df6317884a223d9f841779456efefae3))
* **evals:** compare context changes with blind judgments ([#630](https://github.com/vikramsg/evals/issues/630)) ([eb20011](https://github.com/vikramsg/evals/commit/eb2001159fe04bc0a58d19b785c63e75c21a937e))
* **evals:** evaluate reviewer precision on unsupported setups and backwards compatibility ([#659](https://github.com/vikramsg/evals/issues/659)) ([06935a9](https://github.com/vikramsg/evals/commit/06935a982ffcc1a81574a4fd6146f55e26a965ce))
* **evals:** evaluate scope in handoff briefs ([#641](https://github.com/vikramsg/evals/issues/641)) ([92f85bc](https://github.com/vikramsg/evals/commit/92f85bcde2104fba27ec401eebc89be0c35ad85e))
* **evals:** expose blind judge calibration ([#727](https://github.com/vikramsg/evals/issues/727)) ([a57dc41](https://github.com/vikramsg/evals/commit/a57dc41a8f01f8227ef14dc61765d33b079bfeae))
* **evals:** expose read-only run inspection ([#726](https://github.com/vikramsg/evals/issues/726)) ([9f56e6f](https://github.com/vikramsg/evals/commit/9f56e6fd35d5075de67d70db933bbb38ad913c4a))
* **evals:** gate final comparison on search win, early-stop at perfect score, and tag precision/recall checks ([#660](https://github.com/vikramsg/evals/issues/660)) ([be4d090](https://github.com/vikramsg/evals/commit/be4d09027ce53ff87944f379305781e97d2f2f36))
* **evals:** load application config at the CLI boundary ([#734](https://github.com/vikramsg/evals/issues/734)) ([153d306](https://github.com/vikramsg/evals/commit/153d306df923cd0c296db9d6953aa391cc0eab28))
* **evals:** log run progress with pino ([#651](https://github.com/vikramsg/evals/issues/651)) ([5a1babb](https://github.com/vikramsg/evals/commit/5a1babb8c18edc89a80718fc70df9847fef490e6))
* **evals:** optimize review context with Ax ([#633](https://github.com/vikramsg/evals/issues/633)) ([3ef2b78](https://github.com/vikramsg/evals/commit/3ef2b786b72b2dde95ff1f08cbd8beff0ea4ce4f))
* **evals:** provide pinned upstream Git repositories to trials ([#644](https://github.com/vikramsg/evals/issues/644)) ([2bcbcab](https://github.com/vikramsg/evals/commit/2bcbcab35b2ebaf2a7271cd307704881b79ea9f7))
* **evals:** replace relay with selective allowlist, claude-agent sub, seeded turns, and question stop ([#694](https://github.com/vikramsg/evals/issues/694)) ([acf8a94](https://github.com/vikramsg/evals/commit/acf8a941d6956d3131941441ed1122461b57d1ed))
* **evals:** run isolated trials ([#629](https://github.com/vikramsg/evals/issues/629)) ([db6be0c](https://github.com/vikramsg/evals/commit/db6be0c8d0ba1ca4da87c92732f3590bfb97d7c6))
* **evals:** search across tasks with per-task fixtures and decide on a holdout ([#648](https://github.com/vikramsg/evals/issues/648)) ([adc6515](https://github.com/vikramsg/evals/commit/adc6515ace5c5ffe754251d22bdb0eee06e35079))
* **evals:** stop a session when a file appears ([#640](https://github.com/vikramsg/evals/issues/640)) ([b21afaf](https://github.com/vikramsg/evals/commit/b21afaf59e0be50f5f8f47dece67ad5169476bc3))
* **evals:** update API commands and install bundled skills ([#733](https://github.com/vikramsg/evals/issues/733)) ([46a73d0](https://github.com/vikramsg/evals/commit/46a73d04682409b71334a7de53a691056aa33b4b))


### Bug Fixes

* **evals:** give Ax feedback only on failed required checks ([#642](https://github.com/vikramsg/evals/issues/642)) ([55eb153](https://github.com/vikramsg/evals/commit/55eb1537732924edb83c342c130175466cf3e7ae))
* **evals:** prevent JSON-quoted Ax proposals and store raw runs in .agents/evals ([#658](https://github.com/vikramsg/evals/issues/658)) ([11d3dcb](https://github.com/vikramsg/evals/commit/11d3dcb4b01b2bbc8164e336c8569d756607176c))
* **evals:** retry a judge reply that is not valid JSON ([#654](https://github.com/vikramsg/evals/issues/654)) ([d08a1e2](https://github.com/vikramsg/evals/commit/d08a1e26679b25cdda72552d52c7bd20de98f723))
* **evals:** use strict json_schema for judge verdicts ([#665](https://github.com/vikramsg/evals/issues/665)) ([41014b3](https://github.com/vikramsg/evals/commit/41014b310a666862771c42a5e98dbbc348717ef0))
