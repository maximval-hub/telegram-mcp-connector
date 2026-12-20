import { sqliteTable, text, integer } from "drizzle-orm/sqlite-core";
import { createInsertSchema } from "drizzle-zod";
import { z } from "zod";

export const drafts = sqliteTable("drafts", {
  id: text("id").primaryKey(), sealed: text("sealed").notNull(),
  digest: text("digest").notNull(), state: text("state").notNull(),
  createdAt: integer("created_at").notNull(), expiresAt: integer("expires_at").notNull(),
  idempotencyKey: text("idempotency_key").notNull().unique(),
  requestDigest: text("request_digest").notNull(),
  messageId: text("message_id"), reason: text("reason"),
});
export const insertDraftSchema = createInsertSchema(drafts);
export type InsertDraft = z.infer<typeof insertDraftSchema>;
export type DraftRow = typeof drafts.$inferSelect;
export type Identity = { id: number; name: string; username: string; transport?: "unipile"; accountId?:string };
export type Recipient = { chatId: number; name: string; username: string; userId: number;
  transport?:"unipile";unipileChatId?:string;accountId?:string;kind?:"private"|"group" };
export type AttachmentRef = { uploadId: string; name: string; mime: string; size: number; sha256: string };
export type DraftPayload = { sender: Identity; recipient: Recipient; text: string; attachments?: AttachmentRef[]; asDocument?: true };
export type DraftView = DraftPayload & {
  id: string; digest: string; state: string; createdAt: number; expiresAt: number;
  messageId: string | null; reason: string | null;
};
export const newDraftSchema = z.object({
  recipient: z.string().min(1).max(100),
  text: z.string().min(1).max(4000).refine(v => v.trim().length > 0, "Пустое сообщение"),
  idempotencyKey: z.string().uuid(),
  attachments: z.array(z.string().uuid()).min(1).max(5).optional(),
  asDocument: z.boolean().optional(),
}).strict();
export const dispatchSchema = z.object({
  digest:z.string().regex(/^[a-f0-9]{64}$/),
  recipientId:z.string().regex(/^[A-Za-z0-9_-]{1,200}$/),
  text:newDraftSchema.shape.text,
  instruction:z.literal("send"),
  userRequestId:z.string().min(1).max(200).regex(/^[A-Za-z0-9_:/#.-]+$/),
  attachmentsSha256:z.array(z.string().regex(/^[a-f0-9]{64}$/)).min(1).max(5).optional(),
}).strict();
