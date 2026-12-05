/**
 * turn 编排器：一条入站消息 → 一次 DSH turn → TurnResult。
 *
 * 顺序敏感点（都来自真实事故形态）：
 *   1. **先注册 turn 等待者，再发 prompt**——反过来会漏掉先到的 turn/start，
 *      等待者干等到超时，群里表现为「已读不回且无报错」；
 *   2. **prompt 失败要取消等待者**（通过 turn-store 之外的 waiter 超时兜底，
 *      但显式失败路径必须让本轮立刻结束并记录，不能挂着）；
 *   3. **回合文本不产生任何出站动作**：模型要发言必须显式调用发送工具
 *      （chat_qq_send_message 等）→ adapter-tools → 适配器 `/v1/actions`。
 *      因此提示词里「文本只是思考、不会自动发送」是事实，而不是靠开关维持的约定。
 */
import { randomUUID } from 'node:crypto';

/**
 * 超时取消：turn 超时**不等于 DSH 已停止**。不发 session/cancel 的话，上一轮
 * 继续在 DSH 里跑，队列中的下一个 job 会与它并发写同一会话（lane 在 turn
 * 返回前保持 busy，取消确认后才释放）。
 *
 * 取消失败只记日志：把超时结果改写成 error 对调用方没有任何价值。
 */
async function cancelTimedOutTurn({ dsh, sessionId, turnId, logger }) {
  try {
    await dsh.callUnary('session/cancel', { sessionId }, AbortSignal.timeout(5000));
    logger(`turn ${turnId} timed out; session/cancel sent for ${sessionId}`);
  } catch (error) {
    logger(`turn ${turnId} timed out; session/cancel failed for ${sessionId}: ${error?.message ?? error}`);
  }
}

/**
 * 非正常结束的终态必须自带 error 详情。
 *
 * 只搬 `ended.status` 的老写法会落出 `status:error / error:null` 的记录
 * （2026-11-16 实测有 4 条），等于把「为什么失败」永久丢失。
 */
function endedError(ended) {
  if (ended.status === 'timeout') {
    return { code: 'E_TURN_TIMEOUT', message: '等待 DSH 回合结束超时（会话可能仍在跑）' };
  }
  if (ended.status === 'aborted') {
    return {
      code: 'E_TURN_ABORTED',
      message: ended.dropped ? '等待者被丢弃（prompt 失败或本轮已取消）' : 'DSH 回合被中断',
    };
  }
  if (ended.status === 'error') {
    const reason = ended.reason ?? {};
    // 注意别把 `kind: 'error'` 当成原因：它只是状态的复述，写进日志等于没写。
    const detail = reason.message ?? reason.error?.message ?? reason.code
      ?? (reason.kind && reason.kind !== ended.status ? reason.kind : null);
    return {
      code: 'E_TURN_ENDED',
      message: detail ? `DSH 会话以 error 结束：${detail}` : 'DSH 会话以 error 结束（DSH 未提供原因）',
    };
  }
  return { code: 'E_TURN_UNEXPECTED', message: `未知的 DSH 回合终态：${ended.status}` };
}

function classifyError(error) {
  const message = String(error?.message ?? error);
  // 显式错误码优先：session-registry 会把「DSH 未就绪」标成 E_DSH_NOT_READY，
  // 若让它落到下面的 /preset/ 规则就会被抹成 E_POLICY，丢掉可操作信息。
  if (typeof error?.code === 'string' && /^E_[A-Z0-9_]+$/.test(error.code)) return error.code;
  const tagged = /^([A-Z][A-Z0-9_]{2,}):/.exec(message.trim());
  if (tagged) return tagged[1];
  if (/preset|fail-closed/i.test(message)) return 'E_POLICY';
  if (/ECONNREFUSED|ENOTFOUND|fetch failed|timeout|abort|DSH 鉴权不可用/i.test(message)) return 'E_DSH_DOWN';
  return 'E_INTERNAL';
}

/**
 * 合成事件（kind=event）的 prompt 合成：适配器只送 wake 标记 + 快照，不送终稿。
 * 这样「等待回推 / 冒泡唤醒」的语义由网关统一表达，适配器不需要各自拼文案。
 */
function syntheticEventPrompt(envelope) {
  const wake = envelope.wake ?? {};
  const conversation = envelope.conversation ?? {};
  const where = conversation.kind === 'group' ? `群 ${conversation.id}` : `会话 ${conversation.id ?? '?'}`;
  // 三态（2026-11-18）：user=真实用户消息触发的唤醒；proactive=定时器/冒泡；wait=登记回推。
  // 曾经 user 消息唤醒也走 proactive 文案（「不是有人点名你，可以不说话」），直接压制
  // 模型回复意愿——间歇性「写了回复却不调发送工具」的根因，见 wakeSchema 注释。
  const kind = wake.kind === 'wait' ? 'wait' : (wake.kind === 'user' ? 'user' : 'proactive');
  const label = kind === 'wait' ? '等待唤醒' : (kind === 'user' ? '新消息唤醒' : '主动唤醒');
  const lines = [`【唤醒事件】${label}（${where}）`];
  if (wake.status === 'timeout') {
    lines.push('等待已超时：这段时间没有满足条件的新消息。');
  } else if (kind === 'user') {
    // 用户真实消息触发的唤醒：快照里有等着你回应的话，基调必须是「优先回应」，
    // 不允许出现「可以不说话」式的暗示（那是定时器主动唤醒专属的基调）。
    lines.push('这次唤醒由真实的新消息触发——有人直接给你发消息并明确在等你回应（见下方快照）。先读消息、按人设回应；有未回应的用户消息时，先调用发送工具回复，再考虑收尾动作。');
  } else if (kind === 'proactive') {
    // 适配器侧定时器（冒泡/主动机会）触发的唤醒：不是有人点名，可以主动开
    // 话题或接续气氛，也可以判断此刻不需要说话（不调用任何发送动作）。
    lines.push('适配器的定时器触发了这次唤醒——这不是有人点名你：可以主动开话题或接续气氛；判断此刻不需要说话，就不调用任何发送动作。');
  } else {
    lines.push('你此前登记等待的新消息已经到达。');
  }
  const snapshot = Array.isArray(envelope.snapshot) ? envelope.snapshot.slice(-20) : [];
  if (snapshot.length > 0) {
    lines.push('', kind === 'wait' ? '【等待期间的消息】' : '【最近的消息】');
    // 消歧锚定规则（2026-12-05）：群聊多人说话时「回谁」必须自明——被顶走的
    // 消息没有引用/@就无从对号。放在快照头部，模型读到 id 之前先读到规则。
    if (conversation.kind === 'group') {
      lines.push('（群里多人在说话时，回应对象不是最新一条消息就必须锚定：引用用 replyToMessageId=[msg:id] 里的 id，@用 (QQ号)。无歧义回复最新消息则不用。）');
    }
    for (const entry of snapshot) {
      const at = typeof entry?.at === 'string' && entry.at ? `${entry.at} ` : '';
      // 锚定凭据（2026-12-05 消歧锚定）：[msg:id] 是引用（replyToMessageId）凭据、
      // (userId) 是 @（atUserId）凭据——回复对象的消息不紧挨着最新消息（被顶走/
      // 中间插了别人的话）时必须用其一锚定，否则群里没人知道在回谁。快照条目缺
      // id 的（旧 bridge、合成条目）优雅降级不渲染标签。
      const msgTag = entry?.messageId != null && String(entry.messageId).trim() !== '' ? `[msg:${entry.messageId}] ` : '';
      const uid = entry?.userId != null && String(entry.userId).trim() !== '' && String(entry.userId) !== String(entry?.sender ?? '')
        ? `(${entry.userId})` : '';
      lines.push(`- ${msgTag}${at}${entry?.sender ?? ''}${uid}：${entry?.text ?? ''}`);
    }
  }
  lines.push('', kind === 'user'
    ? '请基于以上内容继续处理；快照里未回应的用户消息需要你调用发送工具回应。'
    : '请基于以上内容继续处理；如果不需要接话，可以保持沉默。');
  return lines.join('\n');
}

function fallbackPrompt(record) {
  // P1 占位：P2 的 ContextAssembler（persona/memory/snapshot/时间）会整体替换。
  // 保留信封关键字段，保证灰度会话在 P2 上线前也能产出可用的 turn。
  const { conversation, message, window } = record.envelope ?? {};
  const where = conversation?.kind === 'group' ? `群 ${conversation.id}` : `会话 ${conversation?.id ?? '?'}`;
  const lines = [
    `【平台消息】${where}`,
    `发送者：${message?.sender?.name ?? '未知'}（${message?.sender?.id ?? '?'}）`,
  ];
  // 触发消息锚定凭据（2026-12-05 消歧锚定）：引用本条消息时 replyToMessageId 的值。
  if (message?.id != null && String(message.id).trim() !== '') {
    lines.push(`（本条消息 id=${message.id}，引用回复时 replyToMessageId 用它）`);
  }
  // 会话窗口快照（wx 统一窗口模式）：注入触发消息之前的同会话上下文，
  // 让模型看到对方连发了什么/群里在聊什么。时间正序、排除触发消息自身。
  // 呈现格式对齐 qq 快照视图（compactModelMessage）：本地钟 HH:MM（跨天
  // MM-DD HH:MM）+ ago 相对时间分档（s/m/h/d）+ 头部 now 锚点。
  if (Array.isArray(window) && window.length > 0) {
    const nowSec = Date.now() / 1000;
    const fmtAt = (ts) => {
      const d = new Date(ts * 1000);
      const hm = `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
      const now = new Date();
      const sameDay = d.getFullYear() === now.getFullYear()
        && d.getMonth() === now.getMonth() && d.getDate() === now.getDate();
      return sameDay ? hm : `${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')} ${hm}`;
    };
    const fmtAgo = (ts) => {
      const s = Math.max(0, Math.round(nowSec - ts));
      if (s < 60) return `${s}s`;
      if (s < 3600) return `${Math.round(s / 60)}m`;
      if (s < 86400) return `${Math.round(s / 3600)}h`;
      return `${Math.round(s / 86400)}d`;
    };
    lines.push('【会话最近上下文】（按时间正序，本条触发消息不在其中）');
    for (const w of window) {
      const at = w.ts > 0 ? `${fmtAt(w.ts)} ` : '';
      const ago = w.ts > 0 ? `（${fmtAgo(w.ts)}前）` : '';
      lines.push(`- ${at}${w.senderName}：${w.text}${ago}`);
    }
    const newest = window[window.length - 1];
    if (newest?.ts > 0) {
      lines.push(`（当前时间 ${fmtAt(nowSec)}，最后一条上下文距今 ${fmtAgo(newest.ts)}）`);
    }
  }
  lines.push(`内容：${message?.text ?? ''}`);
  return lines.join('\n');
}

export function createTurnRunner({
  config, dsh, registry, gateway, queue, turns, executorRegistry = null,
  pipeline = null, toolHost = null, mailbox = null, ledger = null,
  // 回合结束通知（2026-11-17）：适配器侧唤醒防重入（pendingWakeKeys）需要「AI 说完了」
  // 的信号来释放——此前只有防卡死租约兜底，回合正常结束后该会话仍被视为繁忙，
  // 期间所有新消息被静默暂存。wsHubRef 晚绑定（main.mjs），测试传 null 即无通知。
  notifyTurnEnded = null,
  logger = () => {}, metrics = null, now = Date.now,
}) {
  const chat = config.chat ?? {};

  // P4.x 会话首轮判定：发过 prompt 的 sessionKey 集合（启动按内存 turn store
  // 播种 + 运行期增量）。判定归网关——供料型 once 规则与外部步骤 firstTurn
  // ctx 的共同数据源。已知局限：turn store 内存有上限轮转，重启后旧会话历史
  // 不可见 → 可能再次判为首轮（once 重复注入，代价有限，按尽力而为语义记录）。
  const promptedSessions = new Set();
  for (const { record } of turns.recent(Math.min(turns.size, 2000))) {
    if (record?.sessionKey) promptedSessions.add(record.sessionKey);
  }

  async function runTurn(record) {
    const started = now();
    const { turnId, sessionKey } = record;
    const envelope = record.envelope ?? {};
    const ctx = {
      sessionKey,
      turnId,
      turnToken: randomUUID(),
      platform: envelope.platform,
      // kind 一起下发：适配器要用它拼本地会话 key（`group:456` / `room:789`），
      // 只给 conversationId 时群号与私聊号无法区分。
      target: { platform: envelope.platform, conversationId: envelope.conversation?.id, kind: envelope.conversation?.kind },
      budget: { timeoutMs: 15000 },
    };
    // 唤醒观测：等待回推 / 冒泡各记一笔，运维要看得出「这一轮是谁叫醒的」。
    if (envelope.wake) {
      metrics?.inc('gateway_wake_total', {
        kind: envelope.wake.kind ?? 'unknown',
        status: envelope.wake.status ?? 'arrived',
      });
    }
    let turnResult;
    // 工具统计：文本不再自动投递，/v1/turns 里的 tools 是「模型到底发没发」的唯一证据。
    let toolStats = null;
    let promptTextOverride = null;
    let bootstrapBlock = ''; // 会话初始提示词附加块（mailbox 预写且未注入过时非空）
    let assembledInfo = null; // try 块外也要读（turns.put 记录 context 信息），故声明在外层
    let droppedByPipeline = false;
    // 提到 try 外：catch 里要用它清理等待者（sessionId 在 try 内声明会取不到）。
    let sessionId = null;
    try {
      sessionId = await registry.getOrCreate(sessionKey);
      // 排障锚点：会话就绪（新建或复用）后立即留痕——「回合静默不动」时第一个要
      // 判断的就是卡在这一步还是卡在等事件流（见下面 prompt sent 那条）。
      logger(`turn ${turnId} session ready: ${sessionId}`);

      // P3：把本 turn 登记进 ToolHost（工具调用凭 turnId+turnToken 找到活跃
      // turn）。成功与失败路径都要注销（Map.delete 幂等，见 catch 分支）。
      if (toolHost) toolHost.registerTurn({ turnId, turnToken: ctx.turnToken, sessionKey });

      // P4：入站游标登记进 mailbox（GATEWAY_STATE=on 时）。seq 由适配器在
      // envelope.message 里带上（契约里的可选字段）；没有 seq 的入站（旧适配器、
      // 合成事件）不推进游标——宁可漏记也不猜。镜像乱序由 mailbox 的单调 max 兜底。
      if (mailbox && Number.isSafeInteger(envelope.message?.seq)) {
        mailbox.recordInbound({
          sessionKey,
          seq: envelope.message.seq,
          messageId: envelope.message?.id ?? null,
          senderId: envelope.message?.sender?.id ?? null,
        });
      }

      // ── V2 P2 管线（默认接管拼装）─────────────────────────────────────────
      // 在登记 DSH 等待者**之前**执行：管线只做消息加工，不碰 DSH 会话；
      // drop 短路时本轮不进 DSH、不等待（见下），先行执行避免白挂一个
      // turn 超时窗口。入口 text 与旧路径同源：适配器终稿 → 合成事件文案 → 兜底。
      if (pipeline) {
        const baseText = envelope.prompt?.text
          ?? (envelope.kind === 'event' ? syntheticEventPrompt(envelope) : fallbackPrompt(record));
        const isFirstTurnOfSession = !promptedSessions.has(sessionKey);
        const forwarded = await pipeline.runForward({
          consumerId: envelope.adapterId,
          sessionKey,
          turnId,
          turnToken: ctx.turnToken,
          envelope,
          text: baseText,
          isFirstTurnOfSession,
          now: started,
        });
        // bootstrap 初始提示词（2026-11-28 对齐 qq）：mailbox 有预写且未注入过 →
        // 一次性附加进 prompt 尾部；注入标记在 prompt 送达后落（promptedSessions.add
        // 同点），drop/发送失败不标记，下轮仍注入。recordInbound（上方）已 ensure 状态。
        if (mailbox) {
          const snap = mailbox.snapshot(sessionKey);
          if (snap?.exists && snap.initialPrompt && !snap.initialPromptInjectedAt) {
            bootstrapBlock = `\n\n【会话初始提示词（操作者预写，仅此一次注入，请遵循）】\n${snap.initialPrompt}`;
          }
        }
        assembledInfo = {
          engine: 'pipeline',
          verdict: forwarded.verdict ?? 'pass',
          chars: forwarded.chars ?? 0,
          degraded: forwarded.degraded === true,
          dropped: forwarded.dropped ?? [],
          steps: forwarded.steps ?? [],
          fallback: false,
        };
        if (!forwarded.ok) {
          // 引擎失败（配置错误等）：回退适配器 prompt——fail-safe，与旧 fallback 同语义。
          assembledInfo.fallback = true;
          logger(`pipeline failed turn=${turnId}, fallback to adapter prompt`);
        } else if (forwarded.verdict === 'drop') {
          // drop 短路：turn 按「无消息」处理。幂等键已在 inbound 阶段落盘
          //（不变量 §5.3），本轮不发 prompt、不留 DSH 痕迹；凭据即时注销。
          droppedByPipeline = true;
          if (toolHost) toolStats = toolHost.releaseTurn(turnId);
          metrics?.inc('gateway_turn_total', { result: 'dropped' });
          logger(`turn ${turnId} dropped by pipeline${forwarded.reason ? `: ${forwarded.reason}` : ''}`);
        } else if (forwarded.text) {
          promptTextOverride = forwarded.text;
        }
      }

      if (droppedByPipeline) {
        turnResult = { v: 1, turnId, status: 'completed', actions: [], degraded: ['pipeline:dropped'] };
      } else {
        // 空响应防御（2026-12-05）：mux 会话失活（如 DSH 侧手动归档）时连推理都
        // 不执行——turn 以「completed + 无文本 + usage=null + 零工具调用」假完成
        // （实测 4 连：prompt 发出后 1.4s 干净结束，usage=null，网关静默当正常，
        // 群聊无回复）。判定到该形态 → retire 会话映射强制重建，重试一次；
        // 二次仍空标 E_EMPTY_RESPONSE 明确报错，绝不静默。
        // 潜水/思考轮不误伤：推理执行了 usage 必有值（thinking 也是 token），
        // 历史 60 turn 实证「有文本+usage=null」为 0——usage=null 是推理未执行的
        // 可靠证据；潜水节流发生在桥侧，到不了 turn 层。
        let attempt = 0;
        let emptyFinal = false;
        let stallFinal = false;
        let ended;
        while (true) {
        // 顺序敏感：先注册等待者（见文件头第 1 条）。
        const awaited = gateway.awaitTurn(sessionId, { timeoutMs: config.chat.turnTimeoutMs });

        // P3 转正：拼装只有管线一条路（pipeline off 时 promptTextOverride 恒空 =
        // 透传）。合成事件没有 prompt.text（适配器只送 wake + 快照）→ 网关合成。
        const promptText = (promptTextOverride ?? envelope.prompt?.text
        ?? (envelope.kind === 'event' ? syntheticEventPrompt(envelope) : fallbackPrompt(record))) + bootstrapBlock;
      const response = await dsh.prompt({ sessionId, text: promptText });
      logger(`turn ${turnId} prompt sent (${promptText.length} chars) -> 等待事件流`);
      if (!response.result?.ok) {
        const { code, message } = response.result?.error ?? {};
        throw new Error(`session.prompt rejected: ${code}: ${message ?? 'unknown'}`);
      }
      // prompt 已送达 DSH：once 注入（若有）从此进入会话历史，本会话不再是首轮。
      // drop/发送失败不标记——内容没进历史，下一 turn 仍按首轮判定。
      promptedSessions.add(sessionKey);
      // bootstrap 初始提示词随本轮进入会话历史：落注入标记（GATEWAY_STATE=on 时）。
      if (bootstrapBlock && mailbox) {
        try { mailbox.update({ action: 'mark_initial_prompt_injected', sessionKey, source: 'system' }); } catch { /* 标记失败不阻断回合 */ }
      }
      // stall 探活（2026-12-05）：等待事件流超过 turnStallProbeMs 无终态时，主动探
      // 会话活性（session/projections，最轻的既有端点）——失活则 dropWaiters 让
      // ended 立即返回、走下方重建重试，而不是干等 turnTimeoutMs（实测事故：三个
      // turn 挂 25+ 分钟）。探活 RPC 失败=网络问题，不能证明会话死，保守不动；
      // 唯 not-found 明确判死。会话存活（含 lastEventAt 有活动的推理中）一律不误伤。
      let stallDead = false;
      const stallMs = Number(config.chat.turnStallProbeMs) || 0;
      const stallTimer = stallMs > 0 ? setTimeout(() => {
        void (async () => {
          try {
            const probe = await dsh.callUnary('session/projections', { sessionId }, AbortSignal.timeout(5000));
            if (probe?.result?.ok === false) stallDead = true;
          } catch (error) {
            if (!/not[- ]?found/i.test(String(error?.code ?? '') + String(error?.message ?? ''))) return;
            stallDead = true;
          }
          if (!stallDead) {
            logger(`turn ${turnId} stall 探活（${Math.round(stallMs / 1000)}s 无终态）：会话 ${sessionId} 存活，继续等待`);
            return;
          }
          logger(`turn ${turnId} stall 探活判定会话失活 ${sessionId} → 丢弃等待者转入重建`);
          gateway.dropWaiters(sessionId);
        })();
      }, stallMs) : null;
      if (stallTimer?.unref) stallTimer.unref();
      ended = await awaited;
      if (stallTimer) clearTimeout(stallTimer);
      if (ended.status === 'timeout') {
        // 超时不等于 DSH 已停：必须显式取消，否则上一 turn 继续跑，下一 job 与它并发。
        await cancelTimedOutTurn({ dsh, sessionId, turnId, logger });
      }
      if (toolHost) toolStats = toolHost.releaseTurn(turnId);
      const emptyResponse = ended.status === 'completed' && !ended.text
        && (ended.usage == null) && (toolStats?.calls ?? 0) === 0;
      // waiter 被 drop 的两种来源（见 dropWaiters/dropAllWaiters 注释）：
      //   · stallDead=true —— 探活判死：会话确已失活，retire 后重建；
      //   · stallDead=false —— mux 重连 dropAllWaiters：会话状态未知，不 retire，
      //     直接 getOrCreate（幂等复用；DSH 重启时 applyModel not-found 自动重建）。
      const droppedWaiter = ended.dropped === true;
      if (!emptyResponse && !droppedWaiter) break;
      // 上限分型（2026-12-05）：空响应保持「重试一次后放弃」的原语义（attempt>=1）；
      // stall/drop 重建是新故障形态（DSH 侧不可用），放宽到 2 次仍不收敛才标错。
      if (emptyResponse && attempt >= 1) {
        emptyFinal = true;
        logger(`turn ${turnId} 空响应重试后仍空（sessionKey=${sessionKey}），标 E_EMPTY_RESPONSE`);
        break;
      }
      if (!emptyResponse && attempt >= 2) {
        stallFinal = true;
        logger(`turn ${turnId} 重建重试后 waiter 仍被丢弃（sessionKey=${sessionKey}，stallDead=${stallDead}），标 E_DSH_STALLED`);
        break;
      }
      attempt += 1;
      if (emptyResponse) {
        metrics?.inc('gateway_turn_empty_total', {});
        logger(`turn ${turnId} 空响应（无文本+usage=null+零工具调用）→ 退役会话 ${sessionId} 重建重试`);
        await registry.retire(sessionKey, `empty-response:${sessionId}`);
      } else {
        metrics?.inc('gateway_turn_stall_total', {});
        if (stallDead) {
          logger(`turn ${turnId} stall 探活判死 → 退役会话 ${sessionId} 重建重试`);
          await registry.retire(sessionKey, `stall-probe:${sessionId}`);
        } else {
          logger(`turn ${turnId} waiter 被丢弃（mux 重连清理）→ getOrCreate 自愈（不 retire）`);
        }
      }
      // 重建映射并重挂凭据/等待者：getOrCreate 内部 follow 幂等（见其注释）。
      sessionId = await registry.getOrCreate(sessionKey);
      logger(`turn ${turnId} session recreated: ${sessionId}`);
      if (toolHost) toolHost.registerTurn({ turnId, turnToken: ctx.turnToken, sessionKey });
        }
      turnResult = {
        v: 1,
        turnId,
        status: (emptyFinal || stallFinal) ? 'error' : ended.status,
        text: ended.text,
        // provider usage 原样落盘（桥接 token 账本从 /v1/usage 读，不再看 mux）。
        usage: ended.usage ?? null,
        degraded: [
          ...gateway.pendingFor(sessionId).map((entry) => entry.kind),
          ...(assembledInfo?.fallback ? ['context:fallback'] : []),
          ...(emptyFinal ? ['empty-response:retry-exhausted'] : []),
          ...(stallFinal ? ['stall:retry-exhausted'] : []),
        ],
        // 非 completed 一律带 error：见 endedError 的注释（error:null 无法排查）。
        ...(stallFinal
          ? { error: { code: 'E_DSH_STALLED', message: '事件流停滞（stall 探活/重连清理），会话重建重试后 waiter 仍被丢弃' } }
          : emptyFinal
          ? { error: { code: 'E_EMPTY_RESPONSE', message: '空响应（无文本/usage=null/零工具调用），会话退役重建重试后仍空' } }
          : ended.status === 'completed' ? {} : { error: endedError(ended) }),
      };
      metrics?.inc('gateway_turn_total', { result: turnResult.status });
      metrics?.observe('gateway_turn_ms', now() - started, { result: turnResult.status });
      // （releaseTurn 已移入空响应判定前的循环内：二次调用会覆盖 toolStats。）
      }
    } catch (error) {
      if (toolHost) toolStats = toolHost.releaseTurn(turnId);
      // prompt 抛错时等待者没人消费：不清理会挂到 timeoutMs，lane.waiters 无界增长。
      if (sessionId) gateway.dropWaiters?.(sessionId);
      const code = classifyError(error);
      turnResult = { v: 1, turnId, status: 'error', error: { code, message: String(error?.message ?? error) } };
      metrics?.inc('gateway_turn_total', { result: 'error' });
      logger(`turn ${turnId} failed (${code}): ${error?.message ?? error}`);
    }

    // DSH 会话流污染自愈（2026-11-23）：gateway 重启/重连会打断进行中的
    // 工具调用，DSH 内部 MCP client 会把不完整的 tool/result 写进会话流
    // （format v4 校验：toolCallId 与 tool 源不匹配）——该会话从此每次调
    // 工具都在同一处 error，永远无法自愈。识别到这类 error 时退役会话
    // （含 DSH 侧 retireSession 清理），下回合自动开全新干净会话。
    // （no-send fallback 已移除：error 回合本就不外发任何文本。）
    if (
      turnResult.status === 'error' &&
      /format v4|toolCallId matching/i.test(String(turnResult.error?.message ?? turnResult.error ?? ''))
    ) {
      try {
        await registry.retire(sessionKey, `DSH 会话流格式污染自愈：${String(turnResult.error?.message ?? turnResult.error).slice(0, 100)}`);
        metrics?.inc('gateway_session_retire_total', { result: 'format-poison' });
      } catch (error) {
        logger(`turn ${turnId} 会话污染自愈失败：${error?.message ?? error}`);
      }
    }

    turns.put(turnId, {
      ...record,
      status: turnResult.status === 'completed' ? 'completed' : turnResult.status,
      result: {
        status: turnResult.status,
        textLength: turnResult.text?.length ?? 0,
        degraded: turnResult.degraded ?? [],
        error: turnResult.error ?? null,
        context: assembledInfo,
        // 这一轮由谁唤醒（正常入站为 null）——排查「AI 怎么突然说话了」的第一现场。
        wake: envelope.wake ?? null,
        // token 用量（provider 原始桶）：GET /v1/usage 的唯一数据源。
        usage: turnResult.usage ?? null,
        // 工具调用账：calls=本轮工具调用数，sent=成功的发送类动作数。
        // no-send fallback 已于 2026-11-25 彻底移除（hy4flash 把内心独白写成
        // 回合文本被兜底原样发到 QQ，2026-11-24 私聊实测）——模型要发言必须
        // 真实调用发送工具，回合文本永远只是思考。
        tools: toolStats ?? { calls: 0, sent: 0 },
      },
      finishedAt: now(),
    });
    // usage-billing：turn 到达终态即入账（进程内直调，无 HTTP 轮询、无回看窗口）。
    // turnId 幂等由账本负责；model/provider 从网关自己的会话配置取。
    ledger?.ingestTurn({
      sessionKey: record.sessionKey,
      turnId,
      at: now(),
      usage: turnResult.usage ?? null,
      model: chat?.model,
      provider: chat?.provider,
      adapterId: record.envelope?.adapterId ?? null,
      // P4.x 平台维度：多平台统筹要能回答「QQ vs WX 各消费多少」。
      platform: record.envelope?.platform ?? null,
    });

    // 回合结束通知：ws 在线就推（sendTo 内部处理无连接），适配器不在线则靠其
    // 租约自愈；通知失败绝不影响回合本身（尽力而为语义）。
    try {
      const adapterId = record.adapterId ?? record.envelope?.adapterId ?? null;
      if (notifyTurnEnded && adapterId) {
        notifyTurnEnded({
          adapterId,
          payload: { v: 1, type: 'turn/status', turnId, sessionKey, status: turnResult.status, at: now() },
        });
      }
    } catch { /* 尽力而为 */ }
    return turnResult;
  }

  return {
    /** 由 core/server 在 mode=on 且会话命中灰度白名单时调用。 */
    submit(record) {
      const promise = queue.enqueue(record.sessionKey, () => runTurn(record));
      // 合并（同会话排队中被替换）或队列溢出丢弃时，落一条终态，避免 /v1/turns 永远查不到结果。
      promise
        .then((outcome) => {
          if (outcome?.coalesced || outcome?.dropped) {
            turns.put(record.turnId, {
              ...record,
              status: 'coalesced',
              note: outcome.dropped ? 'queue overflow, dropped' : 'superseded by newer inbound for the same session',
              finishedAt: now(),
            });
          }
        })
        .catch((error) => {
          // runTurn 内部已兜底；到这里说明队列基础设施本身坏了。
          logger(`turn ${record.turnId} infra failure: ${error?.message ?? error}`);
          turns.put(record.turnId, {
            ...record, status: 'error',
            error: { code: 'E_INTERNAL', message: String(error?.message ?? error) },
            finishedAt: now(),
          });
        });
      return promise;
    },

    status() {
      return {
        queued: queue.pendingCount,
        running: queue.runningCount,
        sessions: registry.size,
        pendingQuestions: gateway.pendingCount(),
      };
    },

    async stop() {
      gateway.stop();
    },
  };
}
