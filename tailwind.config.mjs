import {dirname, relative, sep} from 'node:path';
import {fileURLToPath} from 'node:url';

// A linked worktree can load Streamdown from a parent node_modules.
export default {
  content: ['streamdown', '@streamdown/mermaid'].map(name => {
    const dist = dirname(fileURLToPath(import.meta.resolve(name)));
    return `${relative(import.meta.dirname, dist).split(sep).join('/')}/*.js`;
  }),
};
