// The test config reads this ESM-bundled worker URL import as plain text, so it needs a type.
declare module "elkjs/lib/elk-worker.min.js?url" {
  const workerUrl: string;
  export default workerUrl;
}
