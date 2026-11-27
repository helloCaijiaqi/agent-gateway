// wx 能力宿主：reply（write）——声明式桩。引用语义由模型文本组织（微信 UIA
// 通道不支持真引用），schema 走清单 payloadSchema（messageId 仅语义标注）。
import { passthrough } from '../common/capability.mjs';

export default passthrough('reply');
