---
category: Changed
---

- Upgrade the `@deepseek-ai/dsh-*` peer and devDependency surface on the root package and `packages/llm-omp` to `0.3.0-rc.3`; `@deepseek-ai/cordis` stays on `~4.2.0` (resolves to `4.2.1`) and `@deepseek-ai/schemastery` on `~3.20.0` (resolves to `3.20.1`). No source change: `0.3.0-rc.3` is additive on the surface these packages consume (user-question timeouts, optional working-directory/tool-registry config, Chat preset tool narrowing, CUA defaults), with no breaking change.

<!-- CN -->
- 根包与 `packages/llm-omp` 的 `@deepseek-ai/dsh-*` peer/devDependency 升级到 `0.3.0-rc.3`；`@deepseek-ai/cordis` 保持 `~4.2.0` 范围（解析到 `4.2.1`），`@deepseek-ai/schemastery` 保持 `~3.20.0` 范围（解析到 `3.20.1`）。无源码改动：`0.3.0-rc.3` 对这些包消费的面均为新增或非触达改动（user-questions 超时、working-directory/tool-registry 可选配置、Chat preset 工具收窄、CUA 默认值），无破坏性变更。
