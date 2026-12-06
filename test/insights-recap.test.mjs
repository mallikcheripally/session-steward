import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import test from "node:test";
import { crc32 as nodeCrc32 } from "node:zlib";

import { periodScheme, storySchemes } from "../ui/src/insights-story.mjs";
import { SCHEMES } from "../ui/src/insights-cards.mjs";
import { crc32, zipBytes } from "../ui/src/zip.mjs";

const month = (number) => ({ scale: "month", from: `2026-${String(number).padStart(2, "0")}-01` });
const dark = (scheme) => [1, 3, 5].reduce((sum, at) => sum + parseInt(scheme.ground.slice(at, at + 2), 16), 0) < 384;

test("the year opens in midnight blue and each month in colours of its own", () => {
  assert.equal(periodScheme({ scale: "year", from: "2026-01-01" }).id, "midnight");
  for (let number = 1; number <= 12; number += 1) {
    const own = periodScheme(month(number));
    assert.ok(own, `month ${number} has a scheme`);
    assert.notEqual(own.id, "midnight");
    const next = periodScheme(month(number === 12 ? 1 : number + 1));
    assert.notEqual(own.id, next.id, `month ${number} and the next differ`);
    assert.notEqual(dark(own), dark(next), `month ${number} and the next take opposite tones`);
  }
});

test("a story opens in its period's colours and alternates tone however long it runs", () => {
  for (const period of [{ scale: "year", from: "2026-01-01" }, ...Array.from({ length: 12 }, (_, index) => month(index + 1))]) {
    const schemes = storySchemes(period, 14);
    assert.equal(schemes[0], periodScheme(period));
    for (let index = 1; index < schemes.length; index += 1) {
      assert.notEqual(dark(schemes[index]), dark(schemes[index - 1]), `${period.from} card ${index + 1}`);
      assert.ok(SCHEMES.includes(schemes[index]));
    }
  }
});

test("the zip writer stores files that unzip reads back unchanged", async (t) => {
  const bytes = new Uint8Array(70_000).map((_, index) => (index * 31) % 251);
  assert.equal(crc32(bytes), nodeCrc32(bytes));
  const archive = zipBytes([
    { name: "01-opener.png", bytes },
    { name: "02-summary.png", bytes: new TextEncoder().encode("second") },
  ]);
  const view = new DataView(archive.buffer);
  assert.equal(view.getUint32(0, true), 0x04034b50);
  assert.equal(view.getUint16(archive.length - 22 + 10, true), 2);

  const folder = await fs.mkdtemp(path.join(os.tmpdir(), "steward-zip-"));
  t.after(() => fs.rm(folder, { recursive: true, force: true }));
  const file = path.join(folder, "cards.zip");
  await fs.writeFile(file, archive);
  try {
    await promisify(execFile)("unzip", ["-q", file, "-d", folder]);
  } catch (issue) {
    if (issue.code === "ENOENT") { t.skip("unzip is not installed"); return; }
    throw issue;
  }
  assert.deepEqual(new Uint8Array(await fs.readFile(path.join(folder, "01-opener.png"))), bytes);
  assert.equal(await fs.readFile(path.join(folder, "02-summary.png"), "utf8"), "second");
});
