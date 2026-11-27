/**
 * send_image：发送图片（fileRef 限白名单媒体目录 / url / base64 三源 + caption）。
 * 声明式桩——payload 校验在桥侧清单 payloadSchema（contracts ACTION_TYPES 已含
 * send_image），执行透传到 wechat-bridge /v1/actions；chat_image_send 经
 * media-send convertSend（wx 分支）路由到这里。
 */
import { passthrough } from '../common/capability.mjs';

export default passthrough('send_image');
