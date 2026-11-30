// wx 能力宿主：set_wake（sensitive）——声明式桩，schema/描述来自清单，调用走 common 默认透传。
// 决策 12：清单每个条目对应本目录一个宿主模块（1:1，无孤儿无例外）。
// 动作本体在 wechat-bridge（chat/wake.js 唤醒引擎），gateway 只透传。
import { passthrough } from '../common/capability.mjs';

export default passthrough('set_wake');
