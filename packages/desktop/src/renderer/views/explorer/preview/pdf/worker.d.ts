// pdf.js's worker module ships no types. Only pdf.document.test.ts imports it,
// to run the worker's handler in Node's one thread; the app loads it by URL.
declare module 'pdfjs-dist/legacy/build/pdf.worker.mjs' {
  export const WorkerMessageHandler: unknown;
}
