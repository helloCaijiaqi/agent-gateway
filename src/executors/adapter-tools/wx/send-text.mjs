// wx 能力宿主：send_text（write）——声明式桩，schema/描述来自清单，调用走 common 默认透传。
// 决策 12：清单每个条目对应本目录一个宿主模块（1:1，无孤儿无例外）。
// 微信侧 send_text/reply/send_message 三动作在驱动层同管道（driver POST /send），
// 纯声明桩即可——无需 handle 覆写（计划书 wechat-dsh-bridge-plan.md §5 P4）。
import { passthrough } from '../common/capability.mjs';

export default passthrough('send_text');
