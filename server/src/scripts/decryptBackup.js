/*
 * Decrypts an encrypted backup (….jsonl.gz.enc, made with BACKUP_KEY) into the plain ….jsonl.gz next to it.
 *   npm run backup:decrypt -- path/to/business-3-20261202-101500.jsonl.gz.enc
 * Needs the same BACKUP_KEY in the environment. A changed or damaged file is refused (authentication tag).
 */
import fs from "node:fs";
import crypto from "node:crypto";
import "dotenv/config";
import { backupKey, BACKUP_MAGIC } from "../lib/backups.js";

const file = process.argv[2];
if (!file || !file.endsWith(".enc")) { console.error("Usage: npm run backup:decrypt -- <file.jsonl.gz.enc>"); process.exit(1); }
const key = backupKey();
if (!key) { console.error("BACKUP_KEY is not set."); process.exit(1); }
const data = fs.readFileSync(file);
if (data.length < 32 || !data.subarray(0, 4).equals(BACKUP_MAGIC)) { console.error("Not a Faatix encrypted backup."); process.exit(1); }
const iv = data.subarray(4, 16);
const tag = data.subarray(data.length - 16);
const d = crypto.createDecipheriv("aes-256-gcm", key, iv);
d.setAuthTag(tag);
try {
  const out = Buffer.concat([d.update(data.subarray(16, data.length - 16)), d.final()]);
  const target = file.replace(/\.enc$/, "");
  fs.writeFileSync(target, out, { mode: 0o600 });
  console.log(`Decrypted: ${target}`);
  process.exit(0);
} catch {
  console.error("Wrong key, or the file was changed or damaged.");
  process.exit(1);
}
