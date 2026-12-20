import test from "node:test";
import assert from "node:assert/strict";
import express from "express";
import request from "supertest";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import type { AddressInfo } from "node:net";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { Store } from "../server/storage";
import { setupRoutes } from "../server/routes";
import { setupMcp, archiveFileMeta, sniffMime, type ApiCall, type BinaryApi, type UploadApi } from "../server/mcp";
import { UploadStore } from "../server/uploads";
import type { Telegram } from "../server/telegram";

class FakeTelegram implements Telegram {
  state = "authorizationStateReady"; connection = "test"; me = { id: 123, name: "Owner", username: "owner" }; calls = 0;
  supportsAttachments?: boolean; lastFiles?: any[];
  async authenticate() {}
  async resolve() { return { chatId: 456, userId: 456, name: "Known", username: "", transport: "unipile", unipileChatId: "known", accountId: "a", kind: "private" } as any; }
  async send(_r: any, _t: string, p: (id: string) => void, files?: any[]) { this.calls++; this.lastFiles = files; p("tmp"); return "msg-1"; }
  async close() {}
}

async function fixture(extra: Record<string, string> = {}) {
  const dir = mkdtempSync(`${tmpdir()}/tg-mcp-`);
  const env: Record<string, string> = { ADMIN_SECRET: randomBytes(32).toString("hex"), ASSISTANT_API_TOKEN: randomBytes(32).toString("hex"),
    MCP_API_TOKEN: randomBytes(32).toString("hex"), APP_ORIGIN: "https://test.example",
    SENDING_ENABLED: "true", SELF_ONLY: "false", ASSISTANT_SENDING_ENABLED: "true", ...extra };
  const store = new Store(`${dir}/t.sqlite`, randomBytes(32).toString("hex")), tg = new FakeTelegram(), app = express();
  app.use(express.json({ limit: "24kb" }));
  setupRoutes(app, store, tg, env, undefined, undefined);
  const agent = request(app);
  const api: ApiCall = async (method, path, body) => {
    const r = method === "GET" ? await agent.get(path).auth(env.ASSISTANT_API_TOKEN, { type: "bearer" })
      : await agent.post(path).auth(env.ASSISTANT_API_TOKEN, { type: "bearer" }).send(body as object);
    return { status: r.status, body: r.body };
  };
  setupMcp(app, env, api);
  const server = app.listen(0);
  const url = new URL(`http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp`);
  const connect = async (token = env.MCP_API_TOKEN, headers: Record<string, string> = { Authorization: `Bearer ${token}` }) => {
    const client = new Client({ name: "test", version: "1" });
    await client.connect(new StreamableHTTPClientTransport(url, { requestInit: { headers } }));
    return client;
  };
  const close = () => { server.close(); store.close(); rmSync(dir, { recursive: true, force: true }); };
  return { env, tg, agent, connect, close };
}
const json = (r: any) => JSON.parse(r.content[0].text);

test("MCP endpoint is off without MCP_API_TOKEN and rejects wrong or reused secrets", async () => {
  const app = express();
  assert.equal(setupMcp(app, {}, async () => ({ status: 200, body: {} })), false);
  assert.equal((await request(app).post("/mcp").send({})).status, 404);
  assert.throws(() => setupMcp(express(), { MCP_API_TOKEN: "short" }, async () => ({ status: 200, body: {} })));
  const same = randomBytes(32).toString("hex");
  assert.throws(() => setupMcp(express(), { MCP_API_TOKEN: same, ASSISTANT_API_TOKEN: same }, async () => ({ status: 200, body: {} })));
});

test("MCP requires its own bearer token; assistant key is not accepted", async () => {
  const f = await fixture();
  try {
    assert.equal((await f.agent.post("/mcp").send({ jsonrpc: "2.0", id: 1, method: "tools/list" })).status, 401);
    await assert.rejects(f.connect(f.env.ASSISTANT_API_TOKEN));
    const c = await f.connect();
    assert.ok((await c.listTools()).tools.length > 0);
    await c.close();
  } finally { f.close(); }
});

test("MCP accepts the token in x-api-key; wrong key or conflicting headers are rejected", async () => {
  const f = await fixture();
  try {
    const c = await f.connect(undefined, { "x-api-key": f.env.MCP_API_TOKEN });
    assert.ok((await c.listTools()).tools.length > 0);
    await c.close();
    await assert.rejects(f.connect(undefined, { "x-api-key": f.env.ASSISTANT_API_TOKEN }));
    await assert.rejects(f.connect(undefined, { "x-api-key": f.env.MCP_API_TOKEN, Authorization: "Bearer wrong" }));
    await assert.rejects(f.connect(undefined, { "x-api-key": `Bearer ${f.env.MCP_API_TOKEN}` }));
  } finally { f.close(); }
});

test("OAuth discovery gets JSON 404 and 401 does not advertise OAuth", async () => {
  const f = await fixture();
  try {
    const d = await f.agent.get("/.well-known/oauth-protected-resource/mcp");
    assert.equal(d.status, 404);
    assert.match(d.headers["content-type"], /json/);
    const r = await f.agent.post("/mcp").send({ jsonrpc: "2.0", id: 1, method: "initialize" });
    assert.equal(r.status, 401);
    assert.equal(r.headers["www-authenticate"], undefined);
  } finally { f.close(); }
});

test("send tool is hidden unless MCP_SENDING_ENABLED=true", async () => {
  const f = await fixture();
  try {
    const c = await f.connect();
    const names = (await c.listTools()).tools.map(t => t.name);
    assert.ok(names.includes("create_draft") && !names.includes("send_draft"));
    const r = await c.callTool({ name: "send_draft", arguments: {} });
    assert.equal(r.isError, true);
    assert.equal(f.tg.calls, 0);
    await c.close();
  } finally { f.close(); }
});

test("draft then exact send through MCP reuses REST dispatch checks", async () => {
  const f = await fixture({ MCP_SENDING_ENABLED: "true" });
  try {
    const c = await f.connect();
    const tool = (await c.listTools()).tools.find(t => t.name === "send_draft")!;
    assert.equal(tool.annotations?.destructiveHint, true);
    const d = json(await c.callTool({ name: "create_draft", arguments: { recipient: "@known", text: "Привет" } }));
    assert.equal(d.state, "pending");
    assert.equal(f.tg.calls, 0);
    const wrong = await c.callTool({ name: "send_draft", arguments: { id: d.id, digest: d.digest, recipientId: "known", text: "Другое", userRequestId: "r1" } });
    assert.equal(wrong.isError, true);
    assert.equal(json(wrong).error, "EXACT_INSTRUCTION_REQUIRED");
    assert.equal(f.tg.calls, 0);
    const ok = json(await c.callTool({ name: "send_draft", arguments: { id: d.id, digest: d.digest, recipientId: "known", text: "Привет", userRequestId: "r1" } }));
    assert.equal(ok.state, "sent");
    assert.equal(f.tg.calls, 1);
    const again = json(await c.callTool({ name: "send_draft", arguments: { id: d.id, digest: d.digest, recipientId: "known", text: "Привет", userRequestId: "r1" } }));
    assert.equal(again.state, "sent");
    assert.equal(f.tg.calls, 1);
    await c.close();
  } finally { f.close(); }
});

test("server kill switch still blocks MCP sending", async () => {
  const f = await fixture({ MCP_SENDING_ENABLED: "true", SENDING_ENABLED: "false" });
  try {
    const c = await f.connect();
    const d = json(await c.callTool({ name: "create_draft", arguments: { recipient: "@known", text: "x" } }));
    const r = await c.callTool({ name: "send_draft", arguments: { id: d.id, digest: d.digest, recipientId: "known", text: "x", userRequestId: "r2" } });
    assert.equal(json(r).error, "SENDING_DISABLED");
    assert.equal(r.isError, true);
    assert.equal(f.tg.calls, 0);
    await c.close();
  } finally { f.close(); }
});

test("download_attachment is exposed only with a binary API and returns images, text and resources", async () => {
  const { attachmentContent, INLINE_IMAGE_MAX_BYTES, INLINE_FILE_MAX_BYTES } = await import("../server/mcp");
  const img = attachmentContent({ data: Buffer.from("png"), mime: "image/png", fileName: "a.png" });
  assert.equal(img.status, 200);
  assert.equal((img.content as any[])[1].type, "image");
  assert.equal((img.content as any[])[1].data, Buffer.from("png").toString("base64"));
  const txt = attachmentContent({ data: Buffer.from("привет"), mime: "text/plain; charset=utf-8", fileName: "a.txt" });
  assert.equal((txt.content as any[])[1].text, "привет");
  const pdf = attachmentContent({ data: Buffer.from("%PDF"), mime: "application/pdf", fileName: "дог овор.pdf" });
  assert.equal((pdf.content as any[])[1].type, "resource");
  assert.match((pdf.content as any[])[1].resource.uri, /^telegram-attachment:\/\/\/[A-Za-z0-9%._-]+$/);
  assert.equal(attachmentContent({ data: Buffer.alloc(INLINE_IMAGE_MAX_BYTES + 1), mime: "image/jpeg" }).status, 413);
  assert.equal(attachmentContent({ data: Buffer.alloc(INLINE_FILE_MAX_BYTES + 1), mime: "application/zip" }).status, 413);

  const env = { MCP_API_TOKEN: randomBytes(32).toString("hex") };
  const noop: ApiCall = async () => ({ status: 200, body: {} });
  const seen: string[] = [];
  const bin = async (path: string) => { seen.push(path);
    return path.includes("attachmentId=bad") ? { status: 404, body: { error: "ATTACHMENT_NOT_FOUND" } }
      : { status: 200, data: Buffer.from("hello"), mime: "text/plain", fileName: "n.txt" }; };
  for (const withBin of [false, true]) {
    const app = express(); app.use(express.json());
    setupMcp(app, env, noop, withBin ? bin : undefined);
    const server = app.listen(0);
    const client = new Client({ name: "t", version: "1" });
    await client.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp`),
      { requestInit: { headers: { Authorization: `Bearer ${env.MCP_API_TOKEN}` } } }));
    const names = (await client.listTools()).tools.map(t => t.name);
    assert.equal(names.includes("download_attachment"), withBin);
    if (withBin) {
      const ok: any = await client.callTool({ name: "download_attachment", arguments: { chatId: "c1", messageId: "m1", attachmentId: "a1" } });
      assert.equal(ok.content[1].text, "hello");
      assert.equal(seen[0], "/api/archive/attachment?chatId=c1&messageId=m1&attachmentId=a1");
      const miss: any = await client.callTool({ name: "download_attachment", arguments: { chatId: "c1", messageId: "m1", attachmentId: "bad" } });
      assert.equal(miss.isError, true);
      assert.equal(JSON.parse(miss.content[0].text).error, "ATTACHMENT_NOT_FOUND");
      const extra: any = await client.callTool({ name: "download_attachment", arguments: { chatId: "c1", messageId: "m1", attachmentId: "a1", url: "x" } });
      assert.equal(extra.isError, true);
    }
    await client.close(); server.close();
  }
});

const JPEG = Buffer.concat([Buffer.from("ffd8ffe000104a464946", "hex"), Buffer.alloc(64, 7)]);

async function fileFixture(extra: Record<string, string> = {}, globalJson = true) {
  const dir = mkdtempSync(`${tmpdir()}/tg-mcp-files-`);
  const env: Record<string, string> = { ADMIN_SECRET: randomBytes(32).toString("hex"), ASSISTANT_API_TOKEN: randomBytes(32).toString("hex"),
    MCP_API_TOKEN: randomBytes(32).toString("hex"), APP_ORIGIN: "https://test.example",
    SENDING_ENABLED: "true", SELF_ONLY: "false", ASSISTANT_SENDING_ENABLED: "true", MCP_SENDING_ENABLED: "true", ...extra };
  const key = randomBytes(32);
  const store = new Store(`${dir}/t.sqlite`, key.toString("hex")), tg = new FakeTelegram(), app = express();
  tg.supportsAttachments = true;
  const uploads = new UploadStore(`${dir}/uploads`, key);
  if (globalJson) app.use(express.json({ limit: "24kb" }));
  else { const j = express.json({ limit: "24kb" }); app.use((req, res, next) => req.path === "/mcp" ? next() : j(req, res, next)); }
  setupRoutes(app, store, tg, env, undefined, undefined, uploads);
  const agent = request(app), auth = { type: "bearer" as const };
  const api: ApiCall = async (method, path, body) => {
    const r = method === "GET" ? await agent.get(path).auth(env.ASSISTANT_API_TOKEN, auth)
      : await agent.post(path).auth(env.ASSISTANT_API_TOKEN, auth).send(body as object);
    return { status: r.status, body: r.body };
  };
  const binSeen: string[] = [];
  const bin: BinaryApi = async (path) => { binSeen.push(path);
    return path.includes("attachmentId=gone") ? { status: 404, body: { error: "ATTACHMENT_NOT_FOUND" } }
      : { status: 200, data: JPEG, mime: "application/octet-stream", fileName: null }; };
  const up: UploadApi = async (name, mime, data) => {
    const r = await agent.post("/api/uploads").auth(env.ASSISTANT_API_TOKEN, auth).set("Content-Type", "application/octet-stream")
      .set("X-File-Name", encodeURIComponent(name)).set("X-File-Type", mime).send(data);
    return { status: r.status, body: r.body };
  };
  setupMcp(app, env, api, bin, up);
  const server = app.listen(0);
  const url = new URL(`http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp`);
  const client = new Client({ name: "test", version: "1" });
  await client.connect(new StreamableHTTPClientTransport(url, { requestInit: { headers: { Authorization: `Bearer ${env.MCP_API_TOKEN}` } } }));
  const close = async () => { await client.close(); server.close(); store.close(); rmSync(dir, { recursive: true, force: true }); };
  return { env, tg, uploads, client, binSeen, close };
}

test("archive file metadata: sniffed type, safe generated name, renamed file", () => {
  assert.equal(sniffMime(JPEG), "image/jpeg");
  assert.equal(sniffMime(Buffer.from("%PDF-1.7")), "application/pdf");
  assert.equal(sniffMime(Buffer.from("hello")), null);
  assert.deepEqual(archiveFileMeta(JPEG, "application/octet-stream", null, "a1"), { name: "telegram-a1.jpg", mime: "image/jpeg" });
  assert.deepEqual(archiveFileMeta(JPEG, "image/jpg; x=1", "Смета 12.jpg", "a1"), { name: "Смета 12.jpg", mime: "image/jpeg" });
  assert.equal(archiveFileMeta(JPEG, "image/jpeg", "../../etc/passwd", "a1").name, ".._.._etc_passwd");
  assert.equal(archiveFileMeta(Buffer.from("x"), undefined, "..", "a1").name, "telegram-a1");
});

test("prepare_attachment is exposed only with an upload API", async () => {
  const env = { MCP_API_TOKEN: randomBytes(32).toString("hex") };
  const noop: ApiCall = async () => ({ status: 200, body: {} });
  for (const withUp of [false, true]) {
    const app = express(); app.use(express.json());
    setupMcp(app, env, noop, async () => ({ status: 404 }), withUp ? async () => ({ status: 201, body: {} }) : undefined);
    const server = app.listen(0);
    const client = new Client({ name: "t", version: "1" });
    await client.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp`),
      { requestInit: { headers: { Authorization: `Bearer ${env.MCP_API_TOKEN}` } } }));
    const tools = (await client.listTools()).tools;
    assert.equal(tools.some(t => t.name === "prepare_attachment"), withUp);
    const props = Object.keys((tools.find(t => t.name === "create_draft")!.inputSchema as any).properties);
    assert.equal(props.includes("attachments"), withUp);
    await client.close(); server.close();
  }
});

test("file from the archive goes into the draft digest and is sent only with exact file hashes", async () => {
  const f = await fileFixture();
  try {
    const u = json(await f.client.callTool({ name: "prepare_attachment", arguments: { chatId: "c1", messageId: "m1", attachmentId: "a1" } }));
    assert.equal(f.binSeen[0], "/api/archive/attachment?chatId=c1&messageId=m1&attachmentId=a1");
    assert.equal(u.name, "telegram-a1.jpg");
    assert.equal(u.mime, "image/jpeg");
    assert.equal(u.size, JPEG.length);
    assert.equal(f.tg.calls, 0);
    const d = json(await f.client.callTool({ name: "create_draft", arguments: { recipient: "self", text: "Смета", attachments: [u.uploadId] } }));
    assert.equal(d.state, "pending");
    assert.deepEqual(d.attachments.map((a: any) => [a.name, a.sha256]), [["telegram-a1.jpg", u.sha256]]);
    const plain = json(await f.client.callTool({ name: "create_draft", arguments: { recipient: "self", text: "Смета" } }));
    assert.notEqual(plain.digest, d.digest);
    const base = { id: d.id, digest: d.digest, recipientId: "known", text: "Смета", userRequestId: "f1" };
    const missing = await f.client.callTool({ name: "send_draft", arguments: base });
    assert.equal(json(missing).error, "EXACT_INSTRUCTION_REQUIRED");
    const wrong = await f.client.callTool({ name: "send_draft", arguments: { ...base, attachmentsSha256: ["0".repeat(64)] } });
    assert.equal(json(wrong).error, "EXACT_INSTRUCTION_REQUIRED");
    assert.equal(f.tg.calls, 0);
    const ok = json(await f.client.callTool({ name: "send_draft", arguments: { ...base, attachmentsSha256: [u.sha256] } }));
    assert.equal(ok.state, "sent");
    assert.equal(f.tg.calls, 1);
    assert.equal(f.tg.lastFiles?.[0].name, "telegram-a1.jpg");
    assert.ok(f.tg.lastFiles?.[0].data.equals(JPEG));
    assert.throws(() => f.uploads.get(u.uploadId));
    const gone = await f.client.callTool({ name: "prepare_attachment", arguments: { chatId: "c1", messageId: "m1", attachmentId: "gone" } });
    assert.equal(gone.isError, true);
    assert.equal(json(gone).error, "ATTACHMENT_NOT_FOUND");
  } finally { await f.close(); }
});

test("base64 files are checked; exactly one source; caption limit applies", async () => {
  const f = await fileFixture();
  try {
    const call = async (args: Record<string, unknown>) => f.client.callTool({ name: "prepare_attachment", arguments: args });
    assert.equal(json(await call({})).error, "ONE_SOURCE_REQUIRED");
    assert.equal(json(await call({ chatId: "c1", messageId: "m1", attachmentId: "a1", contentBase64: "aGk=", mimeType: "text/plain", fileName: "a.txt" })).error, "ONE_SOURCE_REQUIRED");
    assert.equal(json(await call({ contentBase64: "aGk=", mimeType: "text/plain" })).error, "FILE_NAME_REQUIRED");
    assert.equal(json(await call({ contentBase64: "not base64!", mimeType: "text/plain", fileName: "a.txt" })).error, "INVALID_BASE64");
    assert.equal(json(await call({ contentBase64: "aGk=", mimeType: "application/x-msdownload", fileName: "a.exe" })).error, "UNSUPPORTED_FILE_TYPE");
    assert.equal(json(await call({ contentBase64: "aGk=", mimeType: "text/plain", fileName: "../a.txt" })).error, "INVALID_FILE_NAME");
    const u = json(await call({ contentBase64: Buffer.from("итого 100").toString("base64"), mimeType: "text/plain", fileName: "итог.txt" }));
    assert.equal(u.name, "итог.txt");
    assert.equal(f.uploads.get(u.uploadId).data.toString(), "итого 100");
    const long = await f.client.callTool({ name: "create_draft", arguments: { recipient: "self", text: "x".repeat(1025), attachments: [u.uploadId] } });
    assert.equal(json(long).error, "CAPTION_TOO_LONG");
    assert.equal(f.tg.calls, 0);
  } finally { await f.close(); }
});

test("MCP accepts a base64 file larger than the 24 kB API body limit", async () => {
  const f = await fileFixture({}, false);
  try {
    const data = Buffer.concat([JPEG, randomBytes(200_000)]);
    const u = json(await f.client.callTool({ name: "prepare_attachment", arguments: { contentBase64: data.toString("base64"), mimeType: "image/jpeg", fileName: "big.jpg" } }));
    assert.equal(u.size, data.length);
    assert.ok(f.uploads.get(u.uploadId).data.equals(data));
  } finally { await f.close(); }
});

test("Bitrix tools go through /api/bitrix, split read and write, write hidden by default", async () => {
  const env: Record<string, string> = { MCP_API_TOKEN: randomBytes(32).toString("hex") };
  for (const writeOn of [false, true]) {
    const calls: { method: string; path: string; body: unknown }[] = [];
    const api: ApiCall = async (method, path, body) => { calls.push({ method, path, body }); return { status: 200, body: { result: "ok" } }; };
    const app = express(); app.use(express.json());
    setupMcp(app, { ...env, ...(writeOn ? { MCP_BITRIX_WRITE_ENABLED: "true" } : {}) }, api);
    const server = app.listen(0);
    const client = new Client({ name: "t", version: "1" });
    await client.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp`),
      { requestInit: { headers: { Authorization: `Bearer ${env.MCP_API_TOKEN}` } } }));
    try {
      const tools = (await client.listTools()).tools, names = tools.map(t => t.name);
      assert.ok(names.includes("bitrix_status") && names.includes("bitrix_read"));
      assert.equal(names.includes("bitrix_write"), writeOn);
      if (writeOn) assert.equal(tools.find(t => t.name === "bitrix_write")!.annotations?.destructiveHint, true);
      await client.callTool({ name: "bitrix_status", arguments: {} });
      assert.deepEqual(calls.pop(), { method: "GET", path: "/api/bitrix/status", body: undefined });
      const ok: any = await client.callTool({ name: "bitrix_read", arguments: { method: "im.dialog.messages.get", params: { DIALOG_ID: "chat1" } } });
      assert.equal(ok.isError, false);
      assert.deepEqual(calls.pop(), { method: "POST", path: "/api/bitrix/call/im.dialog.messages.get", body: { DIALOG_ID: "chat1" } });
      // A write method through bitrix_read, a disallowed scope and a malformed name never reach the relay.
      for (const method of ["im.message.add", "app.info", "../im.recent.get"]) {
        const r: any = await client.callTool({ name: "bitrix_read", arguments: { method } });
        assert.equal(r.isError, true);
      }
      assert.equal(calls.length, 0);
      const w: any = await client.callTool({ name: "bitrix_write", arguments: { method: "im.message.add", params: { DIALOG_ID: "1", MESSAGE: "Привет" } } });
      assert.equal(w.isError, !writeOn);
      if (writeOn) assert.deepEqual(calls.pop(), { method: "POST", path: "/api/bitrix/call/im.message.add", body: { DIALOG_ID: "1", MESSAGE: "Привет" } });
      else assert.equal(calls.length, 0);
      if (writeOn) {
        const ro: any = await client.callTool({ name: "bitrix_write", arguments: { method: "im.recent.get" } });
        assert.equal(ro.isError, true);
        assert.equal(calls.length, 0);
      }
    } finally { await client.close(); server.close(); }
  }
});
