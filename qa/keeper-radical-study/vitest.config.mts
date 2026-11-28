import { resolve } from 'node:path';
const root = resolve(import.meta.dirname, '../..');
export default {
  root,
  resolve: { alias: {
    '@coc-room/protocol': resolve(root, 'packages/protocol/src/index.ts'),
    'vitest': resolve(root, 'apps/desktop/node_modules/vitest/dist/index.js'),
    'fflate': resolve(root, 'apps/desktop/node_modules/fflate/esm/browser.js'),
    '@tauri-apps/api/core': resolve(root, 'apps/desktop/node_modules/@tauri-apps/api/core.js'),
    'zod': resolve(root, 'apps/desktop/node_modules/zod/index.js'),
  } },
  test: { include: ['qa/keeper-radical-study/fixtures.test.ts'], testTimeout: 30_000 },
};
