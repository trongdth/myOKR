import { Writable } from 'node:stream';

// Must be imported first by the CLI entrypoint so nothing writes to stdout
// and corrupts MCP JSON-RPC stdio framing.
const rawStdoutWrite = process.stdout.write.bind(process.stdout);

/** Exclusive stream writing to the real OS stdout for MCP JSON-RPC transport. */
export const mcpStdout = new Writable({
  write(chunk, _encoding, callback) {
    if (typeof chunk === 'string') {
      rawStdoutWrite(chunk, (err) => callback(err ?? undefined));
    } else {
      rawStdoutWrite(chunk as Uint8Array, (err) => callback(err ?? undefined));
    }
  },
});

const redirectToStderr = (...args: unknown[]): void => {
  console.error(...args);
};

console.log = redirectToStderr;
console.info = redirectToStderr;
console.debug = redirectToStderr;
console.dir = redirectToStderr;
console.dirxml = redirectToStderr;
console.table = redirectToStderr;

process.stdout.write = ((chunk: unknown, encoding?: unknown, cb?: unknown) => {
  const callback = typeof encoding === 'function' ? encoding : cb;
  if (typeof encoding === 'string') {
    return process.stderr.write(
      chunk as string | Uint8Array,
      encoding as BufferEncoding,
      callback as (() => void) | undefined,
    );
  }
  return process.stderr.write(
    chunk as string | Uint8Array,
    callback as (() => void) | undefined,
  );
}) as typeof process.stdout.write;
