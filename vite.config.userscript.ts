import { LEARNING_PLATFORM_DOMAINS } from './const.ts';
import pkg from './package.json' with { type: 'json' };
import { inlineHotCssPlugin } from './tools/plugin/inline-hot-css.ts';
import {
  minifyCssHtmlPlugin,
  minifyImportedRawCssPlugin,
} from './tools/plugin/minify-css-html.ts';
import { scssLoadPaths } from './tools/scss-load-paths.ts';

import path from 'path';
import { defineConfig } from 'vite';
import monkey from 'vite-plugin-monkey';

const matches = [
  ...LEARNING_PLATFORM_DOMAINS.map((domain) => `https://${domain}/*`),
  'https://coreyadam8.github.io/copyguard/',
  'https://theajack.github.io/disable-devtool/',
  'https://blog.aepkill.com/demos/devtools-detector/',
];

// Tampermonkey userscript build: a single entry with no code-splitting, so
// the output is one self-contained file with no import statements - unlike
// the extension build (vite.config.ts), which shares chunks across multiple
// entries and would not work if pasted directly into a userscript manager.
export default defineConfig({
  plugins: [
    minifyCssHtmlPlugin(),
    minifyImportedRawCssPlugin(),
    inlineHotCssPlugin(),
    monkey({
      entry: 'src/main.ts',
      userscript: {
        name: '一些 TronClass 功能 - DEV',
        namespace: 'https://github.com/qmkc/ulearn-script',
        version: pkg.version,
        description:
          '移除頁腳、修復部份樣式、繞過下載限制、繞過快轉限制、繞過複製限制、繞過畫面切換檢測、繞過全螢幕檢測等等',
        license: 'MIT',
        author: 'MonkeyCat',
        match: matches,
        grant: [
          'GM_addStyle',
          'GM_setValue',
          'GM_getValue',
          'GM_deleteValue',
          'GM_listValues',
        ],
        'run-at': 'document-start',
      },
      build: {
        fileName: 'main.user.js',
      },
    }),
  ],
  resolve: {
    alias: {
      '@': path.resolve(import.meta.dirname, 'src'),
      '@@': path.resolve(import.meta.dirname, 'extension'),
    },
  },
  css: {
    preprocessorOptions: {
      scss: { loadPaths: scssLoadPaths },
    },
  },
  publicDir: false,
  build: {
    outDir: 'dist-userscript',
    emptyOutDir: true,
    minify: false,
  },
  oxc: {
    jsx: {
      importSource: 'preact',
    },
  },
});
