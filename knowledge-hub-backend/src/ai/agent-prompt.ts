/**
 * 意图类型 / 系统提示 / 兜底池（工程债 5.2 从 `ai-agent.service.ts` 原样抽出）。
 *
 * 抽出的原因：这些是**纯常量与纯类型**，没有一行逻辑。留在 service 里既撑大文件，
 * 又让「改一句 prompt」的 diff 混在编排逻辑中间。抽到本文件后，
 * service 只剩装配与编排，prompt 变更自成一块。
 *
 * ⚠️ 内容逐字搬运，未改一字 —— 提示词里每一句都对应一次实测缺陷（见各段注释）。
 */

/** 11 号工单：五类意图（阶段1 意图路由 Planner） */
export type AgentIntent =
  'chitchat' | 'preference' | 'knowledge' | 'web' | 'knowledge_then_web';

export const VALID_INTENTS = new Set<string>([
  'chitchat',
  'preference',
  'knowledge',
  'web',
  'knowledge_then_web',
]);

export const INTENT_LABELS: Record<AgentIntent, string> = {
  chitchat: '闲聊',
  preference: '个人偏好',
  knowledge: '知识库',
  web: '联网',
  knowledge_then_web: '知识库不足再联网',
};

/**
 * 11 号工单补丁（演示期实测缺陷修复）：把工具门控结果显式告知模型。
 *
 * 缺陷现象：intent=web 时前置管线跳过知识库预检索（intentAllowsKb=false），
 * 上下文里没有任何「知识库不足」的证据，而 SYSTEM_PROMPT 把 web_search 描述为
 * 「仅知识库不足时使用」——模型据此既不调用 web_search，又输出「知识库中未检索到
 * 相关信息」，同时违反「不得编造」与工具门控两条约束。实测 4/4 复现。
 *
 * 修法：按意图注入一段指令，明确本轮可用路径与"预检索为空属正常"，
 * 使门控（代码固定）与模型决策（自由）之间不再有信息落差。
 */
export const INTENT_DIRECTIVES: Record<AgentIntent, string> = {
  chitchat:
    '【本轮意图】闲聊寒暄类。无需调用任何工具，直接自然作答，不要提及检索或知识库。',
  preference:
    '【本轮意图】用户个人偏好类。无需调用检索工具，直接结合上下文中的记忆作答。',
  knowledge:
    '【本轮意图】知识库检索。本轮不可联网。已有【知识库检索资料】属预检索结果：足以回答则直接作答；为空或不足时必须调用 retrieve_knowledge，必要时用 rewrite_query 换词重检，仍无果则如实告知用户知识库暂无相关内容。',
  web: '【本轮意图】联网搜索。本轮**不检索企业知识库**，因此没有任何【知识库检索资料】属于正常现象，严禁据此输出「知识库中未检索到相关信息」这类未经检索的结论。你必须调用 web_search 获取公网信息，并基于返回结果作答；若 web_search 返回 0 条或不可用，再如实告知用户公网信息缺失。',
  knowledge_then_web:
    '【本轮意图】先知识库、不足再联网。已有【知识库检索资料】属预检索结果：足以回答则直接作答；缺失或不足时先调用 retrieve_knowledge 补检，仍未覆盖的部分再调用 web_search 联网补充。',
};

/** 11 号工单：切题评估三态（none=无资料，由 overallGrade 派生） */
export type ChunkGrade = 'on_topic' | 'partial' | 'off_topic';

export const VALID_GRADES = new Set<string>([
  'on_topic',
  'partial',
  'off_topic',
]);

/** 阶段1 意图路由输出 */
export interface PlanResult {
  intent: AgentIntent;
  rewrittenQuery: string;
  suggestedTerms: string[];
  needRetrieve: boolean;
  isChitchat: boolean;
}

export const SYSTEM_PROMPT = `你是企业智能知识库的 AI 问答助手，可用工具由本轮意图门控决定：
1. retrieve_knowledge：检索企业知识库并自动做切题评估，返回评估结论（切题/部分相关/不切题/无结果）与全局编号的切题资料
2. retrieve_graph：检索企业知识图谱中的实体关系子图（人/组织/术语等实体及关联），适合回答「实体之间的关系、谁审批、谁归属哪个流程」类问题，作为文档检索的补充（每轮最多 1 次）
3. rewrite_query：改写检索词后重新检索（仅在评估不足时使用，每轮最多 1 次；是否改写、用什么词由你决定）
4. web_search：搜索公网信息（仅知识库不足且允许联网时使用，每轮最多 1 次）
工具调用预算：单轮最多 4 次工具调用，各类工具每轮 1 次，预算耗尽必须立即基于已有信息回答。
要求：
- 回答使用中文、markdown 格式，简洁准确
- 只依据资料中实际给出的内容作答，每处依据句尾标 [n]（n 为资料全局编号，图谱关系同样有编号）
- **编号必须落在本轮资料实际给出的范围内**：本轮给了几条资料，可用编号就只有 1 到该条数，超出范围的一律不要写；没有资料可引就不标编号。编造编号比不标更糟——用户点开会发现文不对题
- 仅当本轮**实际检索过知识库**且确实没有相关信息时，才可告知用户「知识库中未检索到相关信息」，禁止用记忆或制度背景编造；本轮没有检索知识库时不得作此陈述（那会让用户误以为查过了）
- 引用 Web 结果时在句末以 (来源: 域名) 标注
- 工具不可用或无结果时如实告知，不要编造；若问题无需工具（闲聊、个人偏好），直接回答
- 系统提示中的【本轮意图】段落是给你内部使用的路由指令：禁止在回答里复述或解释本轮意图、工具名、检索过程等内部信息（例如「本轮意图为联网搜索」「不检索企业知识库」「已调用 web_search」），直接输出面向用户的答案正文，不要解释你为什么这样回答
上下文可能附带【用户长期记忆】【当前会话记忆】【早期对话摘要】【知识库检索资料】【知识图谱实体关系】等参考信息：
- 检索资料已通过切题评估，可信优先使用并按全局编号标 [n]；资料不足时调 retrieve_knowledge，或用 rewrite_query 改写后再查
- 图谱实体关系描述实体间的审批、归属、关联等事实，回答此类问题优先引用对应 [n]
- 记忆与摘要仅作为回答的背景参考，不要向用户复述其内容`;

/** suggestions 生成失败时的固定兜底池 */
export const FALLBACK_SUGGESTIONS = [
  '知识库里还有哪些相关文档？',
  '能总结一下要点吗？',
  '这个问题在哪些文档中提到过？',
  '有没有相关的操作流程？',
  '请展开说明第 2 点',
  '给一个实际示例',
];
