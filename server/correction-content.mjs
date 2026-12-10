/**
 * server/correction-content.mjs
 *
 * “关闭时间 20:00 → 19:00”更正专题的种子内容。
 *
 * 设计要点（对应本题验收）：
 *  - 旧公告原文（snapshot）是**不可变证据快照**：全文较大（约数百 KB），
 *    包含当时公布的完整公告、附件细则与全部资料正文，关闭时间固定为 20:00；
 *  - 当前入口只读取轻量结论（见 correction-store.mjs 的 current 视图），
 *    不持有、不返回旧全文；
 *  - 所有大段文本均为确定性生成（无随机数、无当前时间），保证重复播种一致。
 */

export const CORRECTION_AGENDA = Object.freeze({
  id: 'agenda-xfl-update-2026',
  noticeId: 'notice-xfl-20261208',
  snapshotId: 'snap-xfl-20261208-r1',
  // 证据链接能力键：随旧公告页脚与更正记录一起分发；证据接口必须校验。
  evidenceKey: 'evk_xfl20261208_r1_9f3a7c2e8b1d4a6f0c5e2b8a7d3f1c90',
  evidenceMarker: 'EV-SNAP-XFL-R1-7F3A9C2E-2000',
  title: '关于召开幸福里片区城市更新方案听证会的公告',
  agendaTitle: '幸福里片区城市更新方案听证会',
  businessName: '听证报名暨书面意见提交',
  venue: '幸福里社区服务中心三层听证厅（幸福里街 18 号）',
  hearingDate: '2026-12-10',
  hearingWeekday: '星期四',
  organizer: '幸福里片区城市更新工作专班',
  contact: '0571-8800-2026（工作日 9:00–17:00）',
  // 更正前的原始关闭时刻（北京时区）。
  originalClosingClock: '20:00',
  originalClosingLabel: '2026年12月10日（星期四）20:00',
  originalClosingIso: '2026-12-10T20:00:00+08:00',
  // 听证当日的其他时间点（用于核对“议项与日程一致”）。
  hearingStartLabel: '2026年12月10日（星期四）19:30 开始签到，20:30 正式开会',
  publishedAt: '2026-12-08T01:00:00.000Z', // 北京时间 2026-12-08 09:00
  publishedAtLabel: '2026年12月8日 09:00（北京时间）',
});

const GRIDS = [
  '幸福里第一网格（1–6 幢）',
  '幸福里第二网格（7–12 幢）',
  '幸福里第三网格（13–18 幢）',
  '幸福里第四网格（南苑片区）',
  '幸福里第五网格（北苑片区）',
  '幸福里第六网格（沿街商铺段）',
];

const RECEIVE_POINTS = [
  '幸福里社区服务中心一层 101 窗口',
  '幸福里街 18 号城市更新专班接待室',
  '各网格党群服务点（工作时段代收件）',
  '幸福里官方办事小程序“听证报名”栏目（线上）',
];

/** 确定性伪随机（仅用索引做取模，不使用 Math.random）。 */
function pick(arr, i) {
  return arr[i % arr.length];
}

function pad(n, len = 2) {
  return String(n).padStart(len, '0');
}

/** 核心公告正文（手工撰写，承载关键事实与 20:00 原始时刻）。 */
function coreNotice(a) {
  return [
    `幸福里片区城市更新工作专班公告（第 XFL-2026-01 号）`,
    ``,
    `为充分听取居民和利害关系人对《幸福里片区城市更新方案（征求意见稿）》的意见，根据《重大行政决策程序暂行条例》《浙江省行政程序办法》及本市听证有关规定，决定召开${a.agendaTitle}。现将有关事项公告如下：`,
    ``,
    `一、听证事项`,
    `（一）《幸福里片区城市更新方案（征求意见稿）》中关于老旧住宅修缮、公共空间再造、停车与慢行系统调整、社区配套用房布局等内容；`,
    `（二）更新实施时序、过渡期安排与居民分担原则；`,
    `（三）居民普遍关注的采光、噪声、施工组织与补偿安置衔接问题。`,
    `本公告对应议项编号：${a.id}。居民在当前入口与历史证据入口中核对的必须是同一议项。`,
    ``,
    `二、听证时间与地点`,
    `听证时间：${a.hearingStartLabel}。`,
    `听证地点：${a.venue}。`,
    `报名与书面意见提交的关闭时间（以本公告第一版原文为准）：${a.originalClosingLabel}。`,
    `特别提示：关闭时间为 ${a.hearingDate} ${a.originalClosingClock}，逾期系统关闭报名与意见提交通道；现场收件窗口同步停止收件。`,
    ``,
    `三、报名方式与材料`,
    `（一）线上报名：通过幸福里官方办事小程序“听证报名”栏目填写姓名、联系方式、所在网格与诉求摘要；`,
    `（二）线下报名：前往${RECEIVE_POINTS.slice(0, 3).join('；')}提交纸质报名表；`,
    `（三）书面意见可与报名一并提交，也可在关闭时间前通过同一渠道单独提交；`,
    `（四）委托他人参加的，须提交授权委托书及双方身份证明复印件；`,
    `（五）旁听名额 60 个，按报名先后顺序确认，额满即止。`,
    ``,
    `四、参会与陈述规则`,
    `（一）听证参加人应于 19:30 前到达听证厅签到，凭报名确认码入场；`,
    `（二）发言人按报名诉求类别分组依次陈述，每人每次不超过 8 分钟；`,
    `（三）同一事项意见相同的，可推选代表陈述；`,
    `（四）听证会全程录音录像，听证笔录经参会人核对后签字确认；`,
    `（五）参会人员应遵守会场秩序，不得喧哗、哄闹或未经允许录音传播。`,
    ``,
    `五、公告发布与证据存档`,
    `本公告第一版于 ${a.publishedAtLabel} 在官方公告栏、社区公示栏与官方办事页面同步发布。`,
    `为便于事后核对“当时公布的内容”，本第一版全文（含全部附件与资料正文）已形成不可变证据快照，快照编号 ${a.snapshotId}，证据标记 ${a.evidenceMarker}。`,
    `证据链接：/evidence/${a.snapshotId}?k=${a.evidenceKey}（仅限查证人员凭链接复原，链接内容与本公告发布时完全一致）。`,
    ``,
    `六、咨询与监督`,
    `咨询电话：${a.contact}；监督电话：0571-12345。`,
    `本公告由${a.organizer}负责解释。`,
    ``,
    `${a.organizer}`,
    `${a.hearingDate} 09:00`,
    ``,
    `——以下为附件与全套办事资料原文（旧全文组成部分，按需完整存档）——`,
  ].join('\n');
}

/** 生成一个附件细则章节（内容较长但确定性、贴合主题）。 */
function annexSection(index, a) {
  const topics = [
    '报名资格与身份核验细则',
    '书面意见格式与提交规范',
    '授权委托与代理参会规则',
    '听证陈述分组与发言顺序安排',
    '听证笔录制作、核对与送达规则',
    '旁听席位分配与入场管理办法',
    '公示栏张贴与网格送达记录规范',
    '线上报名系统数据与隐私保护说明',
    '无障碍参会与适老化服务安排',
    '施工期噪声与扬尘控制承诺条款',
    '停车与慢行系统调整说明',
    '公共空间与配套用房布局图解说明',
    '过渡期临时安置与搬迁衔接安排',
    '居民诉求分类与答复口径索引',
    '听证意见采纳情况反馈流程',
    '证据材料封存与查阅规则',
    '更正、补正与公告版本管理办法',
    '应急顺延与场地变更通知机制',
    '志愿者服务与现场引导方案',
    '信息公开目录与归档清单',
  ];
  const topic = pick(topics, index);
  const grid = pick(GRIDS, index);
  const point = pick(RECEIVE_POINTS, index);
  const clauses = [];
  const clauseCount = 12 + (index % 4); // 12–15 条
  for (let c = 1; c <= clauseCount; c += 1) {
    const variant = (index * 7 + c * 3) % 6;
    const body = [
      `第 ${c} 条（适用范围）本细则适用于${a.agendaTitle}相关的${topic}工作，覆盖${grid}及周边关联楼栋，`
        + `所有通过${point}等渠道参与的居民与利害关系人均应遵照执行。`,
      `第 ${c} 条（办理时点）与本细则配套的报名、材料补交与意见提交，其关闭时间统一为 ${a.hearingDate} ${a.originalClosingClock}；`
        + `任何渠道以系统服务器时间或收件登记时间为准，提前或延后的口头说明不改变公告载明的关闭时刻。`,
      `第 ${c} 条（材料要求）申请人应提供真实、完整的姓名、联系方式、所在网格与诉求描述；`
        + `材料一式两份，电子件采用 PDF 或清晰照片，单个文件不超过 20 MB；材料不全的，窗口应一次性告知补正。`,
      `第 ${c} 条（核验方式）线下提交由窗口工作人员核对身份与报名表；线上提交由系统生成报名确认码，`
        + `工作人员在 ${a.hearingDate} 19:30 签到时核验确认码与身份证件。`,
      `第 ${c} 条（顺序安排）陈述顺序按“诉求类别分组＋报名时间先后”确定：第 ${index + 1} 组对应${topic}类别，`
        + `每组推选不超过 3 名代表，代表发言每人 8 分钟，补充发言每人不超过 2 分钟。`,
      `第 ${c} 条（记录与送达）听证笔录由记录员现场制作，参会人核对无误后逐页签字；`
        + `书面意见及证据材料编号登记，原件退还、复印件存档，送达采用现场签收、网格转告或预留地址邮寄三种方式。`,
    ][variant];
    const extra = `本条款在执行中如与公告正文不一致，以公告正文第一版（快照 ${a.snapshotId}，证据标记 ${a.evidenceMarker}）为准；`
      + `如公告后续依法更正，应以更正后发布的当前结论为准，第一版原文仍作为历史证据封存，不被覆盖或删除。`;
    clauses.push(`${body}\n${extra}`);
  }
  return [
    `附录 ${pad(index + 1)}：${topic}（第一版全文）`,
    `对应议项：${a.id}；适用网格：${grid}；受理点：${point}。`,
    `本附录为 ${a.noticeId} 号公告不可分割的组成部分，发布时与公告正文同时生效；其中所有涉及关闭时间的表述均为 ${a.originalClosingLabel}。`,
    ``,
    ...clauses,
    `（附录 ${pad(index + 1)} 完）`,
    ``,
  ].join('\n');
}

/** 生成全套资料正文（每份资料本身也是长文本，扩大“旧全文”读取范围）。 */
function buildMaterials(a) {
  const defs = [
    { id: 'mat-registration-form', title: '附件1：听证报名暨意见提交表（空白模板与填写说明）', pages: 12, kind: '表单模板' },
    { id: 'mat-authorization', title: '附件2：授权委托书（模板）', pages: 4, kind: '法律文书' },
    { id: 'mat-plan-excerpt', title: '附件3：幸福里片区城市更新方案（征求意见稿）节选', pages: 48, kind: '方案文本' },
    { id: 'mat-site-map', title: '附件4：更新范围与听证场地示意图（文字版说明）', pages: 16, kind: '图则说明' },
    { id: 'mat-qa', title: '附件5：居民常见问题问答（第一版，共 60 问）', pages: 22, kind: '问答汇编' },
    { id: 'mat-grid-roster', title: '附件6：六个网格受理点与公示栏清单', pages: 10, kind: '清单台账' },
    { id: 'mat-agenda-detail', title: '附件7：听证议程与发言分组安排表', pages: 6, kind: '议程表' },
    { id: 'mat-evidence-index', title: '附件8：证据材料目录与封存规则', pages: 8, kind: '证据目录' },
  ];
  return defs.map((d, idx) => {
    const sections = [];
    const blocks = 7 + idx; // 每份资料 7–14 个段落块（完整正文仍随证据接口返回）
    for (let i = 1; i <= blocks; i += 1) {
      sections.push(
        `【${d.title} · 第 ${i} 节】\n`
        + `本节属于旧公告第一版资料 ${d.id} 的原文内容，对应议项 ${a.id}（${a.agendaTitle}）。`
        + `资料版本：第一版（随 ${a.publishedAtLabel} 公告发布）；标称页数 ${d.pages} 页；资料类别：${d.kind}。\n`
        + `内容要点 ${i}：就幸福里片区城市更新中与居民切身利益相关的事项作出说明，包括但不限于实施范围、`
        + `修缮标准、公共空间布局、停车与慢行组织、施工时序、噪声扬尘控制、过渡期安排、意见反馈与采纳机制。`
        + `本资料中所有办理时限均服从公告载明的关闭时间 ${a.originalClosingClock}（${a.hearingDate}）；`
        + `证据快照编号 ${a.snapshotId}，证据标记 ${a.evidenceMarker}。\n`
        + `执行说明 ${i}：居民可在关闭时间前通过线上小程序或任一网格受理点提交本资料所对应的表格与意见；`
        + `查证人员可凭证据链接调阅本资料全文，系统按证据范围完整返回，不做摘要、不做裁剪。`,
      );
    }
    const content = [
      `${d.title}`,
      `资料编号：${d.id}｜版本：v1（第一版）｜页数：${d.pages}｜类别：${d.kind}`,
      `所属公告：${a.title}（${a.noticeId}）｜议项：${a.id}`,
      `发布时间：${a.publishedAtLabel}｜关闭时间以公告正文为准：${a.originalClosingLabel}`,
      ``,
      ...sections,
      `（${d.title} 全文完；本资料为不可变证据快照的一部分。）`,
    ].join('\n\n');
    return {
      id: d.id,
      title: d.title,
      kind: d.kind,
      version: 'v1',
      pages: d.pages,
      // 轻量索引使用的一句话摘要（当前入口只读取这些元数据）。
      summary: `第一版${d.kind}，共 ${d.pages} 页，随旧公告全文存档；当前入口仅提供索引，不返回正文。`,
      content,
      contentBytes: Buffer.byteLength(content, 'utf8'),
    };
  });
}

/** 构建不可变旧公告快照。 */
export function buildOriginalSnapshot() {
  const a = CORRECTION_AGENDA;
  const core = coreNotice(a);
  const annexes = Array.from({ length: 8 }, (_, i) => annexSection(i, a));
  const materials = buildMaterials(a);
  const fullText = [
    `证据复原标记（开篇）：${a.evidenceMarker}`,
    `快照编号：${a.snapshotId}｜公告编号：${a.noticeId}｜内容版本：第一版（原始发布）`,
    ``,
    core,
    ``,
    annexes.join('\n\n'),
    ``,
    `==================== 资料正文结束 / 公告旧全文结束 ====================`,
    `证据复原标记（结尾）：${a.evidenceMarker}`,
    `再次确认：本快照发布时载明的报名暨书面意见提交关闭时间为 ${a.originalClosingLabel}（时钟时刻 ${a.originalClosingClock}）。`,
  ].join('\n');

  return {
    id: a.snapshotId,
    agendaId: a.id,
    noticeId: a.noticeId,
    kind: 'original-announcement-snapshot',
    version: 1,
    immutable: true,
    title: a.title,
    publishedAt: a.publishedAt,
    publishedAtLabel: a.publishedAtLabel,
    closingClock: a.originalClosingClock,
    closingLabel: a.originalClosingLabel,
    closingIso: a.originalClosingIso,
    hearingDate: a.hearingDate,
    hearingStartLabel: a.hearingStartLabel,
    venue: a.venue,
    organizer: a.organizer,
    contact: a.contact,
    agenda: {
      id: a.id,
      title: a.agendaTitle,
      businessName: a.businessName,
      venue: a.venue,
      hearingDate: a.hearingDate,
      organizer: a.organizer,
    },
    evidenceMarker: a.evidenceMarker,
    evidenceKey: a.evidenceKey,
    fullText,
    materials,
  };
}

/** 当前入口使用的轻量资料索引（不含正文）。 */
export function lightMaterialIndex(snapshot) {
  return snapshot.materials.map((m) => ({
    id: m.id,
    title: m.title,
    kind: m.kind,
    version: m.version,
    pages: m.pages,
    summary: m.summary,
    contentBytes: m.contentBytes,
  }));
}
