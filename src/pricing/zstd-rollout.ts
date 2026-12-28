import { createReadStream } from "node:fs";
import { Readable } from "node:stream";
import { constants, createZstdDecompress } from "node:zlib";

// Node 22's one-shot decoder can ignore trailing frames or accept an
// incomplete final block. Delimit each frame per RFC 8878 §3.1, then let
// libzstd decode and verify its contents. No decompressed file is created.
class FrameReader {
  private remaining: Buffer = Buffer.alloc(0);

  constructor(private readonly chunks: AsyncIterator<Buffer>) {}

  async available(): Promise<boolean> {
    while (!this.remaining.length) {
      const next = await this.chunks.next();
      if (next.done) return false;
      this.remaining = next.value;
    }
    return true;
  }

  async take(length: number): Promise<Buffer> {
    if (length <= this.remaining.length) {
      const bytes = this.remaining.subarray(0, length);
      this.remaining = this.remaining.subarray(length);
      return bytes;
    }
    const result = Buffer.allocUnsafe(length);
    let offset = 0;
    while (offset < length) {
      if (!await this.available()) throw new Error("Truncated compressed rollout");
      const size = this.remaining.copy(result, offset, 0, length - offset);
      this.remaining = this.remaining.subarray(size);
      offset += size;
    }
    return result;
  }

  async *frame(magic: Buffer) {
    const descriptor = await this.take(1);
    const flags = descriptor[0];
    const single = Boolean(flags & 32);
    const size = [single ? 1 : 0, 2, 4, 8][flags >> 6];
    const extra = (single ? 0 : 1) + [0, 1, 2, 4][flags & 3] + size;
    yield Buffer.concat([magic, descriptor, await this.take(extra)]);
    for (;;) {
      const header = await this.take(3);
      const value = header.readUIntLE(0, 3);
      const type = (value >> 1) & 3;
      const length = value >> 3;
      if (type === 3 || length > 128 * 1024) throw new Error("Invalid compressed block");
      yield header;
      if (length || type === 1) yield await this.take(type === 1 ? 1 : length);
      if (value & 1) break;
    }
    if (flags & 4) yield await this.take(4);
  }
}

async function* decode(file: string, limit: number) {
  const input = createReadStream(file, { highWaterMark: 256 * 1024 });
  const reader = new FrameReader(input[Symbol.asyncIterator]());
  let bytes = 0, line = 0, frames = 0;
  try {
    while (await reader.available()) {
      const magic = await reader.take(4);
      const id = magic.readUInt32LE();
      if (id >= 0x184d2a50 && id <= 0x184d2a5f) {
        let skip = (await reader.take(4)).readUInt32LE();
        while (skip) skip -= (await reader.take(Math.min(skip, 65536))).length;
        continue;
      }
      if (id !== 0xfd2fb528) throw new Error("Invalid compressed rollout");
      const stream = Readable.from(reader.frame(magic), { objectMode: false }).compose(
        createZstdDecompress({ chunkSize: 128 * 1024, params: { [constants.ZSTD_d_windowLogMax]: 27 } }),
      );
      for await (const chunk of stream) {
        const data = chunk as Buffer;
        bytes += data.length;
        if (bytes > limit) throw new Error("Compressed rollout exceeds the decoded size limit");
        let offset = 0;
        while (offset < data.length) {
          const newline = data.indexOf(10, offset);
          line += (newline === -1 ? data.length : newline) - offset;
          if (line > 32 * 1024 * 1024) throw new Error("Compressed rollout line too large");
          if (newline === -1) break;
          offset = newline + 1;
          line = 0;
        }
        yield data;
      }
      frames++;
    }
    if (!frames) throw new Error("Missing compressed rollout");
  } finally {
    input.destroy();
  }
}

export function compressedRollout(file: string, limit = 8 * 1024 ** 3): Readable {
  return Readable.from(decode(file, limit), { objectMode: false }).setEncoding("utf8");
}
