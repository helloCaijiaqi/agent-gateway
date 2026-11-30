// qq 能力宿主：list_friends（read）——声明式桩，schema/描述来自清单，调用走 common 默认透传。
// 决策 12：清单每个条目对应本目录一个宿主模块（1:1，无孤儿无例外）。
// 跨会话目标解析（2026-11-29）：昵称/备注 → private:QQ号 key，供 send_message 跨会话投递。
import { passthrough } from '../common/capability.mjs';
export default passthrough('list_friends');
