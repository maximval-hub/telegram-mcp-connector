import test from "node:test";
import assert from "node:assert/strict";
import express from "express";
import request from "supertest";
import { setupBitrix, classifyMethod, bitrixConfig } from "../server/bitrix";

const TOKEN = "assistant-token-assistant-token-xx";
const HOOK = "https://portal.example/rest/577/secretcode123/";
const auth = (req: any, res: any, next: any) =>
  req.headers.authorization === `Bearer ${TOKEN}` ? next() : res.status(401).json({ error: "UNAUTHORIZED" });

function app(env: Record<string, string>, reply: any = { result: { ok: true } }, fail = false) {
  const calls: { url: string; body: any }[] = [];
  const fake = (async (url: string, init: any) => {
    calls.push({ url, body: JSON.parse(init.body) });
    if (fail) throw new Error(`connect failed ${url}`);
    return new Response(JSON.stringify(reply), { status: 200 });
  }) as any;
  const a = express(); a.use(express.json());
  setupBitrix(a, env as any, auth, fake);
  return { a, calls };
}

test("method classification", () => {
  assert.equal(classifyMethod("im.recent.list"), "read");
  assert.equal(classifyMethod("im.dialog.messages.get"), "read");
  assert.equal(classifyMethod("crm.deal.list"), "read");
  assert.equal(classifyMethod("profile"), "read");
  assert.equal(classifyMethod("im.message.add"), "write");
  assert.equal(classifyMethod("im.dialog.read"), "write");
  assert.equal(classifyMethod("telephony.externalcall.register"), "denied");
  assert.equal(classifyMethod("../x"), "denied");
  assert.equal(classifyMethod("im.message.add?x=1"), "denied");
});

test("config validation", () => {
  assert.equal(bitrixConfig({}), null);
  assert.throws(() => bitrixConfig({ BITRIX_WEBHOOK_URL: "http://p/rest/1/abc/" }));
  assert.throws(() => bitrixConfig({ BITRIX_WEBHOOK_URL: "https://p/other/" }));
  assert.equal(bitrixConfig({ BITRIX_WEBHOOK_URL: "https://p/rest/1/abc" })!.base, "https://p/rest/1/abc/");
});

test("auth required, not configured, read forwarded", async () => {
  const { a, calls } = app({ BITRIX_WEBHOOK_URL: HOOK });
  await request(a).post("/api/bitrix/call/profile").send({}).expect(401);
  await request(app({}).a).post("/api/bitrix/call/profile").set("Authorization", `Bearer ${TOKEN}`).send({}).expect(503);
  const r = await request(a).post("/api/bitrix/call/im.recent.list").set("Authorization", `Bearer ${TOKEN}`).send({ LIMIT: 5 }).expect(200);
  assert.deepEqual(r.body, { result: { ok: true } });
  assert.equal(calls[0].url, `${HOOK}im.recent.list.json`);
  assert.deepEqual(calls[0].body, { LIMIT: 5 });
});

test("write blocked until enabled; denied scope blocked", async () => {
  const off = app({ BITRIX_WEBHOOK_URL: HOOK });
  const r = await request(off.a).post("/api/bitrix/call/im.message.add").set("Authorization", `Bearer ${TOKEN}`).send({}).expect(403);
  assert.equal(r.body.error, "BITRIX_WRITE_DISABLED"); assert.equal(off.calls.length, 0);
  await request(off.a).post("/api/bitrix/call/mail.send").set("Authorization", `Bearer ${TOKEN}`).send({}).expect(403);
  const on = app({ BITRIX_WEBHOOK_URL: HOOK, BITRIX_WRITE_ENABLED: "true" });
  await request(on.a).post("/api/bitrix/call/im.message.add").set("Authorization", `Bearer ${TOKEN}`).send({ DIALOG_ID: "1", MESSAGE: "x" }).expect(200);
  assert.equal(on.calls.length, 1);
});

test("webhook secret never leaks on errors or status", async () => {
  const { a } = app({ BITRIX_WEBHOOK_URL: HOOK }, {}, true);
  const r = await request(a).post("/api/bitrix/call/profile").set("Authorization", `Bearer ${TOKEN}`).send({}).expect(502);
  assert.ok(!JSON.stringify(r.body).includes("secretcode123"));
  const s = await request(a).get("/api/bitrix/status").set("Authorization", `Bearer ${TOKEN}`).expect(200);
  assert.ok(!JSON.stringify(s.body).includes("secretcode123"));
});
