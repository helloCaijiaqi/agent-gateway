// voicePersonaProvider 专项单测（2026-11-27 解耦重构：直连改经服务登记唯一信封）：
// ① rolecard 未登记（registeredTools 无 chat_role_list）→ 短路 null，不打 callServiceTool
// ② 正常链路：chat_role_list 拿 current + chat_role_detail 拿 content → [卡名, ...aliases]
// ③ detail 失败退化只用卡名（现语义保留）
// ④ callServiceTool 抛 ContractError → 负缓存：TTL 内不重试（不重试风暴），周期后恢复
// ⑤ current 未设置（空）→ null
// ⑥ current 形状归一：{name} 对象与字符串等价
import { test } from 'node:test';
import assert from 'node:assert/strict';

const { createVoicePersonaProvider, parseRolecardAliases } = await import(new URL('../src/executors/rolecard-renderer.mjs', import.meta.url).href);

function makeRegistry({ tools = [{ serviceId: 'svc-rolecard', name: 'chat_role_list' }], onCall } = {}) {
  const calls = [];
  return {
    calls,
    registeredTools: () => tools,
    callServiceTool: async (serviceId, request) => {
      calls.push({ serviceId, ...request });
      if (onCall) return onCall(serviceId, request);
      return null;
    },
  };
}

const CARD = `---
name: 测试卡
aliases:
  - 小测
  - tester
---
正文内容`;

await test('① rolecard 未登记：短路 null 且零调用', async () => {
  const registry = makeRegistry({ tools: [{ serviceId: 'svc-memory', name: 'chat_memory_get' }] });
  const provider = createVoicePersonaProvider({ serviceRegistry: registry, ttlMs: 60_000 });
  assert.equal(await provider(), null);
  assert.equal(registry.calls.length, 0, '未登记时不得发起任何服务调用');
});

await test('② 正常链路：list 拿 current + detail 拿 aliases → [卡名, ...aliases]', async () => {
  const registry = makeRegistry({
    onCall: async (_id, req) => {
      if (req.tool === 'chat_role_list') return { ok: true, data: { roles: ['测试卡'], current: '测试卡' } };
      if (req.tool === 'chat_role_detail') return { ok: true, data: { name: req.args.name, content: CARD } };
      return { ok: false, error: { code: 'E_UNSUPPORTED' } };
    },
  });
  const provider = createVoicePersonaProvider({ serviceRegistry: registry });
  assert.deepEqual(await provider(), ['测试卡', '小测', 'tester']);
  assert.equal(registry.calls.length, 2);
  assert.equal(registry.calls[1].tool, 'chat_role_detail');
  assert.deepEqual(registry.calls[1].args, { name: '测试卡' }, 'detail 必须带 current 卡名');
  // TTL 内命中正缓存：不再发起调用
  assert.deepEqual(await provider(), ['测试卡', '小测', 'tester']);
  assert.equal(registry.calls.length, 2, 'TTL 内不得重复调用');
});

await test('③ detail 失败退化只用卡名', async () => {
  const registry = makeRegistry({
    onCall: async (_id, req) => {
      if (req.tool === 'chat_role_list') return { ok: true, data: { current: { name: '测试卡' } } };
      throw Object.assign(new Error('detail boom'), { code: 'E_NETWORK' });
    },
  });
  const provider = createVoicePersonaProvider({ serviceRegistry: registry });
  assert.deepEqual(await provider(), ['测试卡']);
});

await test('④ callServiceTool 抛错：负缓存 TTL 内不重试，周期后恢复', async () => {
  let failing = true;
  let calls = 0;
  const registry = makeRegistry({
    onCall: async () => {
      calls += 1;
      if (failing) throw Object.assign(new Error('net down'), { code: 'E_NETWORK' });
      return { ok: true, data: { current: '测试卡' } };
    },
  });
  const provider = createVoicePersonaProvider({ serviceRegistry: registry, ttlMs: 30 });
  assert.equal(await provider(), null, '失败期返回 null');
  assert.equal(await provider(), null, 'TTL 内不得重试');
  assert.equal(calls, 1, `负缓存期内只应发起 1 次调用（实得 ${calls}）`);
  await new Promise((resolve) => setTimeout(resolve, 40));
  failing = false;
  assert.deepEqual(await provider(), ['测试卡'], '周期后恢复并返回 keywords');
});

await test('⑤ current 未设置：null', async () => {
  const registry = makeRegistry({ onCall: async () => ({ ok: true, data: { roles: [], current: '' } }) });
  const provider = createVoicePersonaProvider({ serviceRegistry: registry });
  assert.equal(await provider(), null);
});

await test('⑥ parseRolecardAliases 形状宽容：流式写法/无 frontmatter/缺 aliases', () => {
  assert.deepEqual(parseRolecardAliases('---\naliases: [甲, 乙]\n---\n正文'), ['甲', '乙']);
  assert.deepEqual(parseRolecardAliases('无 frontmatter 正文'), []);
  assert.deepEqual(parseRolecardAliases('---\nname: 卡\n---\n正文'), []);
});
