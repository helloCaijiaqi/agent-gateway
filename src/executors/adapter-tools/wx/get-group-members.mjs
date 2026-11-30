// wx 能力宿主：get_group_members（read）——声明式桩，schema/描述来自清单，调用走 common 默认透传。
// 决策 12：清单每个条目对应本目录一个宿主模块（1:1，无孤儿无例外）。
// 动作本体在 wechat-bridge（driver /members 只读，wxid 在 driver 侧裁剪）。
import { passthrough } from '../common/capability.mjs';

export default passthrough('get_group_members');
