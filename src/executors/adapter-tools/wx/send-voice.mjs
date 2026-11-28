// wx 能力宿主：send_voice（write）——声明式桩，schema/描述来自清单，调用走 common 默认透传。
// 语音气泡经驱动「长按发语音按钮 + VB-Cable 注入」合成 wav（2026-11-28 spike 定案）。
import { passthrough } from '../common/capability.mjs';

export default passthrough('send_voice');
