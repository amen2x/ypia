import { z } from "zod";

export const medicationSchema = z.object({
  name: z.string().min(1),
  dose: z.string().min(1).nullable(),
  frequency: z.string().min(1).nullable(),
  status: z.enum(["active", "started", "stopped", "changed", "unknown"])
});

export const backgroundNotesSchema = z.object({
  backgroundNotes: z.string()
});

export const appointmentSchema = z.object({
  type: z.string().min(1).nullable(),
  provider: z.string().min(1).nullable(),
  date: z.string().min(1).nullable(),
  time: z.string().min(1).nullable(),
  location: z.string().min(1).nullable()
});

export const followUpSchema = z.object({
  description: z.string().min(1),
  timeframe: z.string().min(1).nullable()
});

export const extractedDocumentSchema = z.object({
  // Must match the documents_document_type_check constraint in the database exactly.
  documentType: z.enum(["prescription", "after_visit_summary", "appointment_letter", "lab_result", "other"]),
  medications: z.array(medicationSchema),
  appointments: z.array(appointmentSchema),
  followUps: z.array(followUpSchema),
  instructions: z.array(z.string().min(1))
});

// Emails are compared case-insensitively everywhere, so they are stored trimmed and lowercased.
const emailField = z.string().trim().toLowerCase().max(254, "That email address is too long").email("Please enter a full email address");

export const RELATIONSHIPS = ["son", "daughter", "child", "grandchild", "grandson", "granddaughter", "spouse", "sibling", "sister", "brother", "friend", "caregiver", "other"] as const;

export const signupSchema = z
  .object({
    role: z.enum(["parent", "child"]),
    fullName: z.string().trim().min(1, "Please enter your name").max(100, "Please use a shorter name"),
    email: emailField,
    // bcrypt only reads the first 72 bytes of a password, so longer ones are refused rather than silently cut.
    password: z.string().min(8, "Your password needs at least 8 characters").refine((value) => Buffer.byteLength(value, "utf8") <= 72, "Please use a password of at most 72 characters"),
    parentEmail: emailField.optional(),
    relationship: z.enum(RELATIONSHIPS).optional()
  })
  .refine((data) => data.role !== "child" || !!data.parentEmail, {
    message: "Please enter your parent's email address",
    path: ["parentEmail"]
  });

export const loginSchema = z.object({
  email: emailField,
  password: z.string().min(1, "Please enter your password").max(200)
});
