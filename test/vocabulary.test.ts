import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { fileURLToPath } from "node:url";

const SCRIPTS = fileURLToPath(new URL("../scripts/", import.meta.url));

describe("speech vocabulary", () => {
  let dir: string;
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "b24-vocabulary-")); });
  afterEach(() => { rmSync(dir, { recursive: true }); });

  function python(args: string[], vocabulary?: string): string {
    const env: NodeJS.ProcessEnv = { ...process.env, PYTHONDONTWRITEBYTECODE: "1", HF_TOKEN: "x" };
    delete env.B24_SPEECH_VOCABULARY_FILE;
    if (vocabulary !== undefined) {
      env.B24_SPEECH_VOCABULARY_FILE = join(dir, "v.json");
      writeFileSync(env.B24_SPEECH_VOCABULARY_FILE, vocabulary);
    }
    return execFileSync("python3", args, { cwd: SCRIPTS, env, encoding: "utf-8" }).trim();
  }
  const load = (vocabulary?: string) => JSON.parse(python(
    ["-c", "import json, vocabulary as v; h, n = v.load(); print(json.dumps([h, n('открыл BITRIX-24 и битриксы')]))"], vocabulary)) as unknown;

  it("changes nothing without a file", () => {
    assert.deepEqual(load(), [null, "открыл BITRIX-24 и битриксы"]);
  });

  it("reads the hotwords and respells names in either letter case", () => {
    const file = JSON.stringify({ hotwords: "Bitrix24, лид", replacements: { "\\bbitrix[-\\s]?24\\b": "Bitrix24", "\\bбитрикс\\w*": "Bitrix24" } });
    assert.deepEqual(load(file), ["Bitrix24, лид", "открыл Bitrix24 и Bitrix24"]);
  });

  it("takes a replacement as plain text", () => {
    assert.deepEqual(load(JSON.stringify({ replacements: { "битриксы": "Bitrix24 \\d \\1" } })), [null, "открыл BITRIX-24 и Bitrix24 \\d \\1"]);
  });

  for (const script of ["transcribe_fast.py", "transcribe_max.py"]) {
    it(`${script} reports a file it cannot use before loading any model`, () => {
      for (const bad of ["{", "[]", '{"replacements": {"(": "x"}}', '{"hotwords": ["a"]}', '{"replacements": {"a": 1}}']) {
        const out = JSON.parse(python([script, "/absent.wav"], bad)) as { error: string; error_type: string };
        assert.equal(out.error_type, "bad_vocabulary", bad);
        assert.match(out.error, /B24_SPEECH_VOCABULARY_FILE/);
      }
    });
  }
});
