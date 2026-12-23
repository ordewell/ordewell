import { defineConfig } from 'tsup';

/**
 * The iOS app's session page (ios/App/Web/, which git ignores): one script and
 * one stylesheet, everything in them, since the page they run beside can load
 * nothing. `npm run build:phone` writes them; ios/README.md says when.
 */
export default defineConfig({
  entry: { session: 'src/phone/main.tsx' },
  outDir: process.env.ORDEWELL_PHONE_OUT ?? '../../ios/App/Web',
  format: 'iife',
  globalName: 'ordewellPhone',
  platform: 'browser',
  target: 'safari18',
  noExternal: [/.*/],
  minify: true,
  clean: true,
  dts: false,
  define: { 'process.env.NODE_ENV': '"production"' },
  outExtension: () => ({ js: '.js' }),
  tsconfig: 'tsconfig.build.json',
  esbuildPlugins: [{
    // Core's browser-safe entry shares a chunk that names `path` for its Node
    // callers. Vite gives Desktop's renderer an empty module for it; so does this.
    name: 'no-node-path',
    setup(build) {
      build.onResolve({ filter: /^(node:)?path$/ }, () => ({ path: 'path', namespace: 'absent' }));
      build.onLoad({ filter: /.*/, namespace: 'absent' }, () => ({ contents: 'module.exports = {};' }));
    },
  }],
  esbuildOptions(options) {
    options.jsx = 'automatic';
    // The app loads it as text: no byte of it may depend on a charset.
    options.charset = 'ascii';
    options.legalComments = 'none';
  },
});
