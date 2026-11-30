// wx 能力宿主：list_contacts（read）——声明式桩，schema/描述来自清单，调用走 common 默认透传。
// 决策 12：清单每个条目对应本目录一个宿主模块（1:1，无孤儿无例外）。
// 跨会话目标解析（2026-11-29）：昵称/群名 → convId（含 key 拼装与白名单标记），
// 供 send_message/send_text 的 key 跨会话投递。
import { passthrough } from '../common/capability.mjs';
export default passthrough('list_contacts');
