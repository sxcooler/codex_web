import {dirname, relative, sep} from 'node:path';
import {fileURLToPath} from 'node:url';

// A linked worktree can load Streamdown from a parent node_modules.
const dist = dirname(fileURLToPath(import.meta.resolve('streamdown')));
export default {
  content: [`${relative(import.meta.dirname, dist).split(sep).join('/')}/*.js`],
};
