// 跨 Node 版本的测试入口。
// 直接 `node --test tests/` 在 Node 22 上会把目录当作模块解析而报 Cannot find module，
// 所以这里显式列出测试文件再交给 --test。
import { readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const dir = join(root, "tests");
const files = readdirSync(dir)
  .filter((f) => f.endsWith(".test.mjs"))
  .sort()
  .map((f) => join(dir, f));

if (!files.length) {
  console.error("没有找到测试文件");
  process.exit(1);
}

const result = spawnSync(process.execPath, ["--test", ...files], { stdio: "inherit" });
process.exit(result.status === null ? 1 : result.status);
