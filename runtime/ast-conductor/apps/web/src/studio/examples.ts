import type { ModelCatalog, RunView } from '@ast/contracts/service'

export const letters = [
  { name: '设备商', to: 'Sales operations', subject: 'Keeping track of quote requests',
    body: 'We put together a sample quote tracker that turns incoming emails into a list of requests, owners and follow-up dates.',
    sample: 'Would it help if I sent a copy?', meeting: 'Would you have ten minutes for a demo next week?' },
  { name: '品牌方', to: 'Brand partnerships', subject: 'A simpler handoff for campaign briefs',
    body: 'We built a one-page brief that keeps creative direction, deadlines and feedback in one place.',
    sample: 'May I share a sample brief?', meeting: 'Could we walk through it together on Thursday?' },
  { name: '电商团队', to: 'E-commerce operations', subject: 'From a customer question to a clear next step',
    body: 'Our sample inbox groups customer questions by topic and highlights which ones still need a reply.',
    sample: 'Would you like to see a sample?', meeting: 'Is there a good time for a short demo this week?' },
] as const

export const departments = [
  { name: '商务拓展部', owner: '商务负责人', goal: '找到有明确报价协作需求的团队，交付可审阅的联系草稿。',
    cadence: '工作日 09:00', budget: 120, used: 26, source: '采购需求摘录', project: '制造业客户跟进',
    outcome: '核对询价分工 → 交付首封跟进稿 → 等待签阅', risk: '未确认对方是否有演示意愿，不直接预约。' },
  { name: '新媒体运营部', owner: '内容负责人', goal: '围绕小团队真实协作问题，每周整理三条可拍选题。',
    cadence: '每周一 08:30', budget: 80, used: 18, source: '短视频复盘摘录', project: '一人公司的工作日',
    outcome: '复盘上周内容 → 筛选主题 → 交付分镜草案', risk: '以示例数据录制，不展示客户原信和报价。' },
] as const
export const people = [
  { name: '商务负责人', job: '确认客户需求与跟进策略', dept: 0, skills: ['提案撰写','商机筛选'] },
  { name: '客户研究员', job: '核对机会来源及限制', dept: 0, skills: ['商机筛选'] },
  { name: '内容负责人', job: '编排选题与内容复盘', dept: 1, skills: ['选题策划','脚本撰写'] },
  { name: '短视频编导', job: '从选题到逐镜分镜', dept: 1, skills: ['脚本撰写'] },
] as const
export const sources = [
  { title: departments[0].source, type: '客户需求表 · 表 1', role: '客户研究员',
    text: '样本团队每周收到多封询价邮件。当前没有统一的负责人和跟进日期，容易重复联络。', scope: '只读 · 商务拓展部' },
  { title: departments[1].source, type: '复盘笔记 · 第 04 期', role: '内容负责人',
    text: '上期评论集中在“第一步怎么做”。本期先展示结果，再逐步拆解；观察前五秒留存。', scope: '只读 · 新媒体运营部' },
  { title: '协作痛点摘要', type: '跨部门摘要 · 已脱敏', role: '内容负责人',
    text: '小团队的主要难点是交接责任不清，选题可从一条询价如何流转开始。', scope: '仅选题 · 新媒体运营部' },
] as const
const attempt = (id: string, minute: number, goal: string, text = ''): RunView => ({
  runId: id, chatId: id, goal, text, status: text ? 'succeeded' : 'running',
  startedAt: new Date(new Date().setHours(9, minute, 0, 0)).toISOString(),
  receiptStatus: text ? 'pending' : null, selection: null,
})
export const runs = [
  attempt('letter',10,'起草三封首轮跟进邮件','三份草稿已整理。建议先询问对方是否希望收到样例，等收到回复再约演示。'),
  attempt('research',6,'核对制造业采购需求'),
  attempt('video',-6,'本周短视频选题','一封询价邮件，谁来接？\n先给观众看一份无人跟进的询价单，再示范如何补上负责人和下一步日期。\n\n镜头一 · 两个人同时回复同一封邮件。\n镜头二 · 让每条询价只有一个负责人。\n镜头三 · 对照一周后仍未处理的询价数。'),
  attempt('recap',-30,'复盘上周视频表现'),
]
export const catalog: ModelCatalog = { revision: 'studio-sample-only', defaultRef: 'draft',
  choices: ['draft','editor','analysis','reader','writer','summary','planner','review'].map(model => ({ ref: model, provider: '示例模型', model })) }
export const runDepartments: Record<string, number> = { letter: 0, research: 0, video: 1, recap: 1 }
