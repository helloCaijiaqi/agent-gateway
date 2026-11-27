#!/usr/bin/env node
// probe-wx-action —— 以 gateway 身份（反向 HMAC x-gateway-secret）POST bridge /v1/actions，
// 直接验证「gateway→bridge 动作下行」链路与回执契约（排障专用）。
import { createHmac, createHash, randomUUID, randomBytes } from 'node:crypto';
import fs from 'node:fs';

// adapter secret = 登记目录里 wx consumer 的 secret（与 bridge gateway.json 的 secretFile 同源）
const ADAPTER_ID = 'svc-3f8d2c35305d67e4e1f494c2001a6877';
const secret = fs.readFileSync(`C:/agent-gateway/state/gateway/secrets/${ADAPTER_ID}.secret`, 'utf8').trim();

const actionId = randomUUID();
const envelope = {
  v: 1,
  actionId,
  turnId: 'probe-turn',
  type: 'send_message',
  target: { platform: 'wx', conversationId: 'wxid_q2r28tywkc0k22', kind: 'private' },
  payload: { text: '【链路探测】gateway→bridge 动作下行验证。' },
  idempotencyKey: `probe-${Date.now().toString(36)}`,
};
const body = JSON.stringify(envelope);
const ts = String(Date.now());
const nonce = randomBytes(8).toString('hex');
const signature = `v1=${createHmac('sha256', secret).update(`${ts}\n${nonce}\n${createHash('sha256').update(body, 'utf8').digest('hex')}`, 'utf8').digest('hex')}`;

const res = await fetch('http://127.0.0.1:7193/v1/actions', {
  method: 'POST',
  headers: {
    'content-type': 'application/json',
    'x-timestamp': ts,
    'x-nonce': nonce,
    'x-gateway-secret': signature,
  },
  body,
});
console.log('HTTP', res.status, (await res.text()).slice(0, 500));
