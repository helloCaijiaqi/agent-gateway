/**
 * WX 平台能力注册表：汇聚本平台全部能力宿主模块（与 wechat-bridge
 * actions-manifest.json 1:1——P4 落地，空占位退役）。
 *
 * 新增能力 = 桥接清单加条目 + 本目录加宿主模块（1:1）+ 这里 import 一行。
 * 覆盖完整性由 common/executor 装配时双向孤儿检测强制：清单有条目没模块、
 * 有模块没条目都直接拒绝装配。
 *
 * 当前全部能力都是声明式桩（默认透传）；桥接清单来自 wechat-bridge
 * GET /v1/actions/manifest 现算 enabled——桥接未起时清单为空，属预期
 * （「宁可缺工具，不暴露半套目录」口径不变）。
 */
import { createAdapterToolsExecutor } from '../common/executor.mjs';

import sendText from './send-text.mjs';
import reply from './reply.mjs';
import sendMessage from './send-message.mjs';
import getRecent from './get-recent.mjs';
import getUnread from './get-unread.mjs';
import sendImage from './send-image.mjs';
import sendVoice from './send-voice.mjs';

export const CAPABILITIES = Object.freeze([
  sendText, reply, sendMessage, getRecent, getUnread, sendImage, sendVoice,
]);

/** 便捷工厂：wx 能力注册表绑定到通用装配机器（测试与直调用）。 */
export function createWxToolsExecutor(options) {
  return createAdapterToolsExecutor({ ...options, capabilities: CAPABILITIES });
}
