/**
 * Generated Devin model table — do not edit by hand.
 *
 * Source: `@oh-my-pi/pi-catalog@19.4.8` `src/models.json` key `devin`
 * (1 rows, sha256:39f9fd1a798c84bfe7bd48c23c3bb28f8a7039a8b49973d1fe1f139511eaaca9). Regenerate with `pnpm -C packages/llm-omp run generate:catalog`.
 *
 * The drift gate in `tests/build-devin.test.ts` pins the same package version
 * and source hash, so an omp bump fails there before this table can describe
 * the wrong models.
 *
 * Each row carries the resolved `compat` trio and the `reasoning` flag the
 * transport dereferences, and no field the wire never reads.
 *
 * @module dsh-llm-omp-transports/catalog/devin
 */
import type { DevinModelRow } from '../omp.js'

/** Provenance of {@link DEVIN_MODELS}. */
export const DEVIN_CATALOG_SOURCE = {
  package: '@oh-my-pi/pi-catalog',
  version: '19.4.8',
  file: 'src/models.json',
  key: 'devin',
  sourceHash: 'sha256:39f9fd1a798c84bfe7bd48c23c3bb28f8a7039a8b49973d1fe1f139511eaaca9',
  rowCount: 1,
} as const

/** Every Devin model the pinned catalog serves, sorted by id. */
export const DEVIN_MODELS: readonly DevinModelRow[] = [
  {
    "id": "swe-1-6",
    "name": "SWE-1.6",
    "baseUrl": "https://server.codeium.com",
    "contextWindow": 200000,
    "maxTokens": 128000,
    "input": [
      "text"
    ],
    "cost": {
      "input": 0,
      "output": 0,
      "cacheRead": 0,
      "cacheWrite": 0
    },
    "reasoning": true,
    "compat": {
      "trustExplicitThinkingOnly": true,
      "modelRouter": false,
      "supportsParallelToolCalls": true
    }
  },
]
