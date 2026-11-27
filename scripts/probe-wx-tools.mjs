#!/usr/bin/env node
// probe-wx-tools —— 以 wx consumer 身份（HMAC）GET /v1/tools，核验 chat_wx_* 工具面。
import { createHmac, createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs';

const secret = fs.readFileSync('C:/agent-gateway/state/gateway/mcp-bus.secret', 'utf8').trim();

const ts = String(Date.now());
const nonce = randomBytes(8).toString('hex');
const bodyHash = createHash('sha256').update('', 'utf8').digest('hex');
const signature = `v1=${createHmac('sha256', secret).update(`${ts}\n${nonce}\n${bodyHash}`, 'utf8').digest('hex')}`;

const res = await fetch('http://127.0.0.1:7190/v1/tools', {
  headers: { 'x-adapter-id': 'mcp-bus', 'x-timestamp': ts, 'x-nonce': nonce, 'x-signature': signature },
});
const text = await res.text();
console.log('HTTP', res.status);
for (const t of ['chat_wx_send_message', 'chat_wx_send_text', 'chat_wx_reply', 'chat_qq_send_message']) {
  console.log(`${t}: ${text.includes(t) ? '在工具面' : '不在'}`);
}
