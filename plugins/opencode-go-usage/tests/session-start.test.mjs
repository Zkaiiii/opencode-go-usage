// SessionStart hook 行为测试：不装/已注入/未注入/关闭自动修复 四种情况。
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const HOOK = path.join(HERE, "..", "hooks", "session-start.mjs");
const ALIGN = 4;

function makeAsar(file) {
  const root = { files: { out: { files: { main: { files: { "index.js": { size: 9, offset: "0" } } } } } } };
  const payload = Buffer.from("main();\n\n");
  const hb = Buffer.from(JSON.stringify(root));
  const d = hb.length;
  const c = Math.ceil((d + 4) / ALIGN) * ALIGN;
  const head = Buffer.alloc(16);
  head.writeUInt32LE(4, 0);
  head.writeUInt32LE(c + 4, 4);
  head.writeUInt32LE(c, 8);
  head.writeUInt32LE(d, 12);
  fs.writeFileSync(file, Buffer.concat([head, hb, Buffer.alloc(c - d - 4), payload]));
}

function sandbox({ installed = true } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ocg-hook-"));
  const asar = path.join(dir, "app.asar");
  const runtime = path.join(dir, "runtime");
  makeAsar(asar);
  if (installed) {
    fs.mkdirSync(runtime, { recursive: true });
    fs.writeFileSync(path.join(runtime, "loader.cjs"), "// stub");
    fs.writeFileSync(path.join(runtime, "config.json"), JSON.stringify({ asarPath: asar }));
  }
  return { dir, asar, runtime };
}

function runHook(runtime) {
  return execFileSync(process.execPath, [HOOK], {
    encoding: "utf8",
    input: "{}",
    env: { ...process.env, OCG_RUNTIME_DIR: runtime, OCG_NO_SCHTASKS: '1' },
  }).trim();
}

test("没装过浮层：不插手", () => {
  const s = sandbox({ installed: false });
  assert.deepEqual(JSON.parse(runHook(s.runtime)), { suppressOutput: true });
});

test("未注入：自动重新注入并给出提示", () => {
  const s = sandbox();
  const out = JSON.parse(runHook(s.runtime));
  assert.match(out.systemMessage, /已重新注入/);
  assert.equal(out.hookSpecificOutput.hookEventName, "SessionStart");
});

test("已注入：静默", () => {
  const s = sandbox();
  runHook(s.runtime); // 第一次注入
  assert.deepEqual(JSON.parse(runHook(s.runtime)), { suppressOutput: true });
});

test("有挂起替换时只重新排队，不重复重打包", () => {
  const s = sandbox();
  const tmp = s.asar + ".ocg.tmp";
  fs.writeFileSync(tmp, "pending");
  const future = Date.now() + 5000;
  fs.utimesSync(tmp, future / 1000, future / 1000);
  assert.deepEqual(JSON.parse(runHook(s.runtime)), { suppressOutput: true });
});

test("autoRepair=false 或存在 .disabled 时保持静默", () => {
  const s = sandbox();
  fs.writeFileSync(path.join(s.runtime, "config.json"), JSON.stringify({ asarPath: s.asar, autoRepair: false }));
  assert.deepEqual(JSON.parse(runHook(s.runtime)), { suppressOutput: true });

  const s2 = sandbox();
  fs.writeFileSync(path.join(s2.runtime, ".disabled"), "");
  assert.deepEqual(JSON.parse(runHook(s2.runtime)), { suppressOutput: true });
});
