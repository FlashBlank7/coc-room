import { resolve } from 'node:path';
const root = resolve(import.meta.dirname, '../..');
const variant = process.env.COC_COST_VARIANT || 'new';
const impl = resolve(root, '.tmp/keeper-cost-study', variant === 'old' ? 'baseline' : variant === 'new' ? 'candidate' : `candidate-${variant}`);
export default {
  root,
  resolve: { alias: {
    '@coc-room/protocol': resolve(impl, 'packages/protocol/src/index.ts'),
    '@study-engine': resolve(impl, 'apps/desktop/src/ai/solo-keeper-engine.ts'),
    '@study-contract': resolve(impl, 'apps/desktop/src/ai/solo-keeper-contract.ts'),
    '@study-provider': resolve(impl, 'apps/desktop/src/ai/solo-keeper-provider.ts'),
    '@study-investigator': resolve(impl, 'apps/desktop/src/ai/table-investigator-provider.ts'),
    'vitest': resolve(root, 'apps/desktop/node_modules/vitest/dist/index.js'),
    'fflate': resolve(root, 'apps/desktop/node_modules/fflate/esm/browser.js'),
  } },
  test: { include: ['qa/keeper-cost-study/paired.test.ts'], testTimeout: 30_000 },
};
