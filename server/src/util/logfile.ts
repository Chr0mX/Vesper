import fs from 'node:fs';
import path from 'node:path';

const MAX_BYTES = 10 * 1024 * 1024;

/**
 * Copies everything written to stdout and stderr into <dir>/server.log, with a timestamp at the
 * start of each line, keeping one rotated file (server.log.1). Used when Vesper runs as a
 * background task, where there is no console to read. Console output is kept when one exists;
 * a missing console (a task without a window) must not stop the server, so its errors are ignored.
 */
export function teeOutputToFile(dir: string): string {
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, 'server.log');
  let fd = -1;
  let size = 0;
  const open = () => {
    try {
      if (fs.existsSync(file) && fs.statSync(file).size >= MAX_BYTES) fs.renameSync(file, `${file}.1`);
    } catch {
      /* keep appending to the current file */
    }
    fd = fs.openSync(file, 'a');
    size = fs.fstatSync(fd).size;
  };
  open();
  let atLineStart = true;
  const append = (text: string) => {
    let out = '';
    for (const part of text.split(/(?<=\n)/)) {
      if (!part) continue;
      if (atLineStart) out += `${new Date().toISOString()} `;
      out += part;
      atLineStart = part.endsWith('\n');
    }
    const buf = Buffer.from(out, 'utf8');
    try {
      fs.writeSync(fd, buf);
      size += buf.length;
      if (size >= MAX_BYTES) {
        fs.closeSync(fd);
        open();
      }
    } catch {
      /* a full disk must not take the server down with it */
    }
  };
  for (const stream of [process.stdout, process.stderr]) {
    stream.on('error', () => undefined);
    const original = stream.write.bind(stream) as (...a: unknown[]) => boolean;
    stream.write = ((chunk: unknown, ...rest: unknown[]) => {
      const encoding = typeof rest[0] === 'string' ? (rest[0] as BufferEncoding) : 'utf8';
      append(typeof chunk === 'string' ? Buffer.from(chunk, encoding).toString('utf8') : Buffer.from(chunk as Uint8Array).toString('utf8'));
      try {
        return original(chunk, ...rest);
      } catch {
        return true;
      }
    }) as typeof stream.write;
  }
  return file;
}
