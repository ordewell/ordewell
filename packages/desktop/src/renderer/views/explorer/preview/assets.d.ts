// Vite's `?url` import: a file of a package emitted as an asset of the app and
// served from its own origin, such as pdf.js's worker (script-src 'self').
declare module '*?url' {
  const url: string;
  export default url;
}
