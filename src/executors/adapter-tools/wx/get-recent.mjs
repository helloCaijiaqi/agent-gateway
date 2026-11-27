/**
 * get_recent：读取当前会话最近消息（时间正序）。声明式桩——payload 校验在
 * 桥侧清单 payloadSchema（contracts ACTION_TYPES 已含 get_recent），执行透传到
 * wechat-bridge /v1/actions。对应工具名 chat_wx_get_recent。
 */
import { passthrough } from '../common/capability.mjs';

export default passthrough('get_recent');
