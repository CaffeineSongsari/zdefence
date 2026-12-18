/* R3 QA-only Vite config: serve current sources without HMR/file watching so
 * parallel product edits from other teams cannot reload the page mid-audit. */
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');

export default {
  root,
  base: './',
  server: {
    hmr: false,
    watch: {
      ignored: ['**/*'],
    },
  },
};
