// wx 能力宿主：send_message（write）——声明式桩。网关 turn 文本缺省路由，
// 驱动层同一发送管道（>=10s/条 错峰节流在驱动 wxsend.SendThrottler）。
import { passthrough } from '../common/capability.mjs';

export default passthrough('send_message');
