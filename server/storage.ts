import Database from "better-sqlite3";
import { drizzle } from "drizzle-orm/better-sqlite3";
import { eq, desc } from "drizzle-orm";
import { randomBytes, createCipheriv, createDecipheriv, createHash, randomUUID } from "node:crypto";
import { drafts, type DraftPayload, type DraftView } from "../shared/schema";

export const digest = (v: unknown) => createHash("sha256").update(JSON.stringify(v)).digest("hex");
export class Store {
  sqlite: Database.Database;
  db: ReturnType<typeof drizzle>;
  key: Buffer;
  constructor(file: string, key: string) {
    this.key = Buffer.from(key, /^[a-f0-9]{64}$/i.test(key) ? "hex" : "base64");
    if (this.key.length !== 32) throw Error("DATA_KEY must encode exactly 32 random bytes");
    this.sqlite = new Database(file);
    this.sqlite.pragma("journal_mode = WAL");
    this.sqlite.pragma("synchronous = FULL");
    this.sqlite.pragma("secure_delete = ON");
    this.sqlite.exec(`CREATE TABLE IF NOT EXISTS drafts(
      id TEXT PRIMARY KEY, sealed TEXT NOT NULL, digest TEXT NOT NULL, state TEXT NOT NULL,
      created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL,
      idempotency_key TEXT NOT NULL UNIQUE, request_digest TEXT NOT NULL,
      message_id TEXT, reason TEXT);
      CREATE TABLE IF NOT EXISTS audit(id INTEGER PRIMARY KEY, at INTEGER NOT NULL,
      action TEXT NOT NULL, draft_id TEXT, state TEXT);
      CREATE TABLE IF NOT EXISTS meta(key TEXT PRIMARY KEY, value TEXT NOT NULL);`);
    this.db = drizzle(this.sqlite);
    // Validate key before touching existing state; never overwrite unreadable history.
    const sentinel = this.sqlite.prepare("SELECT value FROM meta WHERE key='key_check'").get() as any;
    if (sentinel) { try { this.open("key_check", sentinel.value); } catch (e) { this.sqlite.close(); throw e; } }
    else this.sqlite.prepare("INSERT INTO meta VALUES ('key_check',?)").run(this.seal("key_check", {ok:true}));
    // No replay after restart or restored snapshot, even if Telegram outcome is unknown.
    this.sqlite.prepare("UPDATE drafts SET state='unknown',reason='RESTART_REQUIRES_REVIEW' WHERE state='sending'").run();
    this.sqlite.prepare("UPDATE drafts SET state='expired',reason='RESTART_NEW_APPROVAL_REQUIRED' WHERE state='pending'").run();
  }
  seal(id: string, payload: unknown) {
    const iv = randomBytes(12), cipher = createCipheriv("aes-256-gcm", this.key, iv);
    cipher.setAAD(Buffer.from(id));
    const ciphertext = Buffer.concat([cipher.update(JSON.stringify(payload)), cipher.final()]);
    return Buffer.concat([iv, cipher.getAuthTag(), ciphertext]).toString("base64");
  }
  open(id: string, sealed: string) {
    const b = Buffer.from(sealed, "base64"), d = createDecipheriv("aes-256-gcm", this.key, b.subarray(0,12));
    d.setAAD(Buffer.from(id)); d.setAuthTag(b.subarray(12,28));
    return JSON.parse(Buffer.concat([d.update(b.subarray(28)), d.final()]).toString());
  }
  get(id: string): DraftView | undefined {
    const row = this.db.select().from(drafts).where(eq(drafts.id,id)).get();
    if (!row) return;
    if (row.state === "pending" && row.expiresAt < Date.now()) { this.set(id,"expired"); row.state = "expired"; }
    const {sealed, idempotencyKey, requestDigest, ...view} = row;
    return {...view, ...this.open(id,sealed)};
  }
  existing(key: string, requestDigest: string) {
    const r = this.db.select().from(drafts).where(eq(drafts.idempotencyKey,key)).get();
    if (r && r.requestDigest !== requestDigest) throw Object.assign(Error("IDEMPOTENCY_CONFLICT"),{status:409});
    return r ? this.get(r.id) : undefined;
  }
  create(payload: DraftPayload, key: string, requestDigest: string) {
    const existing = this.existing(key, requestDigest); if (existing) return existing;
    const id = randomUUID(), now = Date.now();
    this.db.insert(drafts).values({id,sealed:this.seal(id,payload),digest:digest(payload),
      state:"pending",createdAt:now,expiresAt:now+15*60_000,idempotencyKey:key,requestDigest}).run();
    this.audit("created",id,"pending"); return this.get(id)!;
  }
  claim(id: string) {
    return this.sqlite.prepare("UPDATE drafts SET state='sending' WHERE id=? AND state='pending' AND expires_at>?")
      .run(id,Date.now()).changes === 1;
  }
  set(id: string, state: string, reason: string | null = null, messageId: string | null = null) {
    this.db.update(drafts).set({state,reason,messageId}).where(eq(drafts.id,id)).run();
    this.audit("transition",id,state);
  }
  list() { return this.db.select({id:drafts.id}).from(drafts).orderBy(desc(drafts.createdAt)).limit(50).all().map(r=>this.get(r.id)!); }
  audit(action: string, id: string, state: string) {
    this.sqlite.prepare("INSERT INTO audit(at,action,draft_id,state) VALUES (?,?,?,?)").run(Date.now(),action,id,state);
  }
  healthy() { this.sqlite.prepare("INSERT OR REPLACE INTO meta(key,value) VALUES ('healthcheck','ok')").run(); }
  prunePayloads(days:number){
    if(!Number.isInteger(days)||days<1||days>3650)throw Error("INVALID_RETENTION");
    const rows=this.sqlite.prepare("SELECT id FROM drafts WHERE created_at < ? AND state!='purged'")
      .all(Date.now()-days*86400000) as {id:string}[];
    this.sqlite.transaction(()=>{
      for(const {id} of rows){
        // Keep the idempotency tombstone, remove text and participant details.
        const sealed=this.seal(id,{sender:{id:0,name:"Удалено по сроку хранения",username:""},
          recipient:{chatId:0,userId:0,name:"Удалено по сроку хранения",username:""},text:""});
        this.sqlite.prepare("UPDATE drafts SET sealed=?,state='purged',reason='RETENTION_EXPIRED' WHERE id=?").run(sealed,id);
      }
      this.sqlite.prepare("DELETE FROM audit WHERE at < ?").run(Date.now()-days*86400000);
    })();
    if(rows.length)this.sqlite.pragma("wal_checkpoint(TRUNCATE)");
    return rows.length;
  }
  async backup(path: string) { await this.sqlite.backup(path); }
  close() { this.sqlite.close(); }
}
