/**
 * get_unread：读取当前会话未读消息（消费水位之后的增量）。声明式桩，透传到
 * wechat-bridge /v1/actions。对应工具名 chat_wx_get_unread。
 */
import { passthrough } from '../common/capability.mjs';

export default passthrough('get_unread');
