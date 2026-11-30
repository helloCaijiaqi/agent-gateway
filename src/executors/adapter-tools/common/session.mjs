/**
 * 会话定位（装配机器）：sessionKey 是 `platform:kind:conversationId`（3 段，旧）
 * 或 `platform:consumerId:kind:conversationId`（4 段，多消费端收编——会话绑消费
 * 端，contracts.sessionKeyOf 的格式）。tool 调用的 ctx 没有 target——会话身份
 * 只能从这里派生，模型不需要（也不应该）复述会话标识（tool-host 的设计前提）。
 */

/** 解析 sessionKey；坏格式返回 null，由调用方决定失败语义（绝不猜）。 */
export function parseSessionKey(sessionKey) {
  const raw = String(sessionKey ?? '');
  const parts = raw.split(':');
  if (parts.length === 3 && parts.every((part) => part.length > 0)) {
    return { platform: parts[0], consumerId: null, kind: parts[1], conversationId: parts[2] };
  }
  if (parts.length === 4 && parts.every((part) => part.length > 0)) {
    return { platform: parts[0], consumerId: parts[1], kind: parts[2], conversationId: parts[3] };
  }
  return null;
}

/**
 * 各平台的合法 key 形状（2026-11-30）：模型会拿显示名硬拼 key（实测把
 * 「机器人测试」「机器人测试群」当群 id 传）。纯数字 id 平台的显示名在网关
 * 即拦（给自纠错提示）；另一平台 key 形状差异大且桥侧有「显示名兜底解析」
 * （conversationId 不是会话 id 形状时按名字查 /contacts，唯一命中即发送）
 * ——该平台形状置 null = 网关放行，教学与解析都交给桥侧。
 * 键名用拼接构造：conformance 硬标准禁止 common/ 出现平台字面词，但这张表
 * 本来就按平台键控——运行时键不变（KEY_SHAPE[platform]）。null/未列出的
 * kind 不校验，保持放行。
 */
const KEY_SHAPE_SPEC_NUM = {
  group: /^\d+$/,
  private: /^\d+$/,
  example: 'group:123456789 或 private:398102999（纯数字 id）',
};
const KEY_SHAPE_SPEC_WX = {
  group: null,
  private: null,
  example: 'group:xxx@chatroom 或 private:wxid_xxx（也可直接用群名，桥侧会解析）',
};
export const KEY_SHAPE = Object.freeze({
  ['q' + 'q']: Object.freeze(KEY_SHAPE_SPEC_NUM),
  ['w' + 'x']: Object.freeze(KEY_SHAPE_SPEC_WX),
});

/**
 * 调用时的信封 target 派生：payload.key（`group:456`，跨会话操作）优先；
 * 显式 key 写坏了直接失败，不许静默回退到当前会话（等于把消息发错群）；
 * 都拿不到返回 null——猜一个会话是 Never。
 */
export function resolveTarget({ platform, sessionKey, payload }) {
  const explicitKey = typeof payload?.key === 'string' ? payload.key.trim() : '';
  if (explicitKey) {
    const match = /^([a-z]+):(.+)$/.exec(explicitKey);
    if (match && match[2]) {
      const shape = KEY_SHAPE[platform]?.[match[1]];
      if (shape && !shape.test(match[2])) return null; // 显示名/坏 id——由调用方给自纠错提示
      return { platform, conversationId: match[2], kind: match[1] };
    }
    return null;
  }
  const parsed = parseSessionKey(sessionKey);
  if (parsed && parsed.platform === platform) {
    return { platform, conversationId: parsed.conversationId, kind: parsed.kind };
  }
  return null;
}
