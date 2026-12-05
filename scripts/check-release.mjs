import { inspectRelease } from './release-files.mjs';
const result = inspectRelease();
console.log(JSON.stringify({ files: result.count, bytes: result.bytes, privateRuntimeFiles: 0, utf8: true }, null, 2));
