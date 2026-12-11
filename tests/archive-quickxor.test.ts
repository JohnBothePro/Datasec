import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, writeFileSync, mkdtempSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { QuickXorHash, quickXorBase64, quickXorFile } from "../src/archive/quickxor.js";

const vectors = JSON.parse(readFileSync(new URL("./fixtures-quickxor.json", import.meta.url), "utf8")) as Array<{ size: number; in: string; out: string }>;

describe("QuickXorHash", () => {
  it("stimmt mit allen Referenzvektoren überein", () => {
    for (const v of vectors) {
      const buf = Buffer.from(v.in, "base64");
      assert.equal(buf.length, v.size);
      assert.equal(quickXorBase64(buf), v.out, `size ${v.size}`);
    }
  });
  it("ist unabhängig von der Stückelung", () => {
    for (const v of vectors.filter((x) => x.size > 50)) {
      const buf = Buffer.from(v.in, "base64");
      const h = new QuickXorHash();
      for (let i = 0; i < buf.length; i += 7) h.update(buf.subarray(i, i + 7));
      assert.equal(h.digestBase64(), v.out);
    }
  });
  it("Datei-Hash = Puffer-Hash (auch > 1 MB)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "qx-"));
    const buf = Buffer.alloc(3_500_000);
    for (let i = 0; i < buf.length; i++) buf[i] = (i * 31 + (i >> 7)) & 0xff;
    const p = join(dir, "x.bin");
    writeFileSync(p, buf);
    assert.equal(await quickXorFile(p), quickXorBase64(buf));
  });
});
