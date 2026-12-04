import { readFileSync } from 'node:fs';
import { join } from 'node:path';

/**
 * 读取应用版本号（package.json 的 version）。
 *
 * 为什么不 `import pkg from '../../package.json'`：tsconfig 没开 resolveJsonModule，
 * 且 `nest build` 会把 dist 结构与 src 拉平（dist/health/app-version.js），相对路径
 * 随运行方式（ts-node / dist / 容器）而变。这里按候选路径逐个探测，全部失败则回退
 * 环境变量 APP_VERSION，再失败返回 'unknown' —— 健康检查绝不能因为读不到版本号而挂掉。
 */
function resolveVersion(): string {
  const candidates = [
    // dist/health/app-version.js → <backend>/package.json
    join(__dirname, '..', '..', 'package.json'),
    // 万一被摊平到 dist 根目录
    join(__dirname, '..', 'package.json'),
    // ts-node / ts-jest 直接跑 src 时：src/health/app-version.ts → <backend>/package.json
    join(__dirname, '..', '..', '..', 'package.json'),
  ];
  for (const path of candidates) {
    try {
      const raw = readFileSync(path, 'utf8');
      const parsed = JSON.parse(raw) as { version?: unknown };
      if (typeof parsed.version === 'string' && parsed.version.length > 0) {
        return parsed.version;
      }
    } catch {
      // 该候选路径不存在或不是合法 JSON，继续尝试下一个
    }
  }
  return process.env.APP_VERSION ?? 'unknown';
}

/** 进程启动时解析一次即可（package.json 在进程生命周期内不会变） */
export const APP_VERSION: string = resolveVersion();
