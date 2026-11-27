#!/usr/bin/env node
// probe-wx-toolcall —— 以 mcp-bus 身份（HMAC）POST /v1/tools/call，
// 直接验证 gateway→bridge 的 chat_wx_send_message 分发链（排障专用）。
import { createHmac, createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs';

const secretFile = 'C:/agent-gateway/state/gateway/mcp-bus.secret';
const secret = fs.readFileSync(secretFile, 'utf8').trim();

const bodyObj = {
  v: 1,
  callId: `probe-${Date.now().toString(36)}`,
  tool: 'chat_wx_send_message',
  args: {
    target: { platform: 'wx', conversationId: 'wxid_q2r28tywkc0k22', kind: 'private' },
    payload: { text: '【链路探测】gateway→bridge 发送链验证，请忽略。' },
  },
};
const body = JSON.stringify(bodyObj);
const ts = String(Date.now());
const nonce = randomBytes(8).toString('hex');
const bodyHash = createHash('sha256').update(body, 'utf8').digest('hex');
const signature = `v1=${createHmac('sha256', secret).update(`${ts}\n${nonce}\n${bodyHash}`, 'utf8').digest('hex')}`;

const res = await fetch('http://127.0.0.1:7190/v1/tools/call', {
  method: 'POST',
  headers: {
    'content-type': 'application/json',
    'x-adapter-id': 'mcp-bus',
    'x-timestamp': ts,
    'x-nonce': nonce,
    'x-signature': signature,
  },
  body,
});
console.log('HTTP', res.status, (await res.text()).slice(0, 600));
