import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { createGrammariaClient } from "./grammaria.js";

function makeStub() {
  const dir = mkdtempSync(join(tmpdir(), "grammaria-test-"));
  const binary = join(dir, "grammaria-stub.sh");
  writeFileSync(
    binary,
    `#!/bin/sh
printf '{"ready":true}\\n'
while read -r id len; do
  dd bs=1 count="$len" of=/dev/null 2>/dev/null
  dd bs=1 count=1 of=/dev/null 2>/dev/null
  printf '{"id":%s,"matches":[{"offset":0,"length":4,"replacements":[{"value":"Bonjour"}],"rule":{"id":"STUB","issueType":"uncategorized","category":{"id":"MISC"}}}]}\\n' "$id"
done
`,
  );
  chmodSync(binary, 0o755);
  return { dir, binary };
}

test("grammaria client sends the protocol request and returns matches", async () => {
  const { dir, binary } = makeStub();
  const client = createGrammariaClient({ binary, dataDir: dir, timeoutMs: 2000 });
  try {
    const matches = await client.check("Salut toi");
    assert.equal(matches.length, 1);
    assert.equal(matches[0].rule.id, "STUB");
  } finally {
    client.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("grammaria client rejects when the process exits", async () => {
  const dir = mkdtempSync(join(tmpdir(), "grammaria-test-"));
  const binary = join(dir, "grammaria-stub.sh");
  writeFileSync(binary, `#!/bin/sh\nprintf '{"ready":true}\\n'\nexit 1\n`);
  chmodSync(binary, 0o755);
  const client = createGrammariaClient({ binary, dataDir: dir, timeoutMs: 2000 });
  try {
    await assert.rejects(() => client.check("Salut toi"), /grammaria exited|EPIPE/);
  } finally {
    client.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("grammaria client times out and stops the process", async () => {
  const dir = mkdtempSync(join(tmpdir(), "grammaria-test-"));
  const binary = join(dir, "grammaria-stub.sh");
  writeFileSync(binary, `#!/bin/sh\nprintf '{"ready":true}\\n'\nsleep 5\n`);
  chmodSync(binary, 0o755);
  const client = createGrammariaClient({ binary, dataDir: dir, timeoutMs: 100 });
  try {
    await assert.rejects(() => client.check("Salut toi"), /timed out/);
  } finally {
    client.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
