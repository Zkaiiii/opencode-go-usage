// overlay 安装器测试：在合成的 asar 上验证重打包、注入、移除与自检。
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const INSTALLER = path.join(HERE, "..", "tools", "overlay-install.mjs");

const ALIGN = 4;

function makeAsar(file, entries) {
  // entries: [ [asarPath, Buffer] ]，按顺序写入数据区
  const root = { files: {} };
  let offset = 0;
  const payload = [];
  for (const [p, data] of entries) {
    const parts = p.split("/").filter(Boolean);
    let node = root;
    for (const dir of parts.slice(0, -1)) {
      node.files[dir] = node.files[dir] || { files: {} };
      node = node.files[dir];
    }
    node.files[parts[parts.length - 1]] = { size: data.length, offset: String(offset) };
    offset += data.length;
    payload.push(data);
  }
  const headerBytes = Buffer.from(JSON.stringify(root), "utf8");
  const d = headerBytes.length;
  const c = Math.ceil((d + 4) / ALIGN) * ALIGN;
  const head = Buffer.alloc(16);
  head.writeUInt32LE(4, 0);
  head.writeUInt32LE(c + 4, 4);
  head.writeUInt32LE(c, 8);
  head.writeUInt32LE(d, 12);
  fs.writeFileSync(file, Buffer.concat([head, headerBytes, Buffer.alloc(c - d - 4), ...payload]));
}

function readAsarEntry(file, entry) {
  const fd = fs.openSync(file, "r");
  try {
    const head = Buffer.alloc(16);
    fs.readSync(fd, head, 0, 16, 0);
    const base = 8 + head.readUInt32LE(4);
    const d = head.readUInt32LE(12);
    const hb = Buffer.alloc(d);
    fs.readSync(fd, hb, 0, d, 16);
    const header = JSON.parse(hb.toString("utf8"));
    const parts = entry.split("/").filter(Boolean);
    let node = header;
    for (const p of parts) node = node.files[p];
    const buf = Buffer.alloc(node.size);
    fs.readSync(fd, buf, 0, node.size, base + Number(node.offset));
    return buf;
  } finally {
    fs.closeSync(fd);
  }
}

function sandbox() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ocg-overlay-"));
  const asar = path.join(dir, "app.asar");
  const runtime = path.join(dir, "runtime");
  const origEntry = Buffer.from('console.log("main entry");\n// body\n', "utf8");
  makeAsar(asar, [
    ["/out/main/index.js", origEntry],
    ["/out/renderer/assets/x.js", Buffer.from("console.log('renderer')", "utf8")],
    ["/node_modules/foo/package.json", Buffer.from('{"name":"foo"}', "utf8")],
  ]);
  return { dir, asar, runtime, origEntry };
}

function run(args, env) {
  return execFileSync(process.execPath, [INSTALLER, ...args], {
    encoding: "utf8",
    env: { ...process.env, OCG_RUNTIME_DIR: env.OCG_RUNTIME_DIR },
  });
}

test("install: 入口头部加注入行，正文与其它文件保持不变", () => {
  const s = sandbox();
  const out = run(["install", "--asar", s.asar], { OCG_RUNTIME_DIR: s.runtime });
  assert.match(out, /自检通过/);

  const entry = readAsarEntry(s.asar, "/out/main/index.js").toString("utf8");
  assert.match(entry, /^\n;import\("file:\/\/\/.*runtime\/loader\.cjs"\)\.then\(\(\)=>null,e=>console\.error\("\[opencode-go-usage\] load failed",e\)\);/);
  assert.ok(entry.includes(s.origEntry.toString("utf8")), "原入口内容应完整保留");

  assert.equal(readAsarEntry(s.asar, "/out/renderer/assets/x.js").toString("utf8"), "console.log('renderer')");
  assert.equal(readAsarEntry(s.asar, "/node_modules/foo/package.json").toString("utf8"), '{"name":"foo"}');

  // 运行时文件就位
  for (const f of ["loader.cjs", "renderer.js", "usage-lib.mjs", "config.json"]) {
    assert.ok(fs.existsSync(path.join(s.runtime, f)), `${f} 应被复制到运行时目录`);
  }
  assert.equal(fs.readFileSync(path.join(s.runtime, "config.json"), "utf8").includes("refreshMinutes"), true);
});

test("install 幂等：重复执行不会叠加注入行", () => {
  const s = sandbox();
  const env = { OCG_RUNTIME_DIR: s.runtime };
  run(["install", "--asar", s.asar], env);
  run(["install", "--asar", s.asar], env);
  const entry = readAsarEntry(s.asar, "/out/main/index.js").toString("utf8");
  assert.equal((entry.match(/opencode-go-usage\] load failed/g) || []).length, 1);
  assert.equal((entry.match(/loader\.cjs/g) || []).length, 1);
});

test("remove: 还原成注入前的入口内容", () => {
  const s = sandbox();
  const env = { OCG_RUNTIME_DIR: s.runtime };
  run(["install", "--asar", s.asar], env);
  run(["remove", "--asar", s.asar], env);
  assert.equal(readAsarEntry(s.asar, "/out/main/index.js").toString("utf8"), s.origEntry.toString("utf8"));
});

test("重打包不破坏其它文件：多文件逐字节比对", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ocg-roundtrip-"));
  const asar = path.join(dir, "app.asar");
  const entries = [["/out/main/index.js", Buffer.from("main()", "utf8")]];
  for (let i = 0; i < 12; i++) {
    // 混入不同长度，跨越 4MB 分块边界不易，但能覆盖偏移/大小错位
    const size = i === 0 ? 0 : i * 777 + 13;
    const buf = Buffer.alloc(size);
    for (let j = 0; j < size; j++) buf[j] = (i * 31 + j) % 256;
    entries.push([`/out/renderer/assets/f${i}.bin`, buf]);
  }
  makeAsar(asar, entries);
  run(["install", "--asar", asar], { OCG_RUNTIME_DIR: path.join(dir, "rt") });
  for (const [p, buf] of entries) {
    if (p === "/out/main/index.js") continue;
    assert.deepEqual(readAsarEntry(asar, p), buf, `${p} 内容被破坏`);
  }
});

test("status: 正确报告注入状态", () => {
  const s = sandbox();
  const env = { OCG_RUNTIME_DIR: s.runtime };
  assert.match(run(["status", "--asar", s.asar], env), /注入状态: {3}未注入/);
  run(["install", "--asar", s.asar], env);
  assert.match(run(["status", "--asar", s.asar], env), /注入状态: {3}已注入/);
});
