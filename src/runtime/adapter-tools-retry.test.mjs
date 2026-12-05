import { test } from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as sleep } from 'node:timers/promises';

const { createAdapterManifestRetry } = await import('./adapter-tools-retry.mjs');

/** 快间隔（测试用 10ms）+ 轮数推进辅助：等 n 轮扫描完成 */
async function waitRounds(n, intervalMs = 10) {
  await sleep(intervalMs * n + intervalMs * 0.5);
}

await test('首失败后成功：失败保留 pending，重扫成功即装配并停止', async () => {
  const consumers = [{ id: 'wx', callbackBase: 'http://127.0.0.1:7193' }];
  let attempts = 0;
  const assembled = [];
  const logs = [];
  const retry = createAdapterManifestRetry({
    consumers: () => consumers,
    fetchManifest: async () => {
      attempts += 1;
      if (attempts < 2) throw new Error('ECONNREFUSED');
      return { actions: [{ name: 'chat_wx_send_message' }] };
    },
    assemble: (adapter, manifest) => { assembled.push({ id: adapter.id, n: manifest.actions.length }); },
    initialPending: ['wx'],
    timeoutMs: 100,
    intervalMs: 10,
    throttleEvery: 5,
    logger: (l) => logs.push(l),
  });
  retry.start();
  await waitRounds(3);
  assert.deepEqual(assembled, [{ id: 'wx', n: 1 }], '第二次拉取成功后装配');
  assert.equal(retry.pendingCount(), 0, '成功后 pending 清空');
  assert.ok(logs.some((l) => l.includes('停止扫描')), '全部就绪日志');
  assert.ok(logs.some((l) => l.includes('ECONNREFUSED')), '首轮失败日志必出');
  const roundsBefore = attempts;
  await waitRounds(3);
  assert.equal(attempts, roundsBefore, '停止后不再扫描');
});

await test('部分成功只补缺失：成功的适配器不再重拉', async () => {
  const consumers = [
    { id: 'qq', callbackBase: 'http://127.0.0.1:3100' },
    { id: 'wx', callbackBase: 'http://127.0.0.1:7193' },
  ];
  const pulled = [];
  const retry = createAdapterManifestRetry({
    consumers: () => consumers,
    fetchManifest: async ({ adapter }) => {
      pulled.push(adapter.id);
      if (adapter.id === 'wx') throw new Error('not yet');
      return { actions: [{ name: `chat_${adapter.id}_send` }] };
    },
    assemble: () => {},
    initialPending: ['qq', 'wx'],
    timeoutMs: 100,
    intervalMs: 10,
    throttleEvery: 5,
    logger: () => {},
  });
  retry.start();
  await waitRounds(2);
  assert.equal(retry.pendingCount(), 1, '仅 wx 仍 pending');
  const qqCount = pulled.filter((id) => id === 'qq').length;
  assert.equal(qqCount, 1, 'qq 首轮成功后不再重拉');
});

await test('全成功不启动：initialPending 为空时零扫描', async () => {
  let scans = 0;
  const retry = createAdapterManifestRetry({
    consumers: () => [{ id: 'wx', callbackBase: 'x' }],
    fetchManifest: async () => { scans += 1; return { actions: [] }; },
    assemble: () => {},
    initialPending: [],
    intervalMs: 10,
    logger: () => {},
  });
  retry.start();
  await waitRounds(3);
  assert.equal(scans, 0, '无待补扫则零拉取');
  assert.equal(retry.pendingCount(), 0);
});

await test('日志节流：连续 7 轮失败只输出 2 条失败日志（第 1、6 轮）', async () => {
  const retry = createAdapterManifestRetry({
    consumers: () => [{ id: 'wx', callbackBase: 'x' }],
    fetchManifest: async () => { throw new Error('down'); },
    assemble: () => {},
    initialPending: ['wx'],
    timeoutMs: 100,
    intervalMs: 10,
    throttleEvery: 5,
    logger: () => {},
  });
  let failures = 0;
  const orig = retry;
  // 用 logger 计数失败日志（成功日志不存在——始终失败）
  const retry2 = createAdapterManifestRetry({
    consumers: () => [{ id: 'wx', callbackBase: 'x' }],
    fetchManifest: async () => { throw new Error('down'); },
    assemble: () => {},
    initialPending: ['wx'],
    timeoutMs: 100,
    intervalMs: 10,
    throttleEvery: 5,
    logger: (l) => { if (l.includes('仍未就绪')) failures += 1; },
  });
  void orig;
  retry2.start();
  await waitRounds(8);
  assert.equal(failures, 2, `第 1、6 轮各一条（实际 ${failures} 条）`);
  assert.equal(retry2.pendingCount(), 1, '持续失败保持 pending');
  retry2.stop();
});

await test('stop() 后不再扫描', async () => {
  let attempts = 0;
  const retry = createAdapterManifestRetry({
    consumers: () => [{ id: 'wx', callbackBase: 'x' }],
    fetchManifest: async () => { attempts += 1; throw new Error('down'); },
    assemble: () => {},
    initialPending: ['wx'],
    timeoutMs: 100,
    intervalMs: 10,
    logger: () => {},
  });
  retry.start();
  await waitRounds(1);
  retry.stop();
  const n = attempts;
  await waitRounds(4);
  assert.equal(attempts, n, 'stop 后零新拉取');
});

await test('消费端动态出现：稍后注册的消费端在后续轮被补拉', async () => {
  let registered = [];
  const assembled = [];
  const retry = createAdapterManifestRetry({
    consumers: () => registered,
    fetchManifest: async ({ adapter }) => ({ actions: [{ name: `chat_${adapter.id}_send` }] }),
    assemble: (adapter) => { assembled.push(adapter.id); },
    initialPending: ['wx'],
    timeoutMs: 100,
    intervalMs: 10,
    logger: () => {},
  });
  // 第 2 轮前消费端才连上
  setTimeout(() => { registered = [{ id: 'wx', callbackBase: 'http://127.0.0.1:7193' }]; }, 15);
  retry.start();
  await waitRounds(4);
  assert.deepEqual(assembled, ['wx'], '消费端出现后被补拉装配');
  assert.equal(retry.pendingCount(), 0);
});

await test('「executor already registered」视为装配成功并退出（2026-12-05 死锁修复）', async () => {
  const consumers = [{ id: 'qq', callbackBase: 'http://127.0.0.1:3100' }];
  let attempts = 0;
  const logs = [];
  const retry = createAdapterManifestRetry({
    consumers: () => consumers,
    fetchManifest: async () => {
      attempts += 1;
      return { actions: [{ name: 'chat_qq_send_text' }] };
    },
    // 主装配已就绪，补扫 assemble 撞同名注册（旧代码路径的死锁场景）
    assemble: () => { throw new Error('executor already registered: adapter-tools'); },
    initialPending: ['qq'],
    timeoutMs: 100,
    intervalMs: 10,
    throttleEvery: 5,
    logger: (l) => logs.push(l),
  });
  retry.start();
  await waitRounds(3);
  assert.equal(retry.pendingCount(), 0, '已注册错误不留在 pending');
  assert.ok(logs.some((l) => l.includes('已就绪')), '视为装配成功的日志');
  const roundsBefore = attempts;
  await waitRounds(3);
  assert.equal(attempts, roundsBefore, '退出后不再扫描');
});

await test('达到 maxRounds 强制停止（适配器长期不可达不无限扫）', async () => {
  const consumers = [{ id: 'qq', callbackBase: 'http://127.0.0.1:3100' }];
  let attempts = 0;
  const logs = [];
  const retry = createAdapterManifestRetry({
    consumers: () => consumers,
    fetchManifest: async () => { attempts += 1; throw new Error('ECONNREFUSED'); },
    assemble: () => {},
    initialPending: ['qq'],
    timeoutMs: 100,
    intervalMs: 10,
    throttleEvery: 5,
    maxRounds: 4,
    logger: (l) => logs.push(l),
  });
  retry.start();
  await waitRounds(8);
  assert.equal(attempts, 4, `扫满 maxRounds 轮即停（实际 ${attempts}）`);
  assert.equal(retry.pendingCount(), 1, '未就绪的留在 pending');
  assert.ok(logs.some((l) => l.includes('最大轮数')), '超限日志');
});

await test('in-flight 防并发：单轮耗时超过 interval 不重入', async () => {
  const consumers = [{ id: 'qq', callbackBase: 'http://127.0.0.1:3100' }];
  let concurrent = 0;
  let maxConcurrent = 0;
  let attempts = 0;
  const retry = createAdapterManifestRetry({
    consumers: () => consumers,
    fetchManifest: async () => {
      attempts += 1;
      concurrent += 1;
      maxConcurrent = Math.max(maxConcurrent, concurrent);
      await sleep(30); // 单轮 30ms > interval 10ms
      concurrent -= 1;
      throw new Error('slow');
    },
    assemble: () => {},
    initialPending: ['qq'],
    timeoutMs: 100,
    intervalMs: 10,
    throttleEvery: 5,
    maxRounds: 20,
    logger: () => {},
  });
  retry.start();
  await sleep(120);
  assert.equal(maxConcurrent, 1, '任意时刻至多一轮在跑');
});
