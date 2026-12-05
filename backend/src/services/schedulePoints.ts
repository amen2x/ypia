import { GoogleGenAI } from "@google/genai";
import { reserve } from "./usageBudget.js";
import { getPool } from "../db.js";

interface ScheduleEventForScoring {
  id: string;
  title: string;
  description: string | null;
  category: string;
  start_time: Date;
  end_time: Date;
  location: string | null;
  with_whom: string | null;
}

interface PointReview {
  eventId: string;
  pointValue: number;
  rationale: string;
}

const pointReviewSchema = {
  type: "object",
  additionalProperties: false,
  properties: {
    reviews: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        properties: {
          eventId: { type: "string" },
          pointValue: { type: "integer", minimum: 0, maximum: 100 },
          rationale: { type: "string" }
        },
        required: ["eventId", "pointValue", "rationale"]
      }
    }
  },
  required: ["reviews"]
};

function getGeminiApiKey(): string {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) throw new Error("GEMINI_API_KEY is not configured");
  return apiKey;
}

async function reviewScheduleWithGemini(events: ScheduleEventForScoring[]): Promise<PointReview[]> {
  const apiKey = getGeminiApiKey();
  const client = new GoogleGenAI({ apiKey, httpOptions: { timeout: 25000 } });
  const eventList = events.map((event) => ({
    eventId: event.id,
    title: event.title,
    description: event.description,
    category: event.category,
    day: new Intl.DateTimeFormat("en-CA", { timeZone: "America/Chicago" }).format(new Date(event.start_time)),
    time: event.start_time,
    location: event.location,
    withWhom: event.with_whom
  }));

  const response = await client.models.generateContent({
    model: "gemini-3.5-flash-lite",
    contents: [{
      role: "user",
      parts: [{
        text: `Review these planned calendar events and distribute exactly 100 engagement points across the events on each calendar day.

These are motivational planning points only. They do not measure health, medical need, personal worth, or the value of a relationship. Use the event details only to estimate planning effort, social connection, and importance to the person's stated routine. Do not make medical claims or diagnoses. Every listed event must receive one integer score from 0 to 100; the total must equal exactly 100. Include a concise, supportive rationale for each score.

Events: ${JSON.stringify(eventList)}`
      }]
    }],
    config: {
      responseMimeType: "application/json",
      responseJsonSchema: pointReviewSchema
    }
  });

  if (!response.text) throw new Error("Gemini returned no point review");
  const parsed = JSON.parse(response.text) as { reviews?: PointReview[] };
  if (!Array.isArray(parsed.reviews)) throw new Error("Gemini returned an invalid point review");

  const reviewsById = new Map(parsed.reviews.map((review) => [review.eventId, review]));
  const validated = events.map((event) => reviewsById.get(event.id));
  if (validated.some((review) => !review)) throw new Error("Gemini did not review every event");

  const reviews = validated as PointReview[];
  const totalsByDay = new Map<string, number>();
  events.forEach((event, index) => {
    const day = new Intl.DateTimeFormat("en-CA", { timeZone: "America/Chicago" }).format(new Date(event.start_time));
    totalsByDay.set(day, (totalsByDay.get(day) ?? 0) + reviews[index].pointValue);
  });
  if (reviews.some((review) => !Number.isInteger(review.pointValue) || review.pointValue < 0 || review.pointValue > 100)
    || [...totalsByDay.values()].some((total) => total !== 100)) {
    throw new Error("Gemini returned points that do not total 100 for each day");
  }

  return reviews;
}

// A full day's points always total 100, even with no provider or an exhausted allowance.
function equalPoints(events: ScheduleEventForScoring[]): PointReview[] {
  const days = new Map<string, ScheduleEventForScoring[]>();
  const format = new Intl.DateTimeFormat("en-CA", { timeZone: "America/Chicago" });
  for (const event of events) {
    const date = format.format(event.start_time);
    if (!days.has(date)) days.set(date, []);
    days.get(date)!.push(event);
  }
  return [...days.values()].flatMap(day => day.map((event, index) => ({
    eventId: event.id, pointValue: Math.floor(100 / day.length) + Number(index < 100 % day.length),
    rationale: "Built-in scoring shares 100 points evenly across this day's activities."
  })));
}

export async function scoreUnreviewedSchedule(parentId: string, sandboxId?: string) {
  const pool = getPool();
  const { rows } = await pool.query<{ token: string }>(
    `INSERT INTO schedule_review_leases AS l (parent_id, expires_at) VALUES ($1, now() + interval '2 minutes')
     ON CONFLICT (parent_id) DO UPDATE SET token = gen_random_uuid(), expires_at = excluded.expires_at
     WHERE l.expires_at <= now() RETURNING token`, [parentId]);
  if (!rows[0]) return { scoredEvents: 0, source: "busy" };
  try {
    return await scoreEvents(parentId, sandboxId);
  } finally {
    await pool.query("DELETE FROM schedule_review_leases WHERE parent_id = $1 AND token = $2", [parentId, rows[0].token]);
  }
}

async function scoreEvents(parentId: string, sandboxId?: string) {
  const pool = getPool();
  const result = await pool.query<ScheduleEventForScoring>(
    `SELECT id, title, description, category, start_time, end_time, location, with_whom
     FROM schedule
     WHERE parent_id = $1
       AND DATE(start_time AT TIME ZONE 'America/Chicago') IN (
         SELECT DISTINCT DATE(start_time AT TIME ZONE 'America/Chicago')
         FROM schedule
         WHERE parent_id = $1 AND point_value IS NULL
       )
     ORDER BY start_time ASC, id ASC`,
    [parentId]
  );

  if (result.rows.length === 0) return { scoredEvents: 0, source: "current" };

  let reviews: PointReview[];
  let source = "sample";
  try {
    const live = process.env.GEMINI_API_KEY && (await reserve("schedule_review", sandboxId)).allowed;
    reviews = live ? await reviewScheduleWithGemini(result.rows) : equalPoints(result.rows);
    if (live) source = "gemini";
  } catch {
    reviews = equalPoints(result.rows);
  }
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    for (const review of reviews) {
      await client.query(
        `UPDATE schedule
         SET point_value = $1,
             points_review = $2,
               points_earned = CASE WHEN attendance_status = 'attended' THEN $1 WHEN attendance_status = 'missed' THEN 0 ELSE NULL END
         WHERE id = $3 AND parent_id = $4`,
        [review.pointValue, review.rationale.slice(0, 500), review.eventId, parentId]
      );
    }
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }

  return { scoredEvents: reviews.length, source };
}
