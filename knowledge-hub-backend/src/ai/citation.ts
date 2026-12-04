/**
 * 引用标记处理（工单 24 P0）。
 *
 * 抽成纯函数而不是留在 `ai-agent.service.ts` 里当私有方法：
 * ① 这两个逻辑是「字符串进、字符串/数组出」，没有依赖，单测成本极低；
 * ② 编排层已经 1300 行，能搬出去的就搬 —— 与 23 号工单把工具实现下沉到 `ai/tools/` 同一思路。
 */

/**
 * 引用标记的**编号组**形态（G3 4.4.4 修）：
 * - 单编号 `[3]`
 * - **多编号组** `[1,3]` / `[1、3]` / `[1, 3]` / `[1-3]` —— 2026-12-04 实测：只有 1 条来源时
 *   这些形态**同时穿透**流式过滤器与越界检测（旧实现只认单个 `[n]`），用户会看到 `[3]`；
 * - 全角括号 `【3】` 与带空格 `[ 3 ]` —— 同一次实测发现的同类穿透。
 *
 * 只允许 1~3 位数字（`[2026]` 这类四位数不当作引用），组内分隔符限定为数字间的那几种，
 * `[备注]`、`[W1]`、markdown 链接 `[文字](url)` 都不匹配。
 */
const MARKER_BODY = '[\\[【]\\s*(\\d{1,3}(?:\\s*[,，、\\-]\\s*\\d{1,3})*)\\s*[\\]】]';
/** 从当前位置起匹配（流式过滤器用） */
const MARKER_AT = new RegExp(`^${MARKER_BODY}`);
/**
 * 整段扫描用（每次新建，避免 `g` 正则的 lastIndex 状态在调用间串味）。
 * ⚠️ 必须从 `MARKER_BODY` 重建而**不能**拿 `MARKER_AT.source` —— 后者带 `^` 锚点，
 * 拿它加 `g` 只会匹配到字符串开头的标记（首版就是这么错的，单测当场抓到）。
 */
const markerGlobal = (): RegExp => new RegExp(MARKER_BODY, 'g');
/** 「还在成形」的前缀：只有括号 + 数字 + 分隔符，交给下一个 delta 收尾 */
const MARKER_PARTIAL = /^[\[【]\s*\d{0,3}(?:\s*[,，、\-]\s*\d{0,3})*$/;
/** 等待成形的上限：`[1, 3]` 这类组比单个 `[12]` 长，留足余量又不至于把正文卡住 */
const MAX_PENDING = 16;

/** 取编号组里的所有编号（`1,3` / `1、3` / `1-3` → 数字列表） */
function markerNumbers(group: string): number[] {
  return (group.match(/\d{1,3}/g) ?? []).map(Number);
}

/**
 * 剥掉文本里的引用标记（`[n]`、多编号组 `[1,3]`、全角 `【1】` 与 web 的 `[Wn]`）。
 *
 * 只用于**注入历史**：编号是「本轮」的全局序号，跨轮没有意义。
 * 上一轮的 `[3]` 被模型当成这一轮可用的编号，是「只有 1 条来源却写 [3]」这类越界引用的来源之一。
 */
export function stripCitationMarkers(text: string): string {
  return text.replace(/\[W\d{1,2}\]/gi, '').replace(markerGlobal(), '');
}

/**
 * 找出答案里越界的引用编号（引了 `[n]`，但本轮只有 total 条来源）。
 *
 * 纯检测，不改正文：流式文本已经发给用户了，事后改会造成「看到过 [3]、刷新后没了」的不一致。
 * 越界编号随 `finish` 事件下发并记 warn 日志，让问题可统计；
 * 治本靠「prompt 明确禁止编造」+「注入历史时剥离旧编号」。
 *
 * 注：web 的 `[Wn]` 走局部编号映射，不在此列（web 结果由 `web_search` 按 `[W1]..[Wn]` 局部编号，
 * n 恒 ≤ 本次返回条数，不会越界）。
 */
export function findInvalidCitations(answer: string, total: number): number[] {
  if (!answer) return [];
  const bad = new Set<number>();
  for (const m of answer.matchAll(markerGlobal())) {
    for (const n of markerNumbers(m[1])) {
      if (n < 1 || n > total) bad.add(n);
    }
  }
  return [...bad].sort((a, b) => a - b);
}

/**
 * 流式引用过滤器：**在下发前**把越界编号丢掉。
 *
 * 为什么必须在流里做，不能等答案生成完再改：
 * 文本是逐 delta 推给前端的，生成完再改只能改落库内容 ——
 * 用户已经看到 `[3]`，刷新后又没了，比留个错号更糟。
 *
 * 判定与 `findInvalidCitations` 共用同一套标记形态（单编号、多编号组、全角括号、带空格）；
 * `[Wn]`、`[备注]`、markdown 链接原样放行。
 * 标记可能被拆在两个 chunk 里（`"["` + `"3]"`），所以要缓冲到能判定为止；
 * 缓冲有上限（`MAX_PENDING`），避免遇到孤立的 `[` 把后续文本全卡住。
 */
export class CitationStreamFilter {
  /** 等待判定的尾部（可能以 `[` / `【` 开头且尚未闭合） */
  private pending = '';

  /**
   * 被丢掉的越界编号个数。
   *
   * 为什么必须计数：过滤器把编号吞掉之后，`findInvalidCitations` 永远看不到越界，
   * 「编号有效性 100%」就无法区分「模型没编」和「编了但被兜底吃掉」。
   * 这两个事实对产品意义完全不同 —— 前者是好事，后者说明 prompt 仍没守住。
   */
  private dropped = 0;

  /**
   * 被丢弃的具体编号。
   *
   * 只凭个数无法区分「模型编了个 [9]」和「模型按顺序编了 [2][3]」——
   * 前者是个别幻觉，后者说明它对「本轮有几条资料」有系统性误判，排查方向完全不同。
   */
  private droppedNumbers: number[] = [];

  get droppedCount(): number {
    return this.dropped;
  }

  get droppedList(): number[] {
    return [...this.droppedNumbers];
  }

  constructor(private readonly validMax: () => number) {}

  /** 找出下一个可能的标记起点（半角 `[` 或全角 `【`）；没有则 -1 */
  private static nextBracket(text: string): number {
    const half = text.indexOf('[');
    const full = text.indexOf('【');
    if (half < 0) return full;
    if (full < 0) return half;
    return Math.min(half, full);
  }

  /**
   * 喂入一个 delta，返回可以安全下发的文本（可能是空串）。
   * `validMax` 每次判定时实时读取 —— 工具调用会不断登记新来源。
   */
  push(chunk: string): string {
    if (!chunk) return '';
    this.pending += chunk;
    let out = '';

    while (this.pending.length > 0) {
      const at = CitationStreamFilter.nextBracket(this.pending);
      if (at < 0) {
        out += this.pending;
        this.pending = '';
        break;
      }
      out += this.pending.slice(0, at);
      const rest = this.pending.slice(at);

      const marker = MARKER_AT.exec(rest);
      if (marker) {
        const max = this.validMax();
        const nums = markerNumbers(marker[1]);
        const valid = nums.filter((n) => n >= 1 && n <= max);
        if (valid.length === nums.length) {
          // 全部合法：原样下发（保留模型写的形态，前端引用渲染不受影响）
          out += marker[0];
        } else {
          for (const n of nums) {
            if (n < 1 || n > max) {
              this.dropped += 1;
              this.droppedNumbers.push(n);
            }
          }
          // 组内**部分**越界（`[1,3]` 只有 1 条来源）：只保留合法编号，正文一个字不动。
          // 不能整组丢掉 —— `[1,3]` 里的 1 是真实引用，丢掉等于抹掉了有效溯源。
          if (valid.length > 0) {
            const close = rest[marker[0].length - 1];
            out += `${rest[0]}${valid.join(',')}${close}`;
          }
        }
        this.pending = rest.slice(marker[0].length);
        continue;
      }

      // 可能是还没收完的 `[12` / `[1,` / `【2`：长度可控就再等一个 chunk
      if (rest.length <= MAX_PENDING && MARKER_PARTIAL.test(rest)) {
        this.pending = rest;
        return out;
      }

      // 其它方括号（[备注]、[W1]、markdown 链接…）原样放行
      out += rest[0];
      this.pending = rest.slice(1);
    }
    return out;
  }

  /** 流结束时把残留吐出来（可能是一个永远没闭合的 `[`） */
  flush(): string {
    const rest = this.pending;
    this.pending = '';
    return rest;
  }
}

/**
 * 引用过滤（11 号工单阶段6，工程债 5.2 从 `ai-agent.service.ts` 逐行搬运）：
 * 解析最终文本的 `[n]`（知识库 / 图谱）与 `[Wk]` / `(来源: 域名)`（Web），
 * **只下发真正被引用的来源**；无任何标记或过滤结果为空时回退全量（现状兜底）。
 *
 * 为什么搬到这里：这是一个纯函数（文本 + 草稿 → 来源数组），留在 service 里时
 * 只能靠跑完整对话观察「哪些来源被下发了」。与 `findInvalidCitations` 同源同形，
 * 放在一起才能一眼看出两者的编号口径是否一致。
 *
 * @param answer 最终答案正文
 * @param drafts 本轮登记的全部来源草稿（不含 index，按登记顺序）
 */

import { safeDomain } from './tools/utils';
export function filterCitedSources<
  T extends { kind: 'knowledge' | 'web' | 'graph'; url?: string },
>(answer: string, drafts: T[]): Array<T & { index: number }> {
  const all = drafts.map((s, i) => ({ index: i + 1, ...s }));
  if (all.length === 0 || !answer) return all;
  const numeric = new Set<number>();
  for (const m of answer.matchAll(/\[(\d{1,3})\]/g)) numeric.add(Number(m[1]));
  const wNums = new Set<number>();
  for (const m of answer.matchAll(/\[W(\d{1,2})\]/gi)) wNums.add(Number(m[1]));
  const hasDomainHint = /\(来源[:：]/.test(answer);
  // web 的局部序号 Wk → 全局 index（按登记顺序）
  const webLocalToGlobal = new Map<number, number>();
  let w = 0;
  for (const s of all) {
    if (s.kind === 'web') {
      w += 1;
      webLocalToGlobal.set(w, s.index);
    }
  }
  const kept = all.filter((s) => {
    if (s.kind === 'web') {
      for (const [local, idx] of webLocalToGlobal) {
        if (idx === s.index && wNums.has(local)) return true;
      }
      if (
        (hasDomainHint || wNums.size > 0) &&
        s.url &&
        answer.includes(safeDomain(s.url))
      )
        return true;
      return false;
    }
    // knowledge / graph（12 号：图谱来源同样按 [n] 全局编号引用）均按数字标记过滤
    return numeric.has(s.index);
  });
  const hasAnyMarker = numeric.size > 0 || wNums.size > 0 || hasDomainHint;
  if (!hasAnyMarker || kept.length === 0) return all;
  return kept;
}
