import fs from 'fs';

// Membungkus fs.ReadStream menjadi Web ReadableStream yang aman terhadap
// pembatalan request (mis. scrubbing HTTP Range pada elemen <video>) sehingga
// mencegah uncaught ERR_INVALID_STATE dan kebocoran file handle EBUSY di Windows.
export function createFileWebStream(
  filePath: string,
  range?: { start: number; end: number }
): ReadableStream<Uint8Array> {
  const nodeStream = range
    ? fs.createReadStream(filePath, { start: range.start, end: range.end })
    : fs.createReadStream(filePath);

  let closed = false;

  const destroySafely = () => {
    closed = true;
    try {
      nodeStream.destroy();
    } catch {
      // Abaikan
    }
  };

  return new ReadableStream<Uint8Array>({
    start(controller) {
      nodeStream.on('data', (chunk: string | Buffer) => {
        if (closed) {
          destroySafely();
          return;
        }
        try {
          const bytes = typeof chunk === 'string' ? Buffer.from(chunk) : chunk;
          controller.enqueue(new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength));
        } catch {
          destroySafely();
        }
      });

      nodeStream.on('end', () => {
        if (closed) return;
        closed = true;
        try {
          controller.close();
        } catch {
          // Abaikan jika controller sudah ditutup
        }
      });

      nodeStream.on('error', (err) => {
        if (closed) return;
        closed = true;
        try {
          controller.error(err);
        } catch {
          // Abaikan jika controller sudah ditutup
        }
      });
    },
    cancel() {
      destroySafely();
    },
  });
}
