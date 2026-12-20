import express from "express";
import cors from "cors";
import cookieParser from "cookie-parser";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { env } from "./config/env.js";
import rateLimit from "express-rate-limit";
import { checkDatabase, adminPool, runWithPool } from "./config/db.js";
import { ensureAppAccount } from "./lib/dbSecurity.js";
import { procError } from "./lib/procs.js";
import { securityEvent } from "./lib/securityLog.js";
import { migrate } from "./config/migrate.js";
import healthRoutes from "./routes/health.js";
import authRoutes from "./routes/auth.js";
import contactRoutes from "./routes/contact.js";
import dashboardRoutes from "./routes/dashboard.js";
import invoiceRoutes from "./routes/invoices.js";
import productRoutes from "./routes/products.js";
import productImportRoutes from "./routes/productImport.js";
import salesRoutes from "./routes/sales.js";
import purchaseRoutes from "./routes/purchases.js";
import reportRoutes from "./routes/reports.js";
import adminRoutes from "./routes/admin.js";
import paymentMethodRoutes from "./routes/paymentMethods.js";
import roleRoutes from "./routes/roles.js";
import stockRoutes from "./routes/stock.js";
import draftRoutes from "./routes/drafts.js";
import deviceRoutes from "./routes/devices.js";
import warrantyRoutes from "./routes/warranties.js";
import catalogRoutes from "./routes/catalog.js";
import jewelryRoutes from "./routes/jewelry.js";
import rollRoutes from "./routes/rolls.js";
import tailoringRoutes from "./routes/tailoring.js";
import foodRoutes from "./routes/food.js";
import shiftRoutes from "./routes/shifts.js";
import wasteRoutes from "./routes/waste.js";
import promotionRoutes from "./routes/promotions.js";
import reservationRoutes from "./routes/reservations.js";
import publicRoutes from "./routes/public.js";
import hrRoutes from "./routes/hr.js";
import branchRoutes from "./routes/branches.js";
import { customersRouter, suppliersRouter } from "./routes/parties.js";
import { expensesRouter, accountsRouter } from "./routes/money.js";
import { staffRouter, settingsRouter, profileRouter, notificationsRouter, auditRouter } from "./routes/account.js";
import { HttpError } from "./lib/http.js";
import { filesRouter } from "./lib/files.js";
import searchRoutes from "./routes/search.js";
import supportRoutes from "./routes/support.js";
import accountingRoutes from "./routes/accounting.js";
import pdfReportRoutes from "./routes/pdfReports.js";
import { blockIpMiddleware } from "./lib/platform.js";
import { tenantContext } from "./lib/tenancy.js";
import { migrateAllBusinessDbs, recoverJobs } from "./lib/provisioning.js";
import { startBackupJob } from "./lib/backups.js";
import { SESSION_COOKIE } from "./middleware/auth.js";
import { trackRequests } from "./lib/metrics.js";

const app = express();
const here = path.dirname(fileURLToPath(import.meta.url));

app.set("trust proxy", 1); // correct client IP behind a hosting proxy (rate limiting, audit)
app.disable("x-powered-by");
// the app's own origin (with cookies); the public website may call only the contact endpoints, without cookies
const websiteOrigins = new Set(env.websiteOrigins);
app.use("/api/contact", cors((req, cb) => {
  const origin = req.header("Origin");
  if (origin && websiteOrigins.has(origin)) return cb(null, { origin, credentials: false });
  cb(null, { origin: env.clientOrigin, credentials: true });
}));
const appCors = cors({ origin: env.clientOrigin, credentials: true });
app.use((req, res, next) => (req.path.startsWith("/api/contact") ? next() : appCors(req, res, next)));
app.use(trackRequests);   // counts and times of API requests for the super admin's Server dashboard (memory only)
app.use(express.json({ limit: "1mb" }));
app.use(cookieParser());

/*
 * Security headers on every answer (pages and API).
 * CSP: scripts only from this server (no inline scripts, no eval); styles from here + Google Fonts (React sets inline styles);
 * images from here, data: and blob: (photo / logo previews, PDF preview); frames only blob: (PDF preview) and this server.
 */
const CSP = [
  "default-src 'self'", "script-src 'self'", "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com", "font-src 'self' data: https://fonts.gstatic.com",
  "img-src 'self' data: blob:", "media-src 'self' blob:", "connect-src 'self'", "frame-src 'self' blob:", "worker-src 'self' blob:", "object-src 'none'",
  "base-uri 'self'", "form-action 'self'", "frame-ancestors 'self'", ...(env.isProd ? ["upgrade-insecure-requests"] : [])
].join("; ");
app.use((req, res, next) => {
  res.setHeader("Content-Security-Policy", CSP);
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("X-Frame-Options", "SAMEORIGIN");
  res.setHeader("Referrer-Policy", "strict-origin-when-cross-origin");
  res.setHeader("Permissions-Policy", "camera=(self), microphone=(), geolocation=(), payment=(), usb=(), interest-cohort=()");
  res.setHeader("Cross-Origin-Opener-Policy", "same-origin");
  res.setHeader("Cross-Origin-Resource-Policy", "same-site");
  if (env.isProd) res.setHeader("Strict-Transport-Security", "max-age=31536000");
  if (req.path.startsWith("/api/")) res.setHeader("Cache-Control", "no-store");   // answers with business data are never cached
  next();
});

/*
 * A ceiling for every address: 1,200 API requests a minute (a busy shop shares one address — this only stops floods and scripts).
 * Sign-in, password, two-step, contact and online-ordering endpoints have their own much smaller limits.
 */
app.use("/api", rateLimit({ windowMs: 60 * 1000, limit: 1200, standardHeaders: "draft-7", legacyHeaders: false,
  handler: (req, res) => { securityEvent(req, "rate_limited"); res.status(429).json({ code: "tooManyAttempts" }); } }));
// refused requests are security events (permission missing, module switched off, CSRF header missing …)
app.use("/api", (req, res, next) => {
  res.on("finish", () => { if (res.statusCode === 403 || res.statusCode === 429) securityEvent(req, res.statusCode === 403 ? "forbidden" : "rate_limited"); });
  next();
});

// CSRF: state-changing API calls must carry a custom header. Browsers cannot add it
// cross-site without a CORS preflight (which our CORS policy rejects), and the
// session cookie is SameSite=Strict as a second layer.
app.use("/api", (req, res, next) => {
  if (["GET", "HEAD", "OPTIONS"].includes(req.method)) return next();
  if (req.get("X-Requested-With") !== "faatix") return res.status(403).json({ code: "forbidden" });
  next();
});

// Blocked IPs (Super admin → Security) get nothing from the API, except the super admin area itself.
app.use("/api", blockIpMiddleware());

// Which business (and so which database) a request belongs to: session, subdomain, custom domain or X-Tenant (lib/tenancy.js)
app.use("/api", tenantContext(SESSION_COOKIE));

// Uploaded logos (validated on upload; served as static files only).
app.use("/uploads", express.static(path.resolve(here, "../uploads"), { fallthrough: false, index: false }));
app.use("/files", filesRouter);   // logos and product photos stored in the database

// API routes
app.use("/api/health", healthRoutes);
app.use("/api/auth", authRoutes);
app.use("/api/contact", contactRoutes);
app.use("/api/dashboard", dashboardRoutes);
app.use("/api/invoices", invoiceRoutes);
app.use("/api/product-import", productImportRoutes);
app.use("/api/products", productRoutes);
app.use("/api/sales", salesRoutes);
app.use("/api/purchases", purchaseRoutes);
app.use("/api/customers", customersRouter);
app.use("/api/suppliers", suppliersRouter);
app.use("/api/money", expensesRouter);
app.use("/api/accounts", accountsRouter);
app.use("/api/payment-methods", paymentMethodRoutes);
app.use("/api/roles", roleRoutes);
app.use("/api/stock", stockRoutes);
app.use("/api/drafts", draftRoutes);
app.use("/api/devices", deviceRoutes);
app.use("/api/warranties", warrantyRoutes);
app.use("/api/catalog", catalogRoutes);
app.use("/api/jewelry", jewelryRoutes);
app.use("/api/rolls", rollRoutes);
app.use("/api/tailoring", tailoringRoutes);
app.use("/api/food", foodRoutes);
app.use("/api/shifts", shiftRoutes);
app.use("/api/waste", wasteRoutes);
app.use("/api/promotions", promotionRoutes);
app.use("/api/reservations", reservationRoutes);
app.use("/api/public", publicRoutes);
app.use("/api/hr", hrRoutes);
app.use("/api/branches", branchRoutes);
app.use("/api/reports", reportRoutes);
app.use("/api/staff", staffRouter);
app.use("/api/settings", settingsRouter);
app.use("/api/profile", profileRouter);
app.use("/api/notifications", notificationsRouter);
app.use("/api/audit", auditRouter);
app.use("/api/search", searchRoutes);
app.use("/api/support", supportRoutes);
app.use("/api/accounting", accountingRoutes);
app.use("/api/pdf-reports", pdfReportRoutes);
app.use("/api/admin", adminRoutes);
app.use("/api", (req, res) => res.status(404).json({ code: "notFound" }));

// In production, serve the built React app (client/dist) from the same server.
const clientDist = path.resolve(here, "../../client/dist");
if (fs.existsSync(clientDist)) {
  app.use(express.static(clientDist));
  app.get("*", (req, res) => res.sendFile(path.join(clientDist, "index.html")));
}

// Central error handler — never leaks internals to the client.
app.use((err, req, res, next) => {
  err = procError(err);   // a stored procedure / trigger refusal → its usual API answer
  // the database refused the application account (a write that is only allowed through a procedure, or a right it does not have)
  if ([1142, 1143, 1370, 1227, 1044].includes(err?.errno)) {
    securityEvent(req, "db_denied", { error: err.code });
    return res.status(500).json({ code: "serverError" });
  }
  if (err instanceof HttpError) return res.status(err.status).json({ code: err.code, errors: err.errors || undefined, ...(err.extra || {}) });
  if (err?.code === "LIMIT_FILE_SIZE") return res.status(400).json({ code: "validation", errors: { [err.field || "logo"]: { image: "imageTooLarge", photos: "imageTooLarge", file: "fileTooBig" }[err.field] || "logoTooLarge" } });
  if (["LIMIT_FILE_COUNT", "LIMIT_UNEXPECTED_FILE"].includes(err?.code)) return res.status(400).json({ code: "validation", errors: { [err.field || "file"]: "tooManyFiles" } });
  if (err?.status === 404 || err?.statusCode === 404) return res.status(404).end();
  console.error(err);
  res.status(500).json({ code: "serverError" });
});

// HOST=127.0.0.1 on a VPS behind Nginx: the app is then reachable from this machine only (Railway: leave it empty)
app.listen(env.port, process.env.HOST || undefined, async () => {
  console.log(`Faatix API running on http://localhost:${env.port}`);
  // migrations, stored procedures and views run with the ADMIN account; then the restricted app account gets exactly its rights
  const db = await checkDatabase(adminPool);
  if (db.ok) {
    await runWithPool({ pool: adminPool, businessId: null, dedicated: false }, () => migrate()).catch((e) => console.error("Database upgrade failed:", e.code || e.message));
    await ensureAppAccount().catch((e) => console.error("Database security: app account setup failed:", e.sqlMessage || e.code || e.message));
  }
  if (env.isProd && !process.env.BACKUP_KEY) console.warn("SECURITY: BACKUP_KEY is not set — backup files are not encrypted (docs/SECURITY.md).");
  if (db.ok) {
    await recoverJobs().catch(() => {});
    await migrateAllBusinessDbs().catch((e) => console.error("Business database upgrades failed:", e.code || e.message));   // each own database to the current schema
    startBackupJob();    // daily backups when switched on (lib/backups.js)
  }
  console.log(db.ok
    ? `MySQL connected (database "${env.db.database}")`
    : `MySQL NOT connected: ${db.error} — start MySQL and run "npm run db:init" in /server`);
});
