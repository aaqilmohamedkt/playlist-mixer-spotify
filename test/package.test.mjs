import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { joined } from "../tools/build.mjs";

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");

// Keep the expected release manifest independent of the writer's FILES list.
const expectedFiles = {
  "Installieren.cmd": "Installieren.cmd",
  "Deinstallieren.cmd": "Deinstallieren.cmd",
  "install.ps1": "install.ps1",
  "uninstall.ps1": "uninstall.ps1",
  "LIES MICH.txt": "LIES MICH.txt",
  "ANLEITUNG.md": "docs/ANLEITUNG.md",
  "LICENSE": "LICENSE",
  "playlistMixer.js": "playlistMixer.js",
  "CustomApps/playlist-mixer/index.js": "CustomApps/playlist-mixer/index.js",
  "CustomApps/playlist-mixer/manifest.json": "CustomApps/playlist-mixer/manifest.json",
};
const windowsText = /\.(cmd|ps1|txt)$/;

// Read the single-disk, comment-free ZIP format used by tools/package.mjs.
function readZip(zip) {
  const u16 = (p) => zip.readUInt16LE(p);
  const u32 = (p) => zip.readUInt32LE(p);
  const end = zip.length - 22;
  assert.equal(u32(end), 0x06054b50, "end of central directory");
  assert.equal(u16(end + 4), 0);
  assert.equal(u16(end + 6), 0);
  assert.equal(u16(end + 20), 0);
  const count = u16(end + 10), directory = u32(end + 16);
  assert.equal(u16(end + 8), count);
  assert.equal(directory + u32(end + 12), end);

  const entries = new Map(), ranges = [];
  let cursor = directory;
  for (let i = 0; i < count; i++) {
    assert.ok(cursor + 46 <= end, "central header fits in directory");
    assert.equal(u32(cursor), 0x02014b50, "central header signature");
    const flags = u16(cursor + 8), method = u16(cursor + 10);
    const crc = u32(cursor + 16), packedSize = u32(cursor + 20), size = u32(cursor + 24);
    const nameLength = u16(cursor + 28), offset = u32(cursor + 42);
    const next = cursor + 46 + nameLength + u16(cursor + 30) + u16(cursor + 32);
    assert.ok(next <= end, "central entry fits in directory");
    const nameBytes = zip.subarray(cursor + 46, cursor + 46 + nameLength);
    const name = nameBytes.toString("utf8");
    assert.equal(flags, 0x0800, name + ": UTF-8 flag");
    assert.equal(method, 8, name + ": deflate");

    assert.ok(offset + 30 <= directory, name + ": local header offset");
    assert.equal(u32(offset), 0x04034b50, name + ": local header signature");
    assert.equal(u16(offset + 6), flags, name + ": local flags");
    assert.equal(u16(offset + 8), method, name + ": local compression");
    assert.equal(u32(offset + 14), crc, name + ": local CRC");
    assert.equal(u32(offset + 18), packedSize, name + ": local compressed size");
    assert.equal(u32(offset + 22), size, name + ": local uncompressed size");
    assert.equal(u16(offset + 26), nameLength, name + ": local name length");
    const start = offset + 30 + nameLength + u16(offset + 28), stop = start + packedSize;
    assert.ok(stop <= directory, name + ": data fits before directory");
    assert.ok(zip.subarray(offset + 30, offset + 30 + nameLength).equals(nameBytes), name + ": local name");
    const data = zlib.inflateRawSync(zip.subarray(start, stop));
    assert.equal(data.length, size, name + ": inflated size");
    assert.equal(zlib.crc32(data), crc, name + ": CRC32");
    assert.ok(!entries.has(name), name + ": duplicate entry");
    entries.set(name, data);
    ranges.push([offset, stop]);
    cursor = next;
  }
  assert.equal(cursor, end, "central directory length");
  let localEnd = 0;
  for (const [start, stop] of ranges.sort((a, b) => a[0] - b[0])) {
    assert.equal(start, localEnd, "local records must not overlap or leave gaps");
    localEnd = stop;
  }
  assert.equal(localEnd, directory, "local records end at central directory");
  return entries;
}

test("release ZIP contains readable entries, valid CRCs and Windows line endings", (t) => {
  const dist = path.join(ROOT, "dist");
  fs.mkdirSync(dist, { recursive: true });
  const fixture = fs.mkdtempSync(path.join(dist, "package-test-"));
  t.after(() => fs.rmSync(fixture, { recursive: true, force: true }));

  // Run the real writer without overwriting the checkout's bundle or release ZIP.
  for (const dir of ["tools", "src"]) fs.cpSync(path.join(ROOT, dir), path.join(fixture, dir), { recursive: true });
  const expected = new Map();
  for (const [name, source] of Object.entries(expectedFiles)) {
    if (name === "playlistMixer.js") {
      expected.set(name, Buffer.from(joined(), "utf8"));
      continue; // The package script must generate its own bundle.
    }
    let data = fs.readFileSync(path.join(ROOT, source));
    const target = path.join(fixture, source);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    if (windowsText.test(name)) {
      // Force LF input even on Windows so a missing conversion cannot go unnoticed.
      const lf = data.toString("utf8").replace(/\r\n/g, "\n");
      data = Buffer.from(lf.replace(/\n/g, "\r\n"), "utf8");
      fs.writeFileSync(target, lf);
    } else {
      fs.writeFileSync(target, data);
    }
    expected.set(name, data);
  }

  execFileSync(process.execPath, ["tools/package.mjs"], { cwd: fixture });
  const entries = readZip(fs.readFileSync(path.join(fixture, "dist", "Playlist-Mixer.zip")));
  assert.deepEqual([...entries.keys()].sort(), [...expected.keys()].sort(), "release file list");
  for (const [name, data] of entries) {
    if (windowsText.test(name)) {
      const text = data.toString("utf8");
      assert.match(text, /\r\n/, name + ": CRLF required");
      assert.doesNotMatch(text, /(?<!\r)\n|\r(?!\n)/, name + ": stray line ending");
    }
    assert.ok(data.equals(expected.get(name)), name + ": incorrect content");
  }
});
