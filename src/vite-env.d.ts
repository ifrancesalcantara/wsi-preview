// Vite's worker import, used by src/worker/index.ts (bundled as an inline blob: worker).
declare module '*?worker&inline' {
  const WorkerConstructor: new () => Worker;
  export default WorkerConstructor;
}
