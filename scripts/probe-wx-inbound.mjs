#!/usr/bin/env node
// probe-wx-inbound —— 模拟一条 wx 私聊入站（HTTP /v1/inbound + HMAC 头），
// 用于排障「wx turn 无声消失」。只读排障工具：消息内容固定为探测语。
import { createHmac, createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs';

const ADAPTER_ID = 'svc-3f8d2c35305d67e4e1f494c2001a6877';
const SECRET_FILE = `C:/agent-gateway/state/gateway/secrets/${ADAPTER_ID}.secret`;
const secret = fs.readFileSync(SECRET_FILE, 'utf8').trim();

const envelope = {
  v: 1,
  platform: 'wx',
  adapterId: ADAPTER_ID,
  traceId: `probe-${Date.now().toString(36)}`,
  receivedAt: Date.now(),
  conversation: { kind: 'private', id: 'wxid_q2r28tywkc0k22' },
  message: {
    id: `probe-${Date.now().toString(36)}-${randomBytes(3).toString('hex')}`,
    sender: { id: 'wxid_q2r28tywkc0k22', name: 'probe', roles: ['member'] },
    text: '【链路探测】请回复「链路通」三个字。',
  },
  // 统一窗口模式：模拟驱动采集的同会话最近上下文（验证 prompt 注入）
  window: [
    { senderName: 'probe', text: '窗口验证消息一：你好呀', ts: Math.floor(Date.now() / 1000) - 120 },
    { senderName: 'probe', text: '窗口验证消息二：在忙吗', ts: Math.floor(Date.now() / 1000) - 60 },
  ],
};

const body = JSON.stringify(envelope);
const ts = String(Date.now());
const nonce = randomBytes(8).toString('hex');
const signature = `v1=${createHmac('sha256', secret).update(`${ts}\n${nonce}\n${createHash('sha256').update(body, 'utf8').digest('hex')}`, 'utf8').digest('hex')}`;

const res = await fetch('http://127.0.0.1:7190/v1/inbound', {
  method: 'POST',
  headers: {
    'content-type': 'application/json',
    'x-adapter-id': ADAPTER_ID,
    'x-timestamp': ts,
    'x-nonce': nonce,
    'x-signature': signature,
  },
  body,
});
console.log('HTTP', res.status, JSON.stringify(await res.json().catch(() => null)));
