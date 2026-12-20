import { randomBytes, randomUUID, createCipheriv, createDecipheriv, createHash } from "node:crypto";
import { mkdirSync, writeFileSync, readFileSync, unlinkSync, readdirSync, statSync } from "node:fs";

// Short-lived encrypted storage for files the owner asked Computer to send.
// Files never leave this directory except inside the single Unipile POST of an approved draft.
export type UploadMeta = { uploadId: string; name: string; mime: string; size: number; sha256: string };
export type UploadFile = UploadMeta & { data: Buffer };
export const MAX_UPLOAD_BYTES = 20 * 1024 * 1024;
export const MAX_ATTACHMENTS = 5;
export const MAX_CAPTION = 1024;
export const UPLOAD_TTL_MS = 6 * 60 * 60_000;
const MIME = /^(application\/(pdf|zip|msword|vnd\.ms-excel|vnd\.ms-powerpoint|vnd\.openxmlformats-officedocument\.(wordprocessingml\.document|spreadsheetml\.sheet|presentationml\.presentation)|epub\+zip)|image\/(jpeg|png|webp|gif|heic)|text\/(plain|csv)|video\/mp4|audio\/(mpeg|mp4|ogg))$/;
const ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
export class UploadError extends Error { constructor(public code: string, public status = 400) { super(code); } }

export function validName(name: string) {
  return typeof name === "string" && name.length >= 1 && name.length <= 200 && name.trim() === name &&
    !/[\/\\\u0000-\u001f\u007f]/.test(name) && name !== "." && name !== "..";
}
export function validMime(mime: string) { return MIME.test(mime); }

export class UploadStore {
  constructor(private dir: string, private key: Buffer, private now: () => number = Date.now) {
    if (key.length !== 32) throw Error("UPLOAD_KEY_INVALID");
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    this.prune();
  }
  private path(id: string) {
    if (!ID.test(id)) throw new UploadError("UPLOAD_NOT_FOUND", 404);
    return `${this.dir}/${id}`;
  }
  put(name: string, mime: string, data: Buffer): UploadMeta {
    if (!validName(name)) throw new UploadError("INVALID_FILE_NAME");
    if (!validMime(mime)) throw new UploadError("UNSUPPORTED_FILE_TYPE", 415);
    if (!Buffer.isBuffer(data) || data.length < 1) throw new UploadError("EMPTY_FILE");
    if (data.length > MAX_UPLOAD_BYTES) throw new UploadError("FILE_TOO_LARGE", 413);
    this.prune();
    if (readdirSync(this.dir).length >= 20) throw new UploadError("UPLOAD_LIMIT", 429);
    const uploadId = randomUUID();
    const meta: UploadMeta = { uploadId, name, mime, size: data.length, sha256: createHash("sha256").update(data).digest("hex") };
    const header = Buffer.from(JSON.stringify({ ...meta, createdAt: this.now() }));
    const len = Buffer.alloc(4); len.writeUInt32BE(header.length);
    const iv = randomBytes(12), c = createCipheriv("aes-256-gcm", this.key, iv);
    c.setAAD(Buffer.from("upload:" + uploadId));
    const ct = Buffer.concat([c.update(Buffer.concat([len, header, data])), c.final()]);
    writeFileSync(this.path(uploadId), Buffer.concat([iv, c.getAuthTag(), ct]), { mode: 0o600, flag: "wx" });
    return meta;
  }
  get(id: string): UploadFile {
    let raw: Buffer;
    try { raw = readFileSync(this.path(id)); } catch (e) { if (e instanceof UploadError) throw e; throw new UploadError("UPLOAD_NOT_FOUND", 404); }
    let plain: Buffer;
    try {
      const d = createDecipheriv("aes-256-gcm", this.key, raw.subarray(0, 12));
      d.setAAD(Buffer.from("upload:" + id)); d.setAuthTag(raw.subarray(12, 28));
      plain = Buffer.concat([d.update(raw.subarray(28)), d.final()]);
    } catch { throw new UploadError("UPLOAD_CORRUPT", 409); }
    const n = plain.readUInt32BE(0), h = JSON.parse(plain.subarray(4, 4 + n).toString());
    const data = plain.subarray(4 + n);
    if (h.uploadId !== id || this.now() - h.createdAt > UPLOAD_TTL_MS) { this.remove(id); throw new UploadError("UPLOAD_EXPIRED", 409); }
    if (data.length !== h.size || createHash("sha256").update(data).digest("hex") !== h.sha256)
      throw new UploadError("UPLOAD_CORRUPT", 409);
    return { uploadId: id, name: h.name, mime: h.mime, size: h.size, sha256: h.sha256, data };
  }
  meta(id: string): UploadMeta { const { data: _d, ...m } = this.get(id); return m; }
  remove(id: string) { try { unlinkSync(this.path(id)); } catch { /* already gone */ } }
  prune() {
    for (const f of readdirSync(this.dir)) {
      try { if (!ID.test(f) || this.now() - statSync(`${this.dir}/${f}`).mtimeMs > UPLOAD_TTL_MS) unlinkSync(`${this.dir}/${f}`); } catch { /* ignore */ }
    }
  }
}
