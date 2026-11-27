// 服务卸载/重注册演练的探测脚本（只读探测，不改状态）：
// 用法：node scripts/probe-registry.mjs
// 输出：登记装载状态 / 工具面清单 / voicePersona 链路真实调用结果
import fs from 'node:fs';

const env = {};
for (const line of fs.readFileSync('.env', 'utf8').split(/\r?\n/)) {
  const m = /^([A-Z0-9_]+)=(.*)$/.exec(line.trim());
  if (m) env[m[1]] = m[2];
}
const { loadConfig } = await import('../src/core/config.mjs');
const { createServiceRegistry } = await import('../src/core/service-registry.mjs');
const { createVoicePersonaProvider } = await import('../src/executors/rolecard-renderer.mjs');

const cfg = loadConfig({ env: { ...process.env, ...env } });
const registry = createServiceRegistry({
  pipelinesFile: cfg.pipeline.file,
  stateDir: cfg.stateDir,
  defaultTimeoutMs: cfg.pipeline.stepTimeoutMs,
  registrations: cfg.registrations,
  logger: () => {},
});

const tools = registry.registeredTools();
const byName = (n) => tools.find((t) => t.name === n);
console.log('== 登记状态 ==');
for (const s of registry.services()) {
  console.log(`${s.name} (${s.id}) kind=${s.kind} enabled=${s.enabled !== false}`);
}
console.log(`registeredTools 总数: ${tools.length}`);

console.log('== 关键工具面 ==');
for (const n of ['chat_role_list', 'chat_role_detail', 'chat_memory_get', 'chat_media_get', 'chat_voice_synthesize']) {
  console.log(`${n}: ${byName(n) ? 'OK serviceId=' + byName(n).serviceId : 'MISSING'}`);
}

console.log('== voicePersona 端到端 ==');
// ttlMs:0 绕过缓存，确保每次探测都是现查现调
const provider = createVoicePersonaProvider({ serviceRegistry: registry, ttlMs: 0 });
const keywords = await provider();
console.log('personaKeywords:', keywords ? JSON.stringify(keywords) : 'null（未登记/失败/未设卡）');

console.log('== memory saveTool 路由 ==');
const saveTool = byName('chat_memory_save');
console.log('chat_memory_save:', saveTool ? 'OK serviceId=' + saveTool.serviceId : 'MISSING');
