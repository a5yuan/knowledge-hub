/**
 * SSE 事件类型（v2 协议，工程债 5.2 从 `ai-agent.service.ts` 抽出）。
 *
 * 抽出的原因：`agent-loop.ts` 也要 emit 事件，若类型留在 service 里就会形成
 * service ↔ loop 的循环 import。类型是零运行时的声明，单独一个文件最省事。
 *
 * 单通道：`data: {"type":"...","data":{...}}`（对齐 AI SDK UIMessage Stream Protocol）。
 */
export type AiStreamEvent =
  | 'start'
  | 'data-session'
  | 'start-step'
  | 'data-status'
  | 'data-plan'
  | 'data-memory'
  /** 切题评估结果（四态逐条判定；降级时为 degraded=true 且 items 的 grade 为 null） */
  | 'data-grade'
  | 'data-retrieve'
  | 'data-web-search'
  | 'data-graph'
  /**
   * 工具门控/预算拒绝的结构化载荷（G3 4.4.3）。
   * 含 `{tool, available:false, reason, budget_remaining, remediation, step}`；
   * 拒绝的 ToolMessage 本就不进事件流，这条帧是「拦截真的发生了」的唯一直接证据。
   */
  | 'data-tool-denial'
  /** 生成式 UI：surface 骨架（与 data-* 双写期并存，前端优先读 surface、回退旧分支） */
  | 'data-surface'
  | 'reasoning-start'
  | 'reasoning-delta'
  | 'reasoning-end'
  | 'text-start'
  | 'text-delta'
  | 'text-end'
  | 'data-sources'
  /** 工单 31 P4：追问在 finish 之后单独下发，不占用户等待时间 */
  | 'data-suggestions'
  /** 工单 24 §s09：token 用量账单（仅 ENABLE_USAGE_CAPTURE=true 时下发；关闭时事件序列与改动前一致） */
  | 'usage'
  | 'finish'
  | 'error';
