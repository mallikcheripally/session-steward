import { once } from "node:events";
import { createReadStream, createWriteStream } from "node:fs";
import { promises as fs } from "node:fs";
import readline from "node:readline";
import { finished } from "node:stream/promises";
import { createZstdDecompress } from "node:zlib";

export const DEFAULT_JSONL_MAX_LINE_BYTES = 8 * 1024 * 1024;

const JSONL_READ_CHUNK_BYTES = 64 * 1024;
const JSONL_STARTING_LINE_BYTES = 4 * 1024;

function parseLine(raw, index) {
  try {
    return { index, parsed: JSON.parse(raw), raw };
  } catch {
    return { index, parsed: null, raw };
  }
}

export async function* readJsonlEntries(filePath) {
  const input = createReadStream(filePath, { encoding: "utf8" });
  const lines = readline.createInterface({ crlfDelay: Infinity, input });
  let index = 0;

  try {
    for await (const line of lines) {
      if (line.length === 0) continue;
      yield parseLine(line, index);
      index += 1;
    }
  } catch (error) {
    if (error && typeof error === "object" && "code" in error && error.code === "ENOENT") {
      return;
    }

    throw error;
  } finally {
    lines.close();
    input.destroy();
  }
}

function appendLineBytes(state, bytes, maxLineBytes) {
  if (bytes.length === 0) return;

  // Counted even once a line is oversized, because the largest records in a
  // transcript are exactly the ones that stop being buffered.
  state.totalBytes += bytes.length;
  if (state.oversized) return;

  if (state.length + bytes.length > maxLineBytes) {
    state.length = 0;
    state.oversized = true;
    return;
  }

  const requiredBytes = state.length + bytes.length;
  if (state.buffer.length < requiredBytes) {
    const capacity = Math.min(
      maxLineBytes,
      Math.max(requiredBytes, state.buffer.length * 2),
    );
    const buffer = Buffer.allocUnsafe(capacity);
    state.buffer.copy(buffer, 0, 0, state.length);
    state.buffer = buffer;
  }

  bytes.copy(state.buffer, state.length);
  state.length += bytes.length;
}

function createLineState(maxLineBytes) {
  return {
    buffer: Buffer.allocUnsafe(Math.min(JSONL_STARTING_LINE_BYTES, maxLineBytes)),
    length: 0,
    oversized: false,
    totalBytes: 0,
  };
}

function resetLineState(state) {
  state.length = 0;
  state.oversized = false;
  state.totalBytes = 0;
}

function snapshotEntry(state, index) {
  if (state.oversized) {
    return {
      bytes: state.totalBytes,
      index,
      oversized: true,
      parsed: null,
      raw: null,
    };
  }

  let bytes = state.buffer.subarray(0, state.length);
  if (bytes.at(-1) === 13) bytes = bytes.subarray(0, -1);
  if (bytes.length === 0) return null;

  const entry = parseLine(bytes.toString("utf8"), index);
  return {
    bytes: state.totalBytes,
    index: entry.index,
    oversized: false,
    parsed: entry.parsed,
    raw: entry.raw,
  };
}

// Node's streaming Zstandard decoder may finish without reporting a truncated
// final frame. Check the frame/block boundaries (RFC 8878), skipping payloads
// so the original data is still decoded only once and memory remains bounded.
async function hasCompleteZstdFrames(handle, size) {
  const header = Buffer.alloc(18);
  let offset = 0;
  while (offset < size) {
    const { bytesRead } = await handle.read(header, 0, Math.min(header.length, size - offset), offset);
    if (bytesRead < 5) return false;
    const magic = header.readUInt32LE(0);
    if (magic >= 0x184d2a50 && magic <= 0x184d2a5f) {
      if (bytesRead < 8) return false;
      offset += 8 + header.readUInt32LE(4);
      continue;
    }
    if (magic !== 0xfd2fb528) return false;
    const descriptor = header[4];
    const singleSegment = Boolean(descriptor & 0x20);
    const dictionaryBytes = [0, 1, 2, 4][descriptor & 3];
    const contentSizeBytes = [singleSegment ? 1 : 0, 2, 4, 8][descriptor >> 6];
    offset += 5 + (singleSegment ? 0 : 1) + dictionaryBytes + contentSizeBytes;
    let lastBlock = false;
    while (!lastBlock) {
      if (offset + 3 > size) return false;
      const block = await handle.read(header, 0, 3, offset);
      if (block.bytesRead !== 3) return false;
      const blockHeader = header.readUIntLE(0, 3);
      const blockType = (blockHeader >> 1) & 3;
      if (blockType === 3) return false;
      lastBlock = Boolean(blockHeader & 1);
      offset += 3 + (blockType === 1 ? 1 : blockHeader >> 3);
    }
    if (descriptor & 4) offset += 4;
  }
  return offset === size;
}

export async function visitJsonlSnapshotEntries(
  filePath,
  visit,
  { maxLineBytes = DEFAULT_JSONL_MAX_LINE_BYTES } = {},
) {
  if (!Number.isSafeInteger(maxLineBytes) || maxLineBytes < 1) {
    throw new TypeError("maxLineBytes must be a positive integer.");
  }

  const handle = await fs.open(filePath, "r");

  try {
    const { size: snapshotBytes } = await handle.stat();
    let complete = true;
    let index = 0;
    let offset = 0;
    const buffer = Buffer.allocUnsafe(Math.min(JSONL_READ_CHUNK_BYTES, Math.max(1, snapshotBytes)));
    const state = createLineState(maxLineBytes);
    let stoppedEarly = false;
    let decodedBytes = 0;

    async function flushLine() {
      const entry = snapshotEntry(state, index);
      resetLineState(state);
      if (!entry) return true;
      index += 1;
      return (await visit(entry)) !== false;
    }

    async function consumeBytes(chunk) {
      decodedBytes += chunk.length;
      let start = 0;

      while (start < chunk.length) {
        const newline = chunk.indexOf(10, start);
        const end = newline === -1 ? chunk.length : newline;
        appendLineBytes(state, chunk.subarray(start, end), maxLineBytes);

        if (newline === -1) break;

        if (!(await flushLine())) {
          stoppedEarly = true;
          break;
        }

        start = newline + 1;
      }
    }

    if (filePath.endsWith(".jsonl.zst") && snapshotBytes > 0) {
      const source = handle.createReadStream({ start: 0, end: snapshotBytes - 1, autoClose: false });
      const input = createZstdDecompress();
      source.on("error", (error) => input.destroy(error));
      source.pipe(input);
      try {
        for await (const chunk of input) {
          await consumeBytes(chunk);
          if (stoppedEarly) break;
        }
        if (!stoppedEarly) {
          complete = source.bytesRead === snapshotBytes && input.bytesWritten === snapshotBytes
            && await hasCompleteZstdFrames(handle, snapshotBytes);
        }
      } finally {
        input.destroy();
        source.destroy();
      }
    } else {
      while (offset < snapshotBytes) {
        const requestedBytes = Math.min(JSONL_READ_CHUNK_BYTES, snapshotBytes - offset);
        let bytesRead;
        try {
          ({ bytesRead } = await handle.read(buffer, 0, requestedBytes, offset));
        } catch (error) {
          if (error?.code === "ENOENT") {
            complete = false;
            break;
          }
          throw error;
        }
        if (bytesRead === 0) {
          complete = false;
          break;
        }
        offset += bytesRead;
        await consumeBytes(buffer.subarray(0, bytesRead));
        if (stoppedEarly) break;
      }
    }

    if (!stoppedEarly && (state.oversized || state.length > 0)) {
      if (!(await flushLine())) stoppedEarly = true;
    }

    return {
      complete: complete && !stoppedEarly,
      decodedBytes,
      snapshotBytes,
      stoppedEarly,
    };
  } finally {
    await handle.close();
  }
}

export async function inspectJsonlMatches(filePath, matches, { sampleLimit = 100 } = {}) {
  let count = 0;
  const samples = [];

  for await (const entry of readJsonlEntries(filePath)) {
    if (!matches(entry)) continue;
    count += 1;

    if (samples.length < sampleLimit) {
      samples.push(entry);
    }
  }

  return { count, samples };
}

export async function rewriteJsonlFile(filePath, keep, { beforeCommit = () => {} } = {}) {
  const fileStats = await fs.stat(filePath);
  const temporaryPath = `${filePath}.tmp-${process.pid}-${Date.now()}`;
  const output = createWriteStream(temporaryPath, {
    encoding: "utf8",
    mode: fileStats.mode,
  });
  let retainedCount = 0;
  let removedCount = 0;

  try {
    for await (const entry of readJsonlEntries(filePath)) {
      if (!keep(entry)) {
        removedCount += 1;
        continue;
      }

      retainedCount += 1;
      if (!output.write(`${entry.raw}\n`)) {
        await once(output, "drain");
      }
    }

    output.end();
    await finished(output);
    await beforeCommit();
    await fs.rename(temporaryPath, filePath);
    return { removedCount, retainedCount };
  } catch (error) {
    output.destroy();
    await fs.rm(temporaryPath, { force: true });
    throw error;
  }
}
