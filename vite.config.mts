import { fileURLToPath } from 'node:url';
import { defineConfig, type Plugin } from 'vite';

function inlineBoardDocument(): Plugin {
  return {
    name: 'waveboard-inline-document',
    transformIndexHtml: {
      order: 'post',
      handler(html, { bundle }) {
        if (!bundle) return html;
        const name = (url: string) => url.replace(/^\.?\//, '');
        const used: string[] = [];
        const inlined = html
          .replace(/<script\b[^>]*\bsrc="([^"]+)"[^>]*><\/script>/g, (_tag, url: string) => {
            const file = name(url);
            const entry = bundle[file];
            if (entry?.type !== 'chunk') throw new Error(`Missing board script ${file}`);
            used.push(file);
            return `<script type="module">${entry.code.replace(/<\/script/gi, '<\\/script')}</script>`;
          })
          .replace(/<link\b[^>]*\brel="stylesheet"[^>]*\bhref="([^"]+)"[^>]*>/g, (_tag, url: string) => {
            const file = name(url);
            const entry = bundle[file];
            if (entry?.type !== 'asset') throw new Error(`Missing board stylesheet ${file}`);
            used.push(file);
            return `<style>${String(entry.source).replace(/<\/style/gi, '<\\2f style')}</style>`;
          });
        if (used.length !== 2 || Object.keys(bundle).some((file) => !used.includes(file))) {
          throw new Error('The board build must contain one script and one stylesheet');
        }
        for (const file of used) delete bundle[file];
        return inlined;
      },
    },
  };
}

const root = fileURLToPath(new URL('./web', import.meta.url));

export default defineConfig({
  root,
  base: './',
  plugins: [inlineBoardDocument()],
  build: {
    outDir: '../dist/web',
    emptyOutDir: true,
    cssCodeSplit: false,
    assetsInlineLimit: Infinity,
    modulePreload: false,
    rollupOptions: { output: { inlineDynamicImports: true } },
  },
});
