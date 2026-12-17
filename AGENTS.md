# Repository contribution rules

**结论：每项架构、分析、API、引擎或 V&V 变更都必须同时满足三件事：落在正确的所有权边界，更新可追溯的本体事实，并由对应的接受 / 拒绝证据验证。**

按以下顺序审查：先用[架构与工程实践](README.md#架构与工程实践)定位责任边界，再根据变更类型选择测试与 V&V 门禁，最后检查文档、事实和源码证据是否保持一致。

- Review architecture, pass, analysis, API, engine and V&V changes against the [ontology](ontology/README.md).
- Update affected [facts](ontology/facts/cj-facts.ttl) with source evidence in the same change.
- Exercise both acceptance and refusal for a new guard.
- Review runtime changes against the [proof boundaries](docs/engine-verification.md).
