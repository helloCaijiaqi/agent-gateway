/**
 * TTS 角色身份链路（2026-11-27 解耦重构：经服务登记唯一信封）。
 *
 * voicePersonaProvider 由 tool-host 代理 chat_voice_synthesize 时调用，拉当前
 * 角色卡名 + frontmatter aliases 作为 personaKeywords 注入调用链
 * （DSH→gateway→memory），角色身份随当前卡切换自动跟随，不写死配置。
 *
 * 服务访问纪律（与 media-send / console rolecardAdmin 对齐）：一律经
 * serviceRegistry.callServiceTool（POST /v1/tools/call + HMAC 验签的
 * 服务间唯一信封），服务按工具路由发现（registeredTools 找 chat_role_list
 * 的 serviceId，不写死 id）——登记热加载/卸载即刻生效。历史上本文件曾直连
 * rolecard-mcp（写死 127.0.0.1:7182 + 跨仓读 ../rolecard-mcp/state/http-token），
 * 已随 P3 服务登记架构统一删除。
 *
 * 失败纪律：未登记/调用失败 → 60s 负缓存 + null（TTS 链路退化为不注入
 * personaKeywords，memory 侧按当前人设自动匹配音色兜底），绝不硬失败。
 *
 * 分层：只依赖 node: 内置，无 http-client（信封由 serviceRegistry 承担）。
 */

/**
 * 从角色卡 frontmatter 解析 aliases 列表（可选数据约定，2026-11-26 TTS 角色链路）：
 *   ---
 *   aliases:
 *     - 别名一
 *     - 别名二
 *   ---
 * 无 frontmatter / 无 aliases 键 / 解析失败都返回 []（只用卡名匹配）。
 */
export function parseRolecardAliases(content) {
  const text = String(content ?? '');
  const match = /^---\r?\n([\s\S]*?)\r?\n---/.exec(text);
  if (!match) return [];
  const block = match[1];
  // 行表式（- 每行一项）
  const lines = [];
  let inList = false;
  for (const line of block.split(/\r?\n/)) {
    if (/^aliases\s*:/.test(line)) { inList = true; continue; }
    if (inList) {
      const item = /^\s+-\s*(.+?)\s*$/.exec(line);
      if (item) { lines.push(item[1].replace(/^['"]|['"]$/g, '')); continue; }
      if (/\S/.test(line)) break;
    }
  }
  // 流式 [a, b] 写法
  const inline = /^aliases\s*:\s*\[([^\]]*)\]/m.exec(block);
  const source = inline
    ? inline[1].split(',').map((s) => s.trim().replace(/^['"]|['"]$/g, ''))
    : lines;
  return source.map((s) => String(s ?? '').trim()).filter(Boolean);
}

const DEFAULT_TTL_MS = 60_000;

/**
 * 当前卡名 current 形状归一（store.current() 可能是字符串或 {name} 对象）。
 */
function normalizeCurrent(current) {
  return String(current?.name ?? current ?? '').trim();
}

/**
 * TTS 角色身份提供者：每次调用现查登记表解析 rolecard 服务 id（不缓存服务
 * 路由——登记热切换即刻生效），数据流 chat_role_list（current）→
 * chat_role_detail（content→frontmatter aliases）→ keywords=[卡名, ...aliases]。
 * 60s TTL 正缓存 + 同周期负缓存（失败不重试风暴）；rolecard 未登记/不可用时
 * 返回 null（静默跳过注入），sessionKey 用固定内部键（与 console:rolecard-admin
 * 同风格，与消息会话无关）。
 *
 * @param {object} options.serviceRegistry service-registry 实例（main.mjs 注入）
 * @param {object} [options.logger]
 * @param {number} [options.ttlMs=60000]
 */
export function createVoicePersonaProvider({
  serviceRegistry = null,
  logger = () => {},
  ttlMs = DEFAULT_TTL_MS,
} = {}) {
  let cache = null; // { keywords: string[]|null, fetchedAt }——keywords:null 表示负缓存
  return async function fetchVoicePersona() {
    if (cache && Date.now() - cache.fetchedAt < ttlMs) return cache.keywords;

    // 按工具路由发现 rolecard 服务：未登记即短路（宁缺毋假）
    const serviceId = serviceRegistry?.registeredTools?.()
      ?.find((tool) => tool.name === 'chat_role_list')?.serviceId ?? null;
    if (!serviceId) {
      cache = { keywords: null, fetchedAt: Date.now() };
      return null;
    }

    const sessionKey = 'gateway:voice-persona';
    try {
      const listed = await serviceRegistry.callServiceTool(serviceId, { tool: 'chat_role_list', sessionKey });
      const current = normalizeCurrent(listed?.data?.current);
      if (!current) { cache = { keywords: null, fetchedAt: Date.now() }; return null; }
      let aliases = [];
      try {
        const detail = await serviceRegistry.callServiceTool(serviceId, {
          tool: 'chat_role_detail', args: { name: current }, sessionKey,
        });
        aliases = parseRolecardAliases(detail?.data?.content);
      } catch { /* 卡详情拉不到只退化用卡名，不影响注入 */ }
      const keywords = [current, ...aliases].filter(Boolean);
      cache = { keywords: keywords.length ? keywords : null, fetchedAt: Date.now() };
      if (keywords.length) logger(`voice persona resolved: ${JSON.stringify(keywords)}`);
      return keywords.length ? keywords : null;
    } catch (error) {
      // 传输/契约失败（E_NETWORK/E_DISABLED/E_SCHEMA）：负缓存一个 TTL 周期，
      // 节流日志每周期一条，不刷屏。
      cache = { keywords: null, fetchedAt: Date.now() };
      logger(`voice persona 拉取失败（${ttlMs / 1000}s 后重试）：${error?.message ?? error}`);
      return null;
    }
  };
}
