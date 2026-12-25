import { defineConfig } from 'tsup';

export default defineConfig({
  // `protocol` is its own entry so a host can take the message types and the
  // patch helpers without the React half of the package; `host` likewise, for
  // the view assembly a host runs; `design` so a host drawing only the chat
  // never bundles Lucide; `mermaid` so hosts lazy-load Mermaid without pulling
  // it into the main chat or phone bundles.
  entry: {
    index: 'src/index.ts',
    protocol: 'src/protocol.ts',
    host: 'src/host.ts',
    design: 'src/design.ts',
    mermaid: 'src/mermaid/index.ts',
  },
  format: ['cjs', 'esm'],
  dts: true,
  sourcemap: true,
  clean: true,
  // Each host bundles React once; a copy inside this package would be a
  // second React whose hooks fail against the host's renderer. `mermaid` stays
  // external so host bundlers code-split the dynamic import into its own chunk.
  external: ['react', 'react-dom', '@ordewell/core', 'lucide-react', 'mermaid'],
  tsconfig: 'tsconfig.build.json',
  esbuildOptions(options) {
    options.jsx = 'automatic';
  },
});
