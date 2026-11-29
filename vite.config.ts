import { defineConfig } from 'vite';
import tailwindcss from '@tailwindcss/vite';
export default defineConfig({ plugins:[tailwindcss()], optimizeDeps:{include:['react-dom']}, server:{host:'127.0.0.1',watch:{ignored:['**/.local/**','**/.worktrees/**','**/releases/**']}}, build:{target:'es2022'} });
