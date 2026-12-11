---
category: Changed
---

- Build-time @oh-my-pi/pi-ai, pi-catalog, and pi-utils pins move from 19.4.10 to 19.4.11 on the root package and packages/llm-omp, with matching pnpm-workspace.yaml minimumReleaseAgeExclude rows retargeted to the exact 19.4.11 cohort. pnpm lock re-resolves that cohort to 19.4.11. Generated catalogs and extra-capabilities follow the new pin; row counts are unchanged (Antigravity CLI 9, factory-droid seed 84). The factory-droid USER_AGENT literal follows the pin (`omp/19.4.11`). No shim edit was required. 19.4.11 lists coding-agent breaking changes around `disabledExtensions` merging across config layers and the SDK `cfgDisabledExtensions` getter; this repo does not use them.

<!-- CN -->
- 构建期 @oh-my-pi/pi-ai、pi-catalog、pi-utils pin 在根目录与 packages/llm-omp 从 19.4.10 升到 19.4.11，并同步 pnpm-workspace.yaml 的 minimumReleaseAgeExclude 到精确的 19.4.11 这一组。pnpm lock 将该组重新解析到 19.4.11。生成的目录与 extra-capabilities 跟随新 pin；行数不变（Antigravity CLI 9，factory-droid seed 84）。factory-droid 的 USER_AGENT 字面量跟随 pin（`omp/19.4.11`）。无需修改 shim。19.4.11 的 coding-agent 破坏性变更涉及 `disabledExtensions` 跨配置层合并，以及 SDK 的 `cfgDisabledExtensions` 只读 getter；本仓库未使用。
