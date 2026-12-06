import { createHash } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import express, { type NextFunction, type Request, type RequestHandler, type Response } from "express";
import cors from "cors";
import multer from "multer";
import { extractDocument } from "./services/documentExtractor.js";
import { normalizeMedications } from "./services/normalizeMedications.js";
import { createAccount, verifyLogin, AuthError } from "./services/auth.js";
import {
  getParentIdForUser,
  getNextAppointment,
  getCurrentMedications,
  getApprovedParentIdsForCaregiver,
} from "./services/parentInfo.js";
import {
  saveDocumentExtraction,
  getLatestChanges,
  findDocumentByContent,
  listParentDocuments,
  getParentDocumentDraft,
} from "./services/documentHistory.js";
import { GeminiExtractionError } from "./services/gemini.js";
import { DocumentUploadError, MAX_UPLOAD_BYTES, validateUpload, type UploadErrorCode } from "./services/uploadValidation.js";
import { extractedDocumentSchema } from "./schemas.js";
import {
  buildReviewNotes,
  buildReviewPayload,
  confirmDocument,
  DocumentAccessError,
  DocumentNotConfirmableError,
  DocumentValidationError,
} from "./services/documentConfirmation.js";
import {
  createCaregiverAction,
  listCaregiverActions,
  updateActionStatus,
  getActionConversation,
  scheduleAction,
} from "./services/caregiverActions.js";
import { CALENDAR_ITEM_KINDS, loadCalendarItem, type CalendarItemKind } from "./services/calendarItems.js";
import { CalendarInputError, contentDisposition, googleCalendarUrl, icsCalendar } from "./calendarExport.js";
import { registerVoiceConversation, isConversationRegisteredToParent, syncVoiceConversation } from "./services/voiceConversations.js";
import { listSharedDocuments } from "./services/caregiverDocuments.js";
import {
  isApprovedCaregiverFor,
  listApprovedParents,
  listChangeSourceDocuments,
  listConfirmedMedications,
  listUpcomingAppointments,
} from "./services/caregiverOverview.js";
import { checkInParent } from "./services/checkIns.js";
import { DatabaseConfigurationError, getPool } from "./db.js";
import { scoreUnreviewedSchedule } from "./services/schedulePoints.js";
import { signupSchema, loginSchema, backgroundNotesSchema } from "./schemas.js";
import { gameRoutes } from "./gameRoutes.js";
import { streakRoutes } from "./streakRoutes.js";
import { calendarRoutes, isCalendarDate } from "./calendarRoutes.js";

import { getParentBackground, isValidScheduleRange, resolveTimezone, getParentSchedule } from "./services/parentContext.js";
import { bindSessionUser, canAccessParent, endSession, readSession, requireSession, startSession } from "./session.js";
import { decideFamilyRequest, describeSessionUser, isOwnParentProfile, listFamilyForParent } from "./services/family.js";
import {
  createSandbox,
  DEMO_PASSWORD,
  demoPersonaForEmail,
  DemoUnavailableError,
  isDemoPersona,
  sandboxPerson,
  sandboxStatus,
  type DemoPersona,
} from "./services/demoSandbox.js";
import { budgetMessage, reserve } from "./services/usageBudget.js";
import { allowedOrigins, apiHeaders, clientIp, rateLimit, sameOriginOnly } from "./protection.js";


const MAX_ACTION_TEXT_LENGTH = 500;

function parseActionText(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed.length > MAX_ACTION_TEXT_LENGTH) return null;
  return trimmed;
}

function parseOptionalConversationId(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
}

const TIME_24H_PATTERN = /^([01]\d|2[0-3]):[0-5]\d$/;

export interface ParsedScheduledFields {
  scheduledDate: string | null;
  scheduledTime: string | null;
  scheduledEndTime: string | null;
}

// Only ElevenLabs' own structured tool-call parameters are trusted here — this
// never parses/regexes the action's free-text prose. Malformed or logically
// inconsistent input is rejected outright rather than silently dropped, since
// (unlike appointmentId) there is no independent source of truth to fall back
// on: a bad value here would otherwise become an incorrectly-unscheduled or
// incorrectly-scheduled action with no way to tell it apart from a real one.
export function parseScheduledFields(body: Record<string, unknown> | undefined): ParsedScheduledFields | string {
  const rawDate = body?.scheduledDate;
  const rawTime = body?.scheduledTime;
  const rawEndTime = body?.scheduledEndTime;

  for (const [field, value] of Object.entries({ scheduledDate: rawDate, scheduledTime: rawTime, scheduledEndTime: rawEndTime })) {
    if (value !== undefined && value !== null && typeof value !== "string") {
      return `${field} must be a string or null`;
    }
    if (typeof value === "string" && value.trim().length === 0) {
      return `${field} must not be empty`;
    }
  }

  const scheduledDate = typeof rawDate === "string" && rawDate.trim().length > 0 ? rawDate.trim() : null;
  const scheduledTime = typeof rawTime === "string" && rawTime.trim().length > 0 ? rawTime.trim() : null;
  const scheduledEndTime = typeof rawEndTime === "string" && rawEndTime.trim().length > 0 ? rawEndTime.trim() : null;

  if (scheduledDate && !isCalendarDate(scheduledDate)) {
    return "scheduledDate must be a valid YYYY-MM-DD date";
  }
  if (scheduledTime && !TIME_24H_PATTERN.test(scheduledTime)) {
    return "scheduledTime must be a valid 24-hour HH:mm time";
  }
  if (scheduledEndTime && !TIME_24H_PATTERN.test(scheduledEndTime)) {
    return "scheduledEndTime must be a valid 24-hour HH:mm time";
  }
  if (scheduledTime && !scheduledDate) {
    return "scheduledTime requires scheduledDate";
  }
  if (scheduledEndTime && !scheduledTime) {
    return "scheduledEndTime requires scheduledTime";
  }
  if (scheduledEndTime && scheduledTime && scheduledEndTime < scheduledTime) {
    return "scheduledEndTime cannot be earlier than scheduledTime";
  }

  return { scheduledDate, scheduledTime, scheduledEndTime };
}

function privateInputOnly(_request: Request, response: Response, next: NextFunction): void {
  if (response.locals.demoSandboxId) {
    response.status(403).json({ error: "Use the Carter family's sample information in this demo.", code: "demo_sample_only" });
    return;
  }
  next();
}

const documentUpload = multer({ storage: multer.memoryStorage(), limits: { fileSize: MAX_UPLOAD_BYTES, files: 1, fields: 2, parts: 3, fieldSize: 1024 } });

// Runs multer for the single "document" field and turns its failures into the same typed,
// parent-safe errors the rest of the upload path uses.
function acceptDocument(request: Request, response: Response, next: NextFunction): void {
  documentUpload.single("document")(request, response, (error: unknown) => {
    if (!error) {
      next();
      return;
    }
    const tooLarge = error instanceof multer.MulterError && error.code === "LIMIT_FILE_SIZE";
    sendUploadError(response, new DocumentUploadError(tooLarge ? "file_too_large" : "unreadable_file"));
  });
}

function sendUploadError(response: Response, error: DocumentUploadError): void {
  response.status(error.httpStatus).json({ error: error.message, code: error.code });
}

function toUploadError(error: unknown): DocumentUploadError {
  if (error instanceof DocumentUploadError) return error;
  if (error instanceof GeminiExtractionError) {
    const codes: Record<GeminiExtractionError["kind"], UploadErrorCode> = {
      not_configured: "ai_not_configured",
      unavailable: "ai_unavailable",
      bad_output: "ai_bad_output",
      unreadable_input: "unreadable_file",
    };
    return new DocumentUploadError(codes[error.kind]);
  }
  return new DocumentUploadError("ai_unavailable");
}
const backgroundUpload = multer({
  storage: multer.memoryStorage(),
  fileFilter: (_req, file, cb) => {
    const ext = path.extname(file.originalname).toLowerCase();
    const allowedExts = [".txt", ".json", ".md", ".csv", ".text"];
    const allowedMimes = [
      "text/plain",
      "application/json",
      "text/markdown",
      "text/csv",
      "application/octet-stream",
      "text/x-markdown",
      ""
    ];
    if (allowedExts.includes(ext) || allowedMimes.includes(file.mimetype)) {
      cb(null, true);
    } else {
      cb(clientError(400, "Only text or JSON files (.txt, .json, .md, .csv) are accepted"));
    }
  },
  limits: { fileSize: 256 * 1024, files: 1 }
});

// An error whose message is meant for the person using the app (anything else is logged, not shown).
function clientError(status: number, message: string): Error {
  return Object.assign(new Error(message), { status, userMessage: true });
}

async function processUpload(file: Express.Multer.File, extension: string) {
  const temporaryDirectory = await mkdtemp(path.join(tmpdir(), "tigerhacks-document-"));
  const temporaryFile = path.join(temporaryDirectory, `upload${extension}`);

  try {
    await writeFile(temporaryFile, file.buffer);
    return normalizeMedications(await extractDocument(temporaryFile));
  } finally {
    await rm(temporaryDirectory, { recursive: true, force: true });
  }
}

// Turns an uploaded background file into a clean readable text blob.
// .txt/.md are used as-is. .json handles strings, arrays, or objects (key: value).
function extractBackgroundText(file: Express.Multer.File): string {
  const raw = file.buffer.toString("utf-8");
  const ext = path.extname(file.originalname).toLowerCase();
  if (ext === ".json" || file.mimetype === "application/json") {
    try {
      const parsed = JSON.parse(raw);
      if (typeof parsed === "string") return parsed.trim();
      if (Array.isArray(parsed)) {
        return parsed
          .map((v) => (typeof v === "string" ? v : JSON.stringify(v)))
          .filter(Boolean)
          .join("\n")
          .trim();
      }
      if (parsed && typeof parsed === "object") {
        return Object.entries(parsed)
          .map(([k, v]) => {
            if (typeof v === "string") return `${k}: ${v}`;
            if (Array.isArray(v)) return `${k}: ${v.join(", ")}`;
            return `${k}: ${JSON.stringify(v)}`;
          })
          .join("\n")
          .trim();
      }
    } catch {
      return raw.trim();
    }
  }
  return raw.trim();
}

function errorHandler(error: unknown, _request: Request, response: Response, _next: NextFunction): void {
  if (error instanceof AuthError) {
    response.status(400).json({ error: error.message });
    return;
  }

  // Errors raised on purpose for the user (clientError) and body-parser / multer input errors.
  const { status, userMessage } = (error ?? {}) as { status?: unknown; userMessage?: unknown };
  if (typeof status === "number" && status >= 400 && status < 500) {
    const message = userMessage === true && error instanceof Error ? error.message : status === 413 ? "That is too large to send." : "That request could not be read.";
    response.status(status).json({ error: message });
    return;
  }
  if (error instanceof multer.MulterError) {
    response.status(error.code === "LIMIT_FILE_SIZE" ? 413 : 400).json({ error: error.code === "LIMIT_FILE_SIZE" ? "That file is too large." : "That file could not be read." });
    return;
  }

  if (error instanceof DatabaseConfigurationError) {
    console.error("Database configuration error:", error.message);
    response.status(500).json({ error: "Database is not configured on the server" });
    return;
  }

  console.error("Unhandled request error:", error);

  // Database and network failures carry internal details (host names, SQL); never send those out.
  if (isInfrastructureError(error)) {
    response.status(503).json({ error: "Y.P.I.A. can't reach its database right now. Please try again in a moment.", code: "unavailable" });
    return;
  }

  // Anything else is a bug on our side: say so without exposing internals.
  response.status(500).json({ error: "Something went wrong on our side. Please try again.", code: "internal" });
}

const NETWORK_ERROR_CODES = new Set(["ENOTFOUND", "ECONNREFUSED", "ECONNRESET", "ETIMEDOUT", "EAI_AGAIN", "EHOSTUNREACH", "ENETUNREACH"]);

function isInfrastructureError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const { code, severity } = error as { code?: unknown; severity?: unknown };
  // pg's DatabaseError always carries a severity; connection failures carry a Node network code.
  return typeof severity === "string" || (typeof code === "string" && NETWORK_ERROR_CODES.has(code));
}

// Routes with a parent id in the path: only the parent herself or an approved family member.
async function requireParentAccess(request: Request, response: Response, next: NextFunction): Promise<void> {
  const userId = response.locals.userId as string | undefined;
  if (!userId) {
    next(); // sign-in not enforced (tests)
    return;
  }
  try {
    if (await canAccessParent(userId, String(request.params.id))) {
      next();
      return;
    }
    response.status(403).json({ error: "You don't have access to this person's care." });
  } catch (error) {
    next(error);
  }
}

function parseUserId(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
}

export interface AppOptions {
  // Off only in tests that exercise route logic directly with an explicit userId.
  requireSignIn?: boolean;
  prepareRequest?: RequestHandler;
}

const authLimiter = rateLimit({
  name: "sign-in",
  windowMs: 15 * 60 * 1000,
  max: 30,
  key: (request) => `ip:${clientIp(request)}`,
  message: "Too many sign-in attempts. Please wait a few minutes and try again.",
});
const accountLimiter = rateLimit({
  name: "sign-in per account",
  windowMs: 15 * 60 * 1000,
  max: 8,
  key: (request) => {
    const email = (request.body as { email?: unknown } | undefined)?.email;
    return typeof email === "string" ? `email:${email.trim().toLowerCase()}` : null;
  },
  message: "Too many sign-in attempts for this account. Please wait 15 minutes and try again.",
});
const signupLimiter = rateLimit({ name: "sign-up", windowMs: 60 * 60 * 1000, max: 10, key: (request) => `ip:${clientIp(request)}` });
const demoLimiter = rateLimit({
  name: "demo",
  windowMs: 60 * 60 * 1000,
  max: Number(process.env.DEMO_RATE_PER_HOUR ?? 40),
  key: (request) => `ip:${clientIp(request)}`,
  message: "Too many demos were opened from this connection. Please try again in a little while.",
});
const uploadLimiter = rateLimit({
  name: "upload",
  windowMs: 10 * 60 * 1000,
  max: 12,
  key: (_request, response) => (response.locals.userId ? `user:${response.locals.userId}` : null),
  message: "That's a lot of uploads at once. Please wait a few minutes and try again.",
});

export function createApp({ requireSignIn = true, prepareRequest }: AppOptions = {}) {
  const app = express();
  app.disable("x-powered-by");
  // The same-origin web proxy connects over loopback.
  app.set("trust proxy", "loopback");
  app.use(apiHeaders);
  app.use(cors({ origin: [...allowedOrigins()], credentials: true }));
  app.use(sameOriginOnly);
  if (prepareRequest) app.use(prepareRequest);
  app.use(express.json({ limit: "200kb" }));
  if (requireSignIn) app.use(requireSession);
  app.use("/api/calendar", calendarRoutes);

  app.get("/api/health", (_request, response) => {
    response.json({ status: "ok" });
  });
  app.get("/api/ready", async (_request, response) => {
    try {
      await getPool().query("SELECT 1 FROM schema_migrations LIMIT 1");
      response.json({ status: "ready" });
    } catch { response.status(503).json({ status: "unavailable" }); }
  });

  // Returns a short-lived signed URL for the browser's ElevenLabs session. Failures carry a stable
  // `code` so the app can tell the parent (and a developer) what is wrong. Neither the responses nor
  // the logs ever contain the API key, the agent id or the signed URL: only variable NAMES, status
  // codes and error codes.
  app.get("/api/elevenlabs/signed-url", privateInputOnly, async (_request, response) => {
    const apiKey = process.env.ELEVENLABS_API_KEY;
    const agentId = process.env.ELEVENLABS_AGENT_ID;

    function fail(status: number, code: string, error: string, detail?: string): void {
      console.warn(`[voice] signed-url failed: ${code}${detail ? ` (${detail})` : ""}`);
      response.status(status).json({ error, code });
    }

    const missing = [!apiKey && "ELEVENLABS_API_KEY", !agentId && "ELEVENLABS_AGENT_ID"].filter(Boolean);
    if (!apiKey || !agentId) {
      fail(500, "not_configured", "ElevenLabs is not configured", `missing: ${missing.join(", ")}`);
      return;
    }

    try {
      // The voice assistant is the parent's: it acts on her own care record.
      const userId = response.locals.userId as string | undefined;
      const ownParentId = userId ? await getParentIdForUser(userId) : null;
      if (userId && !(ownParentId && (await isOwnParentProfile(userId, ownParentId)))) {
        response.status(403).json({ error: "The voice assistant is for the parent's own account.", code: "not_parent" });
        return;
      }
      // Each voice session costs money: demo sandboxes get a few, and there is a daily ceiling.
      const budget = await reserve("voice_session", response.locals.demoSandboxId as string | null);
      if (!budget.allowed) {
        response.status(429).json({ error: budgetMessage("voice_session", budget), code: "voice_limit" });
        return;
      }

      const elevenLabsResponse = await fetch(
        `https://api.elevenlabs.io/v1/convai/conversation/get-signed-url?include_conversation_id=true&agent_id=${encodeURIComponent(agentId)}`,
        { headers: { "xi-api-key": apiKey }, signal: AbortSignal.timeout(8000) }
      );

      if (!elevenLabsResponse.ok) {
        const upstream = elevenLabsResponse.status;
        if (upstream === 401 || upstream === 403) {
          fail(502, "elevenlabs_auth", "The voice service rejected this server's credentials or agent settings", `upstream ${upstream}`);
        } else if (upstream === 400 || upstream === 404 || upstream === 422) {
          fail(502, "elevenlabs_agent", "The voice service could not find or accept the configured agent", `upstream ${upstream}`);
        } else if (upstream === 429) {
          fail(502, "elevenlabs_rate_limited", "The voice service is busy right now", `upstream ${upstream}`);
        } else {
          fail(502, "elevenlabs_unavailable", "The voice service had a problem", `upstream ${upstream}`);
        }
        return;
      }

      const body = (await elevenLabsResponse.json()) as { signed_url?: string; conversation_id?: string };
      if (!body.signed_url) {
        fail(502, "no_signed_url", "The voice service did not return a session link");
        return;
      }

      const conversationId = parseOptionalConversationId(body.conversation_id ?? new URL(body.signed_url).searchParams.get("conversation_id"));
      if (!conversationId || !ownParentId) {
        fail(502, "elevenlabs_unavailable", "Could not verify this voice session. Please try again.");
        return;
      }
      await registerVoiceConversation(ownParentId, conversationId);
      response.json({ signedUrl: body.signed_url });
    } catch {
      fail(502, "elevenlabs_unreachable", "Could not reach the voice service");
    }
  });

  app.get("/api/parent/next-appointment", async (request, response) => {
    const userId = parseUserId(request.query.userId);
    if (!userId) {
      response.status(400).json({ error: "userId is required" });
      return;
    }

    try {
      const parentId = await getParentIdForUser(userId);
      if (!parentId) {
        response.status(404).json({ error: "No parent profile found for this user" });
        return;
      }

      const appointment = await getNextAppointment(parentId);
      response.json({ appointment });
    } catch (error: unknown) {
      console.error("Failed to load next appointment", error);
      response.status(500).json({ error: "Unable to load appointment information" });
    }
  });

  app.get("/api/parent/current-medications", async (request, response) => {
    const userId = parseUserId(request.query.userId);
    if (!userId) {
      response.status(400).json({ error: "userId is required" });
      return;
    }

    try {
      const parentId = await getParentIdForUser(userId);
      if (!parentId) {
        response.status(404).json({ error: "No parent profile found for this user" });
        return;
      }

      const medications = await getCurrentMedications(parentId);
      response.json({ medications });
    } catch (error: unknown) {
      console.error("Failed to load current medications", error);
      response.status(500).json({ error: "Unable to load medication information" });
    }
  });

  app.post("/api/parent/check-in", async (request, response) => {
    const userId = parseUserId((request.body as Record<string, unknown> | undefined)?.userId);
    const activityNotes = response.locals.demoSandboxId ? "Activity check-in" :
      parseActionText((request.body as Record<string, unknown> | undefined)?.activityNotes) ??
      "Activity check-in";

    if (!userId) {
      response.status(400).json({ error: "userId is required" });
      return;
    }

    try {
      const parentId = await getParentIdForUser(userId);
      if (!parentId) {
        response.status(404).json({ error: "No parent profile found for this user" });
        return;
      }

      const streak = await checkInParent(parentId, userId, activityNotes);
      response.json({ status: "ok", streak });
    } catch (error: unknown) {
      console.error("Failed to check in parent", error);
      response.status(500).json({ error: "Unable to record check-in" });
    }
  });

  app.post("/api/documents", privateInputOnly, uploadLimiter, acceptDocument, bindSessionUser, async (request, response, next) => {
    if (!request.file) {
      sendUploadError(response, new DocumentUploadError("no_file"));
      return;
    }

    let validated: { mediaType: string; extension: string };
    try {
      validated = validateUpload(request.file.originalname, request.file.buffer);
    } catch (error: unknown) {
      sendUploadError(response, toUploadError(error));
      return;
    }

    const userId = parseUserId((request.body as Record<string, unknown> | undefined)?.userId);
    let parentId: string | null = null;

    if (userId) {
      try {
        parentId = await getParentIdForUser(userId);
      } catch (error: unknown) {
        next(error);
        return;
      }

      if (!parentId) {
        response.status(404).json({ error: "No parent profile found for this user" });
        return;
      }
    }

    const contentHash = createHash("sha256").update(request.file.buffer).digest("hex");

    try {
      // The same file from the same parent is the same document: hand back the existing one
      // instead of reading it again or creating a second record.
      if (userId && parentId) {
        const existing = await findDocumentByContent(parentId, contentHash);
        if (existing) {
          response.json(await duplicateResponse(parentId, existing));
          return;
        }
      }

      // Reading a document is a paid Gemini call: demo sandboxes get a few, and there is a daily ceiling.
      const budget = await reserve("document_reading", response.locals.demoSandboxId as string | null);
      if (!budget.allowed) {
        response.status(429).json({ error: budgetMessage("document_reading", budget), code: "reading_limit" });
        return;
      }

      const extracted = await processUpload(request.file, validated.extension);
      let saved: { id: string; duplicate: boolean } | null = null;

      if (userId && parentId) {
        try {
          saved = await saveDocumentExtraction({
            parentId,
            uploadedBy: userId,
            documentName: request.file.originalname,
            mimeType: validated.mediaType,
            fileSizeBytes: request.file.size,
            contentHash,
            extractedData: extracted,
          });
        } catch (persistError: unknown) {
          console.error("Failed to persist document extraction", persistError);
          sendUploadError(response, new DocumentUploadError("save_failed"));
          return;
        }
      }

      // The caregiver upload remains a read-only extraction without a parent draft.
      if (!saved || !parentId) {
        response.json(extracted);
        return;
      }

      if (saved.duplicate) {
        // Another request saved the same file while this one was being read.
        const existing = await findDocumentByContent(parentId, contentHash);
        if (existing) {
          response.json(await duplicateResponse(parentId, existing));
          return;
        }
      }

      response.json({
        documentId: saved.id,
        status: "needs_confirmation",
        duplicate: false,
        review: buildReviewPayload(extracted),
        notes: await safeReviewNotes(parentId, extracted),
      });
    } catch (error: unknown) {
      const uploadError = toUploadError(error);
      // Codes and sanitized provider messages only; never the file, its contents, or a key.
      console.error(`Document extraction failed (${uploadError.code})`, error instanceof GeminiExtractionError ? error.message : "");
      sendUploadError(response, uploadError);
    }
  });

  async function safeReviewNotes(parentId: string, document: Parameters<typeof buildReviewNotes>[1]) {
    try {
      return await buildReviewNotes(parentId, document);
    } catch (error: unknown) {
      // Notes are a convenience; the review itself must still open.
      console.error("Failed to build review notes", error);
      return [];
    }
  }

  async function duplicateResponse(parentId: string, existing: { id: string; status: string; extractedData: unknown }) {
    const parsedDraft = extractedDocumentSchema.safeParse(existing.extractedData);
    if (existing.status === "confirmed" || !parsedDraft.success) {
      return { documentId: existing.id, status: existing.status, duplicate: true };
    }
    const draft = await normalizeMedications(parsedDraft.data);
    return {
      documentId: existing.id,
      status: "needs_confirmation",
      duplicate: true,
      review: buildReviewPayload(draft),
      notes: await safeReviewNotes(parentId, draft),
    };
  }

  app.post("/api/demo/sample-letter", uploadLimiter, async (_request, response, next) => {
    try {
      const userId = response.locals.userId;
      const sandbox = response.locals.demoSandboxId;
      if (!sandbox || !userId) { response.sendStatus(403); return; }
      const parentId = await getParentIdForUser(userId);
      if (!parentId) { response.sendStatus(403); return; }
      const { rows: [row] } = await getPool().query<{ date: string }>(
        "SELECT to_char((created_at AT TIME ZONE 'America/Chicago')::date + 14, 'YYYY-MM-DD') AS date FROM demo_sandboxes WHERE id = $1",
        [sandbox]
      );
      const sample = {
        documentType: "appointment_letter" as const, medications: [], followUps: [], instructions: [],
        appointments: [{ type: "Clinic follow-up", provider: "Dr. Gray", date: row.date, time: "10:00 AM", location: "Community Clinic" }]
      };
      const letter = `Dear Susan, your clinic follow-up with Dr. Gray is on ${row.date} at 10:00 AM at Community Clinic.`;
      const saved = await saveDocumentExtraction({
        parentId, uploadedBy: userId, documentName: "Community Clinic — sample letter.txt",
        mimeType: "text/plain", fileSizeBytes: Buffer.byteLength(letter),
        contentHash: createHash("sha256").update(letter).digest("hex"), extractedData: sample
      });
      const current = await getParentDocumentDraft(parentId, saved.id);
      response.json({ documentId: saved.id, status: current?.status, duplicate: saved.duplicate,
        review: buildReviewPayload(sample), sampleText: letter });
    } catch (error) { next(error); }
  });

  // The signed-in parent's own documents: safe metadata only, never extracted or reviewed content.
  app.get("/api/parent/documents", async (request, response) => {
    const userId = parseUserId(request.query.userId);
    if (!userId) {
      response.status(400).json({ error: "userId is required" });
      return;
    }
    try {
      const parentId = await getParentIdForUser(userId);
      if (!parentId) {
        response.status(404).json({ error: "No parent profile found for this user" });
        return;
      }
      response.json({ documents: await listParentDocuments(parentId) });
    } catch (error: unknown) {
      console.error("Failed to list parent documents", error);
      response.status(500).json({ error: "Unable to load your documents" });
    }
  });

  // Reopen a draft the parent left unconfirmed. Only their own document, and the extraction
  // is returned only while it is still an unconfirmed draft.
  app.get("/api/parent/documents/:id/review", async (request, response) => {
    const userId = parseUserId(request.query.userId);
    if (!userId) {
      response.status(400).json({ error: "userId is required" });
      return;
    }
    try {
      const parentId = await getParentIdForUser(userId);
      const draft = parentId ? await getParentDocumentDraft(parentId, request.params.id) : null;
      if (!parentId || !draft) {
        response.status(404).json({ error: "Document not found" });
        return;
      }
      const parsedDraft = extractedDocumentSchema.safeParse(draft.extractedData);
      if (draft.status === "confirmed" || !parsedDraft.success) {
        response.json({ documentId: draft.id, status: draft.status });
        return;
      }
      const normalized = await normalizeMedications(parsedDraft.data);
      response.json({
        documentId: draft.id,
        status: "needs_confirmation",
        review: buildReviewPayload(normalized),
        notes: await safeReviewNotes(parentId, normalized),
      });
    } catch (error: unknown) {
      console.error("Failed to load document review", error);
      response.status(500).json({ error: "Unable to load this document" });
    }
  });

  app.post("/api/documents/:id/confirm", async (request, response) => {
    const documentId = request.params.id;
    const body = request.body as Record<string, unknown> | undefined;
    const userId = parseUserId(body?.userId);

    if (!userId) {
      response.status(400).json({ error: "userId is required" });
      return;
    }

    try {
      let editedData = body?.editedData;
      if (response.locals.demoSandboxId) {
        const parent = await getParentIdForUser(userId);
        const sample = parent && await getParentDocumentDraft(parent, documentId);
        if (!sample) { response.status(404).json({ error: "Document not found" }); return; }
        editedData = sample.extractedData;
      }
      const result = await confirmDocument({ documentId, userId, editedData });
      response.json(result);
    } catch (error: unknown) {
      if (error instanceof DocumentAccessError) {
        response.status(404).json({ error: "Document not found" });
        return;
      }
      if (error instanceof DocumentValidationError) {
        response.status(400).json({ error: "We couldn't save your corrections. Please check the fields and try again." });
        return;
      }
      if (error instanceof DocumentNotConfirmableError) {
        response.status(409).json({ error: error.message });
        return;
      }
      console.error("Failed to confirm document");
      response.status(500).json({ error: "We couldn't save this information. Please try again." });
    }
  });

  app.get("/api/parent/latest-changes", async (request, response) => {
    const userId = parseUserId(request.query.userId);
    if (!userId) {
      response.status(400).json({ error: "userId is required" });
      return;
    }

    try {
      const parentId = await getParentIdForUser(userId);
      if (!parentId) {
        response.status(404).json({ error: "No parent profile found for this user" });
        return;
      }

      const result = await getLatestChanges(parentId);
      response.json(result);
    } catch (error: unknown) {
      console.error("Failed to load latest changes", error);
      response.status(500).json({ error: "Unable to load recent changes" });
    }
  });

  app.get("/api/parent/background", async (request, response) => {
    const userId = parseUserId(request.query.userId);
    if (!userId) {
      response.status(400).json({ error: "userId is required" });
      return;
    }

    try {
      const parentId = await getParentIdForUser(userId);
      if (!parentId) {
        response.status(404).json({ error: "No parent profile found for this user" });
        return;
      }

      const background = await getParentBackground(parentId);
      if (!background) {
        response.status(404).json({ error: "No parent profile found for this user" });
        return;
      }

      response.json(background);
    } catch (error: unknown) {
      console.error("Failed to load parent background", error);
      response.status(500).json({ error: "Unable to load background information" });
    }
  });

  app.get("/api/parent/schedule", async (request, response) => {
    const userId = parseUserId(request.query.userId);
    if (!userId) {
      response.status(400).json({ error: "userId is required" });
      return;
    }

    if (!isValidScheduleRange(request.query.range)) {
      response.status(400).json({ error: "range must be one of: today, tomorrow, week, upcoming" });
      return;
    }
    const range = request.query.range;
    const timezone = resolveTimezone(request.query.timezone);

    try {
      const parentId = await getParentIdForUser(userId);
      if (!parentId) {
        response.status(404).json({ error: "No parent profile found for this user" });
        return;
      }

      const events = await getParentSchedule(parentId, range, timezone);
      response.json({ range, timezone, events });
    } catch (error: unknown) {
      console.error("Failed to load parent schedule", error);
      response.status(500).json({ error: "Unable to load schedule information" });
    }
  });

  app.post("/api/parent/caregiver-actions", privateInputOnly, async (request, response) => {
    const userId = parseUserId((request.body as Record<string, unknown> | undefined)?.userId);
    const text = parseActionText((request.body as Record<string, unknown> | undefined)?.text);
    const conversationId = parseOptionalConversationId(
      (request.body as Record<string, unknown> | undefined)?.conversationId
    );
    const appointmentId = parseOptionalConversationId(
      (request.body as Record<string, unknown> | undefined)?.appointmentId
    );
    const scheduledFields = parseScheduledFields(request.body as Record<string, unknown> | undefined);

    if (!userId) {
      response.status(400).json({ error: "userId is required" });
      return;
    }
    if (!text) {
      response.status(400).json({ error: "text is required and must be 500 characters or fewer" });
      return;
    }
    if (typeof scheduledFields === "string") {
      response.status(400).json({ error: scheduledFields });
      return;
    }

    try {
      const parentId = await getParentIdForUser(userId);
      if (!parentId) {
        response.status(404).json({ error: "No parent profile found for this user" });
        return;
      }

      const action = await createCaregiverAction({
        parentId,
        createdByUserId: userId,
        text,
        conversationId,
        appointmentId,
        ...scheduledFields,
      });

      // Safe, value-free trace for local debugging: which parent-side request reached the database.
      console.log(`[voice] caregiver action ${action.duplicate ? "repeat ignored" : "created"}: id=${action.id.slice(0, 8)} linked=${action.appointmentLinked} scheduled=${action.scheduled}`);
      response.status(action.duplicate ? 200 : 201).json({ status: action.duplicate ? "duplicate" : "created", action });
    } catch (error: unknown) {
      console.error("Failed to create caregiver action", error);
      response.status(500).json({ error: "Unable to create caregiver action" });
    }
  });

  app.post("/api/parent/voice-conversations/register", privateInputOnly, async (request, response) => {
    const userId = parseUserId((request.body as Record<string, unknown> | undefined)?.userId);
    const conversationId = parseOptionalConversationId(
      (request.body as Record<string, unknown> | undefined)?.conversationId
    );

    if (!userId || !conversationId) {
      response.status(400).json({ error: "userId and conversationId are required" });
      return;
    }

    try {
      const parentId = await getParentIdForUser(userId);
      if (!parentId) {
        response.status(404).json({ error: "No parent profile found for this user" });
        return;
      }

      if (!(await isConversationRegisteredToParent(parentId, conversationId))) {
        response.status(404).json({ error: "Conversation not found" });
        return;
      }
      response.status(201).json({ status: "registered" });
    } catch (error: unknown) {
      console.error("Failed to register voice conversation", error);
      response.status(500).json({ error: "Unable to register conversation" });
    }
  });

  app.post("/api/parent/voice-conversations/sync", privateInputOnly, async (request, response) => {
    const userId = parseUserId((request.body as Record<string, unknown> | undefined)?.userId);
    const conversationId = parseOptionalConversationId(
      (request.body as Record<string, unknown> | undefined)?.conversationId
    );

    if (!userId || !conversationId) {
      response.status(400).json({ error: "userId and conversationId are required" });
      return;
    }

    try {
      const parentId = await getParentIdForUser(userId);
      if (!parentId) {
        response.status(404).json({ error: "No parent profile found for this user" });
        return;
      }

      const syncStatus = await syncVoiceConversation(parentId, conversationId);
      if (syncStatus === "not_owned") {
        response.status(404).json({ error: "Conversation is not registered to this user" });
        return;
      }
      if (syncStatus === "unavailable") {
        response.status(502).json({ status: "unavailable", error: "ElevenLabs did not return conversation details" });
        return;
      }

      response.json({ status: syncStatus });
    } catch (error: unknown) {
      console.error("Failed to sync voice conversation", error);
      response.status(500).json({ error: "Unable to sync conversation" });
    }
  });

  app.get("/api/caregiver/actions", async (request, response) => {
    const userId = parseUserId(request.query.userId);
    if (!userId) {
      response.status(400).json({ error: "userId is required" });
      return;
    }

    try {
      const parentIds = await getApprovedParentIdsForCaregiver(userId);
      const actions = await listCaregiverActions(parentIds);
      response.json({ actions });
    } catch (error: unknown) {
      console.error("Failed to load caregiver actions", error);
      response.status(500).json({ error: "Unable to load caregiver actions" });
    }
  });

  app.patch("/api/caregiver/actions/:id", async (request, response) => {
    const userId = parseUserId((request.body as Record<string, unknown> | undefined)?.userId);
    const statusValue = (request.body as Record<string, unknown> | undefined)?.status;
    const status = statusValue === "open" || statusValue === "done" ? statusValue : null;

    if (!userId) {
      response.status(400).json({ error: "userId is required" });
      return;
    }
    if (!status) {
      response.status(400).json({ error: "status must be 'open' or 'done'" });
      return;
    }

    try {
      const updated = await updateActionStatus({ actionId: request.params.id, userId, status });
      if (!updated) {
        response.status(404).json({ error: "Action not found" });
        return;
      }

      response.json({ status: "updated", action: updated });
    } catch (error: unknown) {
      console.error("Failed to update caregiver action", error);
      response.status(500).json({ error: "Unable to update caregiver action" });
    }
  });

  // ---- Caregiver workspace: read-only views of confirmed care information ----
  // Every route requires userId + parentId and an *approved* caregiver relationship.
  async function resolveApprovedParent(request: Request, response: Response): Promise<string | null> {
    const userId = parseUserId(request.query.userId);
    const parentId = parseUserId(request.query.parentId);
    if (!userId || !parentId) {
      response.status(400).json({ error: "userId and parentId are required" });
      return null;
    }
    if (!(await isApprovedCaregiverFor(userId, parentId))) {
      response.status(403).json({ error: "You are not linked to this parent" });
      return null;
    }
    return parentId;
  }

  app.get("/api/caregiver/parents", async (request, response) => {
    const userId = parseUserId(request.query.userId);
    if (!userId) {
      response.status(400).json({ error: "userId is required" });
      return;
    }

    try {
      response.json({ parents: await listApprovedParents(userId) });
    } catch (error: unknown) {
      console.error("Failed to load linked parents", error);
      response.status(500).json({ error: "Unable to load linked parents" });
    }
  });

  app.get("/api/caregiver/medications", async (request, response) => {
    try {
      const parentId = await resolveApprovedParent(request, response);
      if (!parentId) return;
      response.json({ medications: await listConfirmedMedications(parentId) });
    } catch (error: unknown) {
      console.error("Failed to load caregiver medications", error);
      response.status(500).json({ error: "Unable to load medications" });
    }
  });

  app.get("/api/caregiver/appointments", async (request, response) => {
    try {
      const parentId = await resolveApprovedParent(request, response);
      if (!parentId) return;
      response.json({ appointments: await listUpcomingAppointments(parentId) });
    } catch (error: unknown) {
      console.error("Failed to load caregiver appointments", error);
      response.status(500).json({ error: "Unable to load appointments" });
    }
  });

  app.get("/api/caregiver/changes", async (request, response) => {
    try {
      const parentId = await resolveApprovedParent(request, response);
      if (!parentId) return;
      const [latest, sources] = await Promise.all([getLatestChanges(parentId), listChangeSourceDocuments(parentId)]);
      response.json({ ...latest, sources });
    } catch (error: unknown) {
      console.error("Failed to load caregiver changes", error);
      response.status(500).json({ error: "Unable to load care changes" });
    }
  });

  // A caregiver's own task. Only explicit scheduled* fields are stored; dates are
  // never inferred from the text (same rule as parent-created requests).
  app.post("/api/caregiver/actions", async (request, response) => {
    const body = request.body as Record<string, unknown> | undefined;
    const userId = parseUserId(body?.userId);
    const parentId = parseUserId(body?.parentId);
    const text = parseActionText(body?.text);
    const scheduledFields = parseScheduledFields(body);

    if (!userId || !parentId) {
      response.status(400).json({ error: "userId and parentId are required" });
      return;
    }
    if (!text) {
      response.status(400).json({ error: "text is required and must be 500 characters or fewer" });
      return;
    }
    if (typeof scheduledFields === "string") {
      response.status(400).json({ error: scheduledFields });
      return;
    }

    try {
      if (!(await isApprovedCaregiverFor(userId, parentId))) {
        response.status(403).json({ error: "You are not linked to this parent" });
        return;
      }
      if (response.locals.demoSandboxId && text !== "Book Susan’s ride to the clinic") {
        response.status(400).json({ error: "Choose the sample task for the Carter family." });
        return;
      }

      const created = await createCaregiverAction({
        parentId,
        createdByUserId: userId,
        text,
        conversationId: null,
        appointmentId: null,
        scheduledDate: scheduledFields.scheduledDate,
        scheduledTime: scheduledFields.scheduledTime,
        scheduledEndTime: scheduledFields.scheduledEndTime,
        source: "caregiver",
      });
      response.status(201).json({ status: "created", action: created });
    } catch (error: unknown) {
      console.error("Failed to create caregiver task", error);
      response.status(500).json({ error: "Unable to create task" });
    }
  });

  // ---- Caregiver calendar export: ONE stored record -> Google Calendar link or .ics file ----
  // The record's structured columns are the only source (never free text), and exporting is a
  // pure read: it creates and changes nothing in Y.P.I.A., so repeating it cannot duplicate records.
  app.get("/api/caregiver/calendar/:kind/:id", async (request, response) => {
    const userId = parseUserId(request.query.userId);
    const kind = request.params.kind as CalendarItemKind;
    const format = request.query.format === undefined || request.query.format === "google" ? "google" : request.query.format === "ics" ? "ics" : null;
    if (!userId) {
      response.status(400).json({ error: "userId is required" });
      return;
    }
    if (!CALENDAR_ITEM_KINDS.includes(kind) || !format) {
      response.status(400).json({ error: "kind must be appointment, action or schedule, and format google or ics" });
      return;
    }

    try {
      const item = await loadCalendarItem(kind, request.params.id);
      if (item.status === "not_found") {
        response.status(404).json({ error: "Item not found" });
        return;
      }
      const approved = await getApprovedParentIdsForCaregiver(userId);
      if (!approved.includes(item.parentId)) {
        response.status(403).json({ error: "You are not linked to this parent" });
        return;
      }
      if (item.status === "not_scheduled") {
        response.status(422).json({ error: "This item has no date yet. Schedule it first.", code: "not_scheduled" });
        return;
      }

      if (format === "google") {
        response.redirect(googleCalendarUrl(item.event));
        return;
      }
      response.setHeader("Content-Type", "text/calendar; charset=utf-8");
      response.setHeader("Content-Disposition", contentDisposition(item.event.title));
      response.setHeader("Cache-Control", "no-store");
      response.send(icsCalendar([item.event]));
    } catch (error: unknown) {
      if (error instanceof CalendarInputError) {
        response.status(422).json({ error: error.message, code: "invalid_schedule" });
        return;
      }
      console.error("Failed to export calendar item", error);
      response.status(500).json({ error: "Unable to export this item" });
    }
  });

  // Gives an unscheduled task an explicit, persisted date (and optional start / end time).
  app.patch("/api/caregiver/actions/:id/schedule", async (request, response) => {
    const body = request.body as Record<string, unknown> | undefined;
    const userId = parseUserId(body?.userId);
    if (!userId) {
      response.status(400).json({ error: "userId is required" });
      return;
    }
    if (!body || !("scheduledDate" in body)) {
      response.status(400).json({ error: "scheduledDate is required (send null to clear the schedule)" });
      return;
    }
    const fields = parseScheduledFields(body);
    if (typeof fields === "string") {
      response.status(400).json({ error: fields });
      return;
    }

    try {
      const result = await scheduleAction({
        actionId: request.params.id,
        userId,
        scheduledDate: fields.scheduledDate,
        scheduledTime: fields.scheduledTime,
        scheduledEndTime: fields.scheduledEndTime,
      });
      if (result.status === "not_found") {
        response.status(404).json({ error: "Action not found" });
        return;
      }
      if (result.status === "linked_to_appointment") {
        response.status(409).json({ error: "This task is linked to an appointment, so the appointment's time is used." });
        return;
      }
      response.json({ status: "scheduled", action: { id: result.id, date: result.date, time: result.time, endTime: result.endTime } });
    } catch (error: unknown) {
      console.error("Failed to schedule caregiver action", error);
      response.status(500).json({ error: "Unable to schedule this task" });
    }
  });

  app.get("/api/caregiver/actions/:id/conversation", async (request, response) => {
    const userId = parseUserId(request.query.userId);
    if (!userId) {
      response.status(400).json({ error: "userId is required" });
      return;
    }

    try {
      const result = await getActionConversation(request.params.id, userId);
      if (!result) {
        response.status(404).json({ error: "Action not found" });
        return;
      }

      response.json(result);
    } catch (error: unknown) {
      console.error("Failed to load action conversation", error);
      response.status(500).json({ error: "Unable to load conversation" });
    }
  });

  app.get("/api/caregiver/documents", async (request, response) => {
    const userId = parseUserId(request.query.userId);
    if (!userId) {
      response.status(400).json({ error: "userId is required" });
      return;
    }

    try {
      const parentIds = await getApprovedParentIdsForCaregiver(userId);
      const documents = await listSharedDocuments(parentIds);
      response.json({ documents });
    } catch (error: unknown) {
      console.error("Failed to load shared documents", error);
      response.status(500).json({ error: "Unable to load shared documents" });
    }
  });

  // ---- accounts and sessions
  app.post("/api/signup", signupLimiter, async (request, response, next) => {
    if (process.env.PORTFOLIO_ONLY === "true") { response.status(403).json({ error: "Choose a Carter family demo to get started." }); return; }
    const parsed = signupSchema.safeParse(request.body);

    if (!parsed.success) {
      response.status(400).json({ error: parsed.error.issues[0]?.message ?? "Invalid input" });
      return;
    }

    try {
      const { userId } = await createAccount(parsed.data);
      await startSession(request, response, userId);
      response.status(201).json({ userId, user: await describeSessionUser(userId) });
    } catch (error: unknown) {
      next(error);
    }
  });

  // Opens a private demo sandbox and signs this browser in as one of the demo family.
  async function openDemo(request: Request, response: Response, persona: DemoPersona): Promise<void> {
    const sandbox = await createSandbox(clientIp(request));
    await startSession(request, response, sandbox.people[persona], sandbox.expiresAt);
    response.status(201).json({ user: await describeSessionUser(sandbox.people[persona]), demo: { expiresAt: sandbox.expiresAt.toISOString(), persona } });
  }

  function sendDemoError(response: Response, error: unknown, next: NextFunction): void {
    if (error instanceof DemoUnavailableError) {
      response.status(error.reason === "busy" ? 503 : 429).json({
        error: error.reason === "busy"
          ? "The demo is very busy right now. Please try again in a few minutes."
          : "Too many demos were opened from this connection. Please try again in a little while.",
        code: `demo_${error.reason}`,
      });
      return;
    }
    next(error);
  }

  app.post("/api/login", authLimiter, accountLimiter, async (request, response, next) => {
    const parsed = loginSchema.safeParse(request.body);

    if (!parsed.success) {
      response.status(400).json({ error: parsed.error.issues[0]?.message ?? "Invalid input" });
      return;
    }

    // The published demo logins open a private sandbox rather than a shared account, so visitors
    // never see (or undo) each other's changes.
    const persona = demoPersonaForEmail(parsed.data.email);
    if (persona && parsed.data.password === DEMO_PASSWORD) {
      try {
        await openDemo(request, response, persona);
      } catch (error: unknown) {
        sendDemoError(response, error, next);
      }
      return;
    }

    try {
      if (process.env.PORTFOLIO_ONLY === "true") { response.status(403).json({ error: "Choose a Carter family demo to get started." }); return; }
      const user = await verifyLogin(parsed.data.email, parsed.data.password);
      await startSession(request, response, user.id);
      response.json({ user });
    } catch (error: unknown) {
      next(error);
    }
  });

  app.post("/api/demo/start", demoLimiter, async (request, response, next) => {
    const persona = (request.body as { as?: unknown } | undefined)?.as ?? "susan";
    if (!isDemoPersona(persona)) {
      response.status(400).json({ error: "Choose Susan, Mike or Emma." });
      return;
    }
    try {
      await openDemo(request, response, persona);
    } catch (error: unknown) {
      sendDemoError(response, error, next);
    }
  });

  // Inside a demo: become another member of the same sandbox family (e.g. Susan -> Mike).
  app.post("/api/demo/switch", async (request, response, next) => {
    const sandboxId = response.locals.demoSandboxId as string | null | undefined;
    const persona = (request.body as { as?: unknown } | undefined)?.as;
    if (!sandboxId) {
      response.status(403).json({ error: "Switching people is only possible in the demo." });
      return;
    }
    if (!isDemoPersona(persona)) {
      response.status(400).json({ error: "Choose Susan, Mike or Emma." });
      return;
    }
    try {
      const person = await sandboxPerson(sandboxId, persona);
      if (!person) {
        await endSession(request, response);
        response.status(401).json({ error: "This demo has ended. Please open a new one.", code: "signed_out" });
        return;
      }
      await startSession(request, response, person.userId, person.expiresAt);
      response.json({ user: await describeSessionUser(person.userId), demo: { expiresAt: person.expiresAt.toISOString(), persona } });
    } catch (error: unknown) {
      next(error);
    }
  });

  app.post("/api/logout", async (request, response, next) => {
    try {
      await endSession(request, response);
      response.json({ status: "signed_out" });
    } catch (error: unknown) {
      next(error);
    }
  });

  // Who is signed in (null when nobody is), so pages can check before showing anything.
  app.get("/api/session", async (request, response, next) => {
    try {
      const session = await readSession(request);
      const user = session ? await describeSessionUser(session.userId) : null;
      if (!user) {
        response.json({ user: null, demo: null });
        return;
      }
      const demo = session?.demoSandboxId ? await sandboxStatus(session.demoSandboxId, session.userId) : null;
      response.json({ user, demo });
    } catch (error: unknown) {
      next(error);
    }
  });

  // The parents this user may see: their own profile and approved family links only.
  app.get("/api/parents", async (_request, response, next) => {
    try {
      const userId = response.locals.userId as string | undefined;
      const result = await getPool().query(
        `SELECT p.id, p.full_name AS name, p.background_notes
         FROM parents p
         WHERE $1::text IS NULL
            OR p.user_id = $1
            OR EXISTS (SELECT 1 FROM parent_relationships pr
                       WHERE pr.parent_id = p.id AND pr.user_id = $1 AND pr.status = 'approved')
         ORDER BY p.full_name ASC`,
        [userId ?? null]
      );
      response.json(result.rows);
    } catch (error: unknown) {
      next(error);
    }
  });

  // ---- family circle: the parent decides who sees her care
  app.get("/api/parent/family", async (_request, response, next) => {
    try {
      const userId = response.locals.userId as string | undefined;
      const parentId = userId ? await getParentIdForUser(userId) : null;
      if (!userId || !parentId || !(await isOwnParentProfile(userId, parentId))) {
        response.status(403).json({ error: "Only the parent can manage her family circle." });
        return;
      }
      response.json({ family: await listFamilyForParent(parentId) });
    } catch (error: unknown) {
      next(error);
    }
  });

  app.post("/api/parent/family/:memberId", async (request, response, next) => {
    const decision = (request.body as Record<string, unknown> | undefined)?.decision;
    if (decision !== "approve" && decision !== "decline") {
      response.status(400).json({ error: "decision must be 'approve' or 'decline'" });
      return;
    }
    try {
      const userId = response.locals.userId as string | undefined;
      const parentId = userId ? await getParentIdForUser(userId) : null;
      if (!userId || !parentId || !(await isOwnParentProfile(userId, parentId))) {
        response.status(403).json({ error: "Only the parent can manage her family circle." });
        return;
      }
      const member = await decideFamilyRequest(parentId, userId, String(request.params.memberId), decision);
      if (!member) {
        response.status(404).json({ error: "That family member was not found." });
        return;
      }
      response.json({ member });
    } catch (error: unknown) {
      next(error);
    }
  });

  app.get("/api/parent/streak", async (request, response) => {
  const userId = parseUserId(request.query.userId);
  if (!userId) {
    response.status(400).json({ error: "userId is required" });
    return;
  }

  try {
    const parentId = await getParentIdForUser(userId);
    if (!parentId) {
      response.status(404).json({ error: "No parent profile found for this user" });
      return;
    }

    const result = await getPool().query(
      `SELECT streak, last_checkin_date, last_active_week FROM parent_streak WHERE parent_id = $1`,
      [parentId]
    );

    if (result.rows.length === 0) {
      response.json({ streak: 0 });
      return;
    }

    response.json({
      streak: result.rows[0].streak,
      lastCheckinDate: result.rows[0].last_checkin_date,
      lastActiveWeek: result.rows[0].last_active_week,
    });
  } catch (error: unknown) {
    console.error("Failed to load streak", error);
    response.status(500).json({ error: "Unable to load streak" });
  }
});

  // The parent this account belongs to: an APPROVED family link, or the user's own profile.
  // A pending link stays pending (only the parent approves it), and an unlinked account gets 404,
  // never somebody else's parent.
  app.get("/api/users/:id/parent", async (request, response, next) => {
    const sessionUser = response.locals.userId as string | undefined;
    if (sessionUser && request.params.id !== sessionUser) {
      response.status(403).json({ error: "You can only look up your own account." });
      return;
    }
    try {
      const pool = getPool();
      const linked = await pool.query(
        `SELECT p.id, p.full_name AS name, p.background_notes
         FROM parent_relationships pr JOIN parents p ON p.id = pr.parent_id
         WHERE pr.user_id = $1 AND pr.status = 'approved'
         ORDER BY pr.approved_at ASC NULLS LAST
         LIMIT 1`,
        [request.params.id]
      );
      const own = linked.rows.length > 0 ? linked : await pool.query(
        `SELECT id, full_name AS name, background_notes FROM parents WHERE user_id = $1 LIMIT 1`,
        [request.params.id]
      );
      if (own.rows.length > 0) {
        response.json({ parentId: own.rows[0].id, parent: own.rows[0] });
        return;
      }
      // Not linked yet (or still waiting for the parent to say yes): an ordinary state, not an error.
      response.json({ parentId: null, parent: null });
    } catch (error: unknown) {
      next(error);
    }
  });

  app.use("/api/parents/:id", requireParentAccess);

  app.get("/api/parents/:id", async (request, response, next) => {
    try {
      const result = await getPool().query(
        `SELECT id, full_name AS name, background_notes FROM parents WHERE id = $1`,
        [request.params.id]
      );
      if (result.rows.length === 0) {
        response.status(404).json({ error: "Parent not found" });
        return;
      }
      response.json(result.rows[0]);
    } catch (error: unknown) {
      next(error);
    }
  });

  app.put("/api/parents/:id/background", privateInputOnly, async (request, response, next) => {
    const parsed = backgroundNotesSchema.safeParse(request.body);
    if (!parsed.success) {
      response.status(400).json({ error: parsed.error.issues[0]?.message ?? "Invalid input" });
      return;
    }

    try {
      await getPool().query(`UPDATE parents SET background_notes = $1 WHERE id = $2`, [
        parsed.data.backgroundNotes,
        request.params.id
      ]);
      response.json({ backgroundNotes: parsed.data.backgroundNotes });
    } catch (error: unknown) {
      next(error);
    }
  });

  app.put(
    "/api/parents/:id/background/upload",
    privateInputOnly,
    backgroundUpload.single("file"),
    bindSessionUser,
    async (request, response, next) => {
      if (!request.file) {
        response.status(400).json({ error: "A .txt or .json file is required" });
        return;
      }

      try {
        const text = extractBackgroundText(request.file);
        await getPool().query(`UPDATE parents SET background_notes = $1 WHERE id = $2`, [
          text,
          request.params.id
        ]);
        response.json({ backgroundNotes: text });
      } catch (error: unknown) {
        next(error);
      }
    }
  );

  app.get("/api/parents/:id/schedule", async (request, response, next) => {
    try {
      const result = await getPool().query(
        `SELECT id, title, description, category, start_time, end_time,
                location, address, with_whom, status, attendance_status, point_value, points_earned, points_review
         FROM schedule
         WHERE parent_id = $1
           AND start_time >= NOW()
         ORDER BY start_time ASC
         LIMIT 50`,
        [request.params.id]
      );
      response.json(result.rows);
    } catch (error: unknown) {
      next(error);
    }
  });

  app.get("/api/parents/:id/schedule/past", async (request, response, next) => {
    try {
      const result = await getPool().query(
        `SELECT id, title, description, category, start_time, end_time,
                location, address, with_whom, status, attendance_status, point_value, points_earned, points_review
         FROM schedule
         WHERE parent_id = $1
           AND start_time < NOW()
         ORDER BY start_time DESC
         LIMIT 20`,
        [request.params.id]
      );
      response.json(result.rows);
    } catch (error: unknown) {
      next(error);
    }
  });

  app.post("/api/parents/:id/schedule/score", async (request, response, next) => {
    try {
      response.json(await scoreUnreviewedSchedule(request.params.id, response.locals.demoSandboxId));
    } catch (error: unknown) {
      next(error);
    }
  });

  app.use(gameRoutes);
  app.use(streakRoutes);
  app.use(errorHandler);
  return app;
}
