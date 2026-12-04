# 术语表

> 只收「团队里容易各说各话」的词。定义以**代码里能验证的行为**为准，不是愿望。
> 新增词条时先问：这个词有两种以上合理理解吗？没有就不要收。

## 时间

### 业务日期（business date）

「哪一天」这件事本身，**不含时刻、不含时区**。列类型 `date`。

取的是 **Asia/Shanghai 的日历日**，不是 UTC 的。因为业务在北京，`CURRENT_DATE` 在 UTC session 下会差 8 小时（详见 ADR 0003）。

判据：说得出「某天」，说不出「某天几点」。反例：「文档在 15:59:54 发布」是时刻，不是业务日期。

代码：`src/common/utils/business-date.ts` 的 `BUSINESS_TODAY_SQL`。

### 审计时刻（audit instant）

「那一刻发生了什么」的绝对时刻。列类型 `timestamptz`。

排障与对账依赖它，所以**不能降到天**。典型：`created_at` / `updated_at` / `kh_document.publish_time`。

⚠️ `kh_document.publish_time` 与 `kh_announcement.publish_time` **同名不同义** —— 前者是审计时刻，后者是业务日期。这是本表存在的主要理由之一。

### 最后有效日（last valid day）

`expire_time` 的语义。`expire_time = 2026-12-31` 表示 **12-31 当天仍然可见**，1 月 1 日零点起消失。

判据用 `expire_time >= 今天`（**含等号**）。写成 `>` 会让最后一天提前消失。

### 业务今天（business today）

`(NOW() AT TIME ZONE 'Asia/Shanghai')::date`。

**不是** `CURRENT_DATE`（那是 UTC 的今天），**不是** `new Date()`（那是进程时区的今天）。全项目只有一处定义。

---

## 权限

### 权限码（permission code）

形如 `document:edit` 的字符串，控制「能不能做某个动作」。存在 `kh_permission.permission_code`。

与「菜单可见性」是两个东西：有权限码不一定有菜单（如 `document:create` 是按钮级），有菜单一定有权限码 —— **除了**下面这条例外。

### 恒显示路由（always-visible route）

不挂权限码、任何登录用户都能进的路由。当前只有两个：`/ai-qa`、`/knowledge-graph`。

这是**设计决定**，不是遗漏（工单 06 §11）。理由：它们是核心功能，做成「管理员分配了才能用」只会让新用户一脸懵。安全性由数据层保证 —— AI 问答检索走 `resolveVisibilityScope`，用户只拿得到自己可见的文档。

### fail-closed

权限拉取失败时**一律拒绝**，而不是一律放行。当前 `hasPermission` 的实现。

反例（曾经的 bug）：接口抖一下就等于全量放行，普通账号能看见系统管理菜单。

---

## 可见性

### 可见（visible）

由 `src/es/visibility-scope.ts` 的 `isDocVisible` 定义，规则源**只有这一份**。

### 可写（writable）

作者本人 ∪ admin。与「可见」是**两条独立的规则**，刻意不合并 —— 团队成员能读不能改。

拒绝口径：不可见 → 404（不暴露存在性）；可见但不可写 → 403。

---

## AI 问答

### 纯拒绝轮（pure rejection turn）

某一轮里模型发出的 tool_call **全部**被门控或预算拒绝。

这种轮的文本是「打算做什么」的旁白（「正在为您搜索…」），不是回答正文，所以**不进 `answer`**。判据 `shouldAccumulateTurnText(callCount, deniedCount)`，与置 `denyToolsNextRound` 同源。

### 工具预算（tool budget）

单轮允许的工具调用次数上限。默认总 4 次（rewrite / web / graph 各 1）。

`TOOL_BUDGET_TOTAL` 环境变量可覆盖，**只给验证用**（把上限压到 0 才能强制触顶）。不配置时行为与硬编码 4 完全一致。

### 降级（degradation）

外部依赖不可用时，主链路仍然返回 200 + 非空答案，只是质量下降。例：重排服务挂了 → 退回 RRF 排序。

判据不是「日志里有降级标记」，而是「`top1_score` 真的掉了一个数量级」—— 后者才证明重排被跳过了。
