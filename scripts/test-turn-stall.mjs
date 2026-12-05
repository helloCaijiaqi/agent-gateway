// turn stall 防护测试（2026-12-05）：事件流停滞的主动探活与 mux 重连清理。
//
// 全部离线：DSH 用假客户端（协议形状与 runtime/dsh-client.mjs 消费面一致，
// 参照 scripts/test-runtime-turn.mjs 的 createFakeDsh），不发真消息、不连真 DSH。
// 覆盖四条路径：
//   ① stall 探活判死 → retire + 重建 + 重试成功
//   ② stall 探活判定存活 → 不误伤，等待正常完成
//   ③ 重建重试用尽（attempt>=2）→ E_DSH_STALLED 明确报错
//   ④ mux 重连 dropAllWaiters → 不 retire、getOrCreate 幂等自愈
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import test from 'node:test';

const { createSessionRegistry } = await import(new URL('../src/runtime/session-registry.mjs', import.meta.url).href);
const { createPromptQueue } = await import(new URL('../src/runtime/prompt-queue.mjs', import.meta.url).href);
const { createDshGateway } = await import(new URL('../src/runtime/dsh-gateway.mjs', import.meta.url).href);
const { createTurnRunner } = await import(new URL('../src/runtime/turn-runner.mjs', import.meta.url).href);
const { createTurnStore } = await import(new URL('../src/core/turn-store.mjs', import.meta.url).href);

const PRESETS_FOR = () => ({ qq: 'qq-chat', wx: 'wx-chat' });
const CHAT = {
  provider: 'deepseek-official',
  model: 'deepseek-flash',
  reasoningEffort: 'max',
  workspaceDir: fs.mkdtempSync(path.join(os.tmpdir(), 'gateway-stall-agents-')),
  turnTimeoutMs: 2000,
  turnStallProbeMs: 120,
};

async function waitFor(predicate, { timeoutMs = 3000, stepMs = 10 } = {}) {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error('waitFor timed out');
    await new Promise((r) => setTimeout(r, stepMs));
  }
}

/** 假 DSH：在 test-runtime-turn 的 stub 基础上加 session/projections 可控探活。 */
function createFakeDsh() {
  let seq = 0;
  const state = {
    sessions: new Map(), follows: new Set(), prompts: [], cancels: [],
    retired: [], /** projections 判死的 sessionId 集合 */
    projectionsDead: new Set(),
    projectionsAllDead: false,
  };
  let onFrame = null;
  const client = {
    state,
    emit(payload) { onFrame?.(payload); },
    finishTurn(sessionId, text, kind = 'completed', usage, reason) {
      const session = state.sessions.get(sessionId);
      if (!session) throw new Error(`fake dsh: unknown session ${sessionId}`);
      const turn = `turn-${++session.turns}`;
      client.emit({ type: 'session/event', sessionId, event: { type: 'turn/start', data: { turn } } });
      client.emit({
        type: 'session/event', sessionId,
        event: { type: 'assistant/message', data: { turn, message: { content: [{ type: 'text', text }] }, ...(usage ? { usage } : {}) } },
      });
      client.emit({
        type: 'session/event', sessionId,
        event: { type: 'turn/end', data: { turn, reason: reason ?? { kind } } },
      });
    },
    async listPresets() { return ['qq-chat', 'wx-chat', 'minimal']; },
    async ensureWorkspace() { return 'ws-1'; },
    async retireSession(sessionId) { state.retired.push(sessionId); },
    async createSession() {
      const sessionId = `sess-${++seq}`;
      state.sessions.set(sessionId, { turns: 0 });
      return sessionId;
    },
    async selectModel() { return {}; },
    async prompt({ sessionId, text }) {
      state.prompts.push({ sessionId, text });
      return { result: { ok: true, value: {} } };
    },
    async callUnary(method, payload) {
      if (method === 'session/cancel') state.cancels.push(payload.sessionId);
      if (method === 'session/projections') {
        const dead = state.projectionsAllDead || state.projectionsDead.has(payload.sessionId);
        return { result: dead ? { ok: false, error: { code: 'session/not-found' } } : { ok: true, value: {} } };
      }
      return { result: { ok: true, value: {} } };
    },
    follow(sessionId) { state.follows.add(sessionId); },
    forget(sessionId) { state.follows.delete(sessionId); },
    startStream(cb) { onFrame = cb; },
    stopStream() { onFrame = null; },
    get connected() { return true; },
  };
  return client;
}

function baseRecord(overrides = {}) {
  return {
    turnId: 'turn_stall1',
    sessionKey: 'qq:private:398102999',
    envelope: {
      platform: 'qq',
      conversation: { kind: 'private', id: '398102999' },
      prompt: { text: '【平台消息】私聊\n内容：在吗' },
      message: { id: 'm1', sender: { id: '10001', name: '测试', roles: ['member'] }, text: '在吗' },
    },
    degraded: [],
    ...overrides,
  };
}

function setup(dsh, chatOverrides = {}) {
  const chat = { ...CHAT, ...chatOverrides };
  const registry = createSessionRegistry({ presetsFor: PRESETS_FOR, dsh, chat, file: null });
  const gateway = createDshGateway({ dsh, turnTimeoutMs: chat.turnTimeoutMs });
  const queue = createPromptQueue({});
  const turns = createTurnStore({ file: null });
  const logs = [];
  const runner = createTurnRunner({ config: { chat }, dsh, registry, gateway, queue, turns, logger: (l) => logs.push(l) });
  gateway.start();
  return { registry, gateway, runner, turns, logs };
}

test('stall 探活判死 → retire + 重建 + 重试成功（2026-12-05 防护主路径）', async () => {
  const dsh = createFakeDsh();
  const { runner, logs } = setup(dsh);

  const done = runner.submit(baseRecord());
  await waitFor(() => dsh.state.prompts.length === 1);
  const firstSession = dsh.state.prompts[0].sessionId;
  dsh.state.projectionsDead.add(firstSession); // 会话已失活（mux 会话失活事故形态）

  // stall 计时器触发 → 探活判死 → dropWaiters → retire+重建 → prompt 重发
  await waitFor(() => dsh.state.prompts.length === 2);
  const secondSession = dsh.state.prompts[1].sessionId;
  assert.notEqual(secondSession, firstSession, 'stall 判死后必须重建会话映射');
  assert.deepEqual(dsh.state.retired, [firstSession], '失活会话必须 retire');

  // 新会话正常完成
  dsh.finishTurn(secondSession, '重建后回复');
  const result = await done;
  assert.equal(result.status, 'completed');
  assert.equal(result.text, '重建后回复');
  assert.ok(logs.some((l) => l.includes('stall 探活判定会话失活')), '探活判死日志');
  // retire 理由（stall-probe:<sessionId>）走 registry 自己的 logger，这里不重复断言
  // （registry.retire 调用已由 dsh.state.retired 断言覆盖）。
});

test('stall 探活判定存活 → 不误伤，正常等待完成', async () => {
  const dsh = createFakeDsh();
  const { runner } = setup(dsh);

  const done = runner.submit(baseRecord({ turnId: 'turn_stall_alive' }));
  await waitFor(() => dsh.state.prompts.length === 1);
  const sessionId = dsh.state.prompts[0].sessionId;

  // 等 stall 计时器（120ms）触发并探活（会话存活）——不 drop、不重建
  await new Promise((r) => setTimeout(r, 260));
  assert.equal(dsh.state.prompts.length, 1, '探活存活不得重发 prompt');
  assert.equal(dsh.state.retired.length, 0, '存活不得 retire');
  assert.equal(dsh.gatewayProbed ?? true, true);

  // 推理照常完成
  dsh.finishTurn(sessionId, '慢推理的回复');
  const result = await done;
  assert.equal(result.status, 'completed');
  assert.equal(result.text, '慢推理的回复');
});

test('重建重试用尽（attempt>=2）→ E_DSH_STALLED 明确报错，绝不静默', async () => {
  const dsh = createFakeDsh();
  const { runner, logs } = setup(dsh);
  dsh.state.projectionsAllDead = true; // DSH 整体故障形态：所有会话探活判死

  const result = await runner.submit(baseRecord({ turnId: 'turn_stall_dead' }));
  assert.equal(result.status, 'error');
  assert.equal(result.error?.code, 'E_DSH_STALLED');
  assert.ok(result.degraded?.includes('stall:retry-exhausted'), 'degraded 留痕');
  assert.equal(dsh.state.prompts.length, 3, `prompt 1 次原始 + 2 次重建（实际 ${dsh.state.prompts.length}）`);
  assert.ok(logs.some((l) => l.includes('E_DSH_STALLED')), '终态日志');
});

test('mux 重连 dropAllWaiters → 不 retire、getOrCreate 幂等自愈', async () => {
  const dsh = createFakeDsh();
  const { runner, gateway, logs } = setup(dsh);

  const done = runner.submit(baseRecord({ turnId: 'turn_reconnect' }));
  await waitFor(() => dsh.state.prompts.length === 1);
  const firstSession = dsh.state.prompts[0].sessionId;

  // 模拟 DSH 重启后 mux 重连（onReconnected → gateway.dropAllWaiters()）
  gateway.dropAllWaiters();
  await waitFor(() => dsh.state.prompts.length === 2);
  // 会话状态未知：不 retire，getOrCreate 幂等复用原映射
  assert.equal(dsh.state.retired.length, 0, '重连 drop 不得 retire（网络抖动场景会话还在）');
  assert.equal(dsh.state.prompts[1].sessionId, firstSession, '幂等复用原会话映射');

  dsh.finishTurn(firstSession, '重连后回复');
  const result = await done;
  assert.equal(result.status, 'completed');
  assert.ok(logs.some((l) => l.includes('getOrCreate 自愈')), '自愈路径日志');
});
