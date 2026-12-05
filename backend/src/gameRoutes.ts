import { Router, type Request, type Response } from "express";
import { z } from "zod";
import { DatabaseConfigurationError } from "./db.js";
import { clientKey } from "./protection.js";
import { buildTrivia, prepareTrivia } from "./services/trivia.js";
import {
  GameError,
  getTrend,
  requirePlayer,
  requireViewer,
  saveGameResult,
  saveSurvey,
} from "./services/games.js";
import { checkInParent } from "./services/checkIns.js";

// ---------------------------------------------------------------------
// Game routes. Like login, the page sends the logged-in user's id
// (from localStorage "ypia_user") with every request.
//
//   POST /api/trivia/prepare { userId }                    -> starts Gemini early (games menu)
//   POST /api/trivia/new     { userId }                    -> 10 questions
//   POST /api/games/result   { userId, game, ... }         -> saves a game
//   POST /api/trivia/survey  { userId, gameResultId, ... } -> saves the survey
//   GET  /api/games/trend?userId=...&parentId=...          -> weekly numbers
// ---------------------------------------------------------------------

export const gameRoutes = Router();

// A game only counts toward her daily streak if she was actually playing,
// not just opened and immediately backed out.
const MIN_SECONDS_FOR_STREAK = 5;

// ----- input checks -----

const userId = z.string().trim().min(1).max(100);
const seconds = z.number().finite().min(0).max(86400);

const localDate = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, "must look like 2026-09-27")
  .refine((value) => {
    const date = new Date(`${value}T00:00:00Z`);
    return !Number.isNaN(date.getTime()) && date.toISOString().startsWith(value);
  }, "is not a real date");

const timestamp = z.string().datetime({ offset: true });

const triviaAnswer = z
  .object({
    n: z.number().int().min(1).max(10),
    kind: z.enum(["memory", "recall", "interest"]),
    topic: z.string().max(100).optional(),
    question: z.string().min(1).max(500),
    receipt: z.string().length(64).optional(),
    choices: z.array(z.string().min(1).max(200)).min(2).max(4),
    answerIndex: z.number().int().min(0).max(3),
    chosenIndex: z.number().int().min(0).max(3),
    seconds,
  })
  .refine(
    (answer) => answer.answerIndex < answer.choices.length && answer.chosenIndex < answer.choices.length,
    "answerIndex and chosenIndex must point to one of the choices",
  );

const puzzleMove = z.object({ seconds, ok: z.boolean() });

const gameBase = {
  userId,
  playDate: localDate,
  startedAt: timestamp,
  finishedAt: timestamp,
  completed: z.boolean(),
};

const gameResultSchema = z
  .discriminatedUnion("game", [
    z.object({ ...gameBase, game: z.literal("trivia"), answers: z.array(triviaAnswer).max(10) }),
    z.object({
      ...gameBase,
      game: z.enum(["sudoku", "solitaire"]),
      moves: z.array(puzzleMove).max(5000),
      info: z.record(z.string(), z.union([z.string().max(200), z.number(), z.boolean()])).optional(),
    }),
  ])
  .refine((input) => Date.parse(input.startedAt) <= Date.parse(input.finishedAt), {
    message: "finishedAt must be after startedAt",
    path: ["finishedAt"],
  });

const newTriviaSchema = z.object({ userId });

const surveySchema = z.object({
  userId,
  gameResultId: z.string().trim().min(1).max(100),
  enjoyed: z.boolean(),
  moreAbout: z.string().trim().max(60).nullish().transform((value) => value || null),
});

const trendSchema = z.object({
  userId,
  parentId: z.string().trim().min(1).max(100).optional(),
  today: localDate.optional(),
  weeks: z.coerce.number().int().min(1).max(12).default(5),
});

// ----- helpers -----

function parse<T extends z.ZodTypeAny>(schema: T, data: unknown): z.infer<T> {
  const result = schema.safeParse(data);
  if (!result.success) {
    const issue = result.error.issues[0];
    const where = issue && issue.path.length > 0 ? `${issue.path.join(".")}: ` : "";
    throw new GameError(400, `${where}${issue?.message ?? "Invalid input"}`);
  }
  return result.data;
}

// Each route handles its own errors, so the team's error handler is never affected.
function handle(route: (request: Request, response: Response) => Promise<void>) {
  return async (request: Request, response: Response) => {
    try {
      await route(request, response);
    } catch (error: unknown) {
      if (error instanceof GameError) {
        response.status(error.status).json({ error: error.message });
      } else if (error instanceof DatabaseConfigurationError) {
        response.status(500).json({ error: "The database is not configured" });
      } else {
        console.error("Game route failed:", error);
        response.status(500).json({ error: "Something went wrong. Please try again." });
      }
    }
  };
}

// Bind each demo answer to text the server actually showed this visitor.
function questionReceipt(parentId: string, q: { n: number; kind: string; topic?: string; question: string; choices: string[]; answerIndex: number }) {
  return clientKey(JSON.stringify(["trivia", parentId, q.n, q.kind, q.topic, q.question, q.choices, q.answerIndex]));
}

// ----- routes -----

// Called when she opens the games menu, so Gemini can start on her questions.
gameRoutes.post("/api/trivia/prepare", handle(async (request, response) => {
  const input = parse(newTriviaSchema, request.body);
  const parent = await requirePlayer(input.userId);
  response.status(202).json({ status: await prepareTrivia(parent) });
}));

gameRoutes.post("/api/trivia/new", handle(async (request, response) => {
  const input = parse(newTriviaSchema, request.body);
  const parent = await requirePlayer(input.userId);
  const game = await buildTrivia(parent);
  if (response.locals.demoSandboxId) {
    const questions = await Promise.all(game.questions.map(async q => ({ ...q, receipt: await questionReceipt(parent.id, q) })));
    response.json({ ...game, questions });
    return;
  }
  response.json(game);
}));

gameRoutes.post("/api/games/result", handle(async (request, response) => {
  const input = parse(gameResultSchema, request.body);
  const parent = await requirePlayer(input.userId);
  if (response.locals.demoSandboxId) {
    if (input.game === "trivia") {
      for (const answer of input.answers) {
        if (answer.receipt !== await questionReceipt(parent.id, answer)) throw new GameError(400, "Use the sample questions from this game.");
        delete answer.receipt;
      }
    } else {
      delete input.info;
    }
  }
  const saved = await saveGameResult(parent.id, input.userId, input);

  // Only credit her daily streak if she actually spent real time playing,
  // not just opened and immediately backed out.
  const playedSeconds = (Date.parse(input.finishedAt) - Date.parse(input.startedAt)) / 1000;
  if (playedSeconds >= MIN_SECONDS_FOR_STREAK) {
    try {
      await checkInParent(parent.id, input.userId, `Played ${input.game}`);
    } catch (error: unknown) {
      // The game result is already saved; don't fail the whole request
      // just because the streak update had a problem.
      console.error("Failed to update streak after game result:", error);
    }
  }

  response.status(201).json(saved);
}));

gameRoutes.post("/api/trivia/survey", handle(async (request, response) => {
  const input = parse(surveySchema, request.body);
  const parent = await requirePlayer(input.userId);
  response.status(201).json(await saveSurvey(parent.id, input));
}));

gameRoutes.get("/api/games/trend", handle(async (request, response) => {
  const input = parse(trendSchema, request.query);
  const parentId = await requireViewer(input.userId, input.parentId);
  response.json({ parentId, weeks: await getTrend(parentId, input.today, input.weeks) });
}));