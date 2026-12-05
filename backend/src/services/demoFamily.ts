// The demo family: Susan Carter (74, Springfield, IL), her son Mike and her granddaughter Emma.
//
//   Susan  parent@gmail.com          the parent side
//   Mike   child@gmail.com           the family side, approved by Susan
//   Emma   emma.carter@example.com   asked to join; waiting for Susan to say yes
//
// Every public visitor gets a private copy of this family inside a demo sandbox (see
// demoSandbox.ts): the emails above are unique only within a sandbox, and deleting the
// sandbox removes the whole family. Every date is relative to "today" in America/Chicago, so the demo
// always has a recent past (attended events, check-ins, game history) and upcoming plans.
//
// The caller owns the transaction. All content is synthetic.
import { readFile } from "node:fs/promises";
import type { PoolClient } from "pg";

export const DEMO_PASSWORD = "123345678"; // published on the sign-in page; it only ever opens a sandbox
export type DemoPersona = "susan" | "mike" | "emma";
export const DEMO_PERSONAS: Record<DemoPersona, { email: string; fullName: string }> = {
  susan: { email: "parent@gmail.com", fullName: "Susan Carter" },
  mike: { email: "child@gmail.com", fullName: "Mike Carter" },
  emma: { email: "emma.carter@example.com", fullName: "Emma Carter" },
};
const NO_PASSWORD = "!demo-account-no-password"; // not a bcrypt hash, so no password can ever match it
const TZ = "America/Chicago";

const SUSAN_NOTES =
  "74 years old. Retired elementary school librarian (28 years, retired 2015). Widowed, husband Robert passed away 3 years ago. " +
  "Lives on Maple Ridge Lane, Springfield, IL for 40+ years. Son Mike checks in regularly. Sister Carol lives in Peoria. " +
  "Close friend Linda from church. Cat: Whiskers. Enjoys gardening, mystery novels, baking, classic country music. Prefers morning appointments.";

const med = (name: string, dose: string, frequency: string, status: string, rxcui: string, normalizedName: string) => ({
  name, dose, frequency, status, rxnorm: { rxcui, normalizedName },
});

interface DemoEvent { day: number; start: string; end: string; title: string; description: string; category: string; location: string; address: string; withWhom: string }

let scheduleCache: DemoEvent[] | null = null;
async function demoSchedule(): Promise<DemoEvent[]> {
  if (!scheduleCache) {
    scheduleCache = JSON.parse(await readFile(new URL("../../db/demo/schedule.json", import.meta.url), "utf8")).events as DemoEvent[];
  }
  return scheduleCache;
}

// Creates the family inside `sandboxId` and returns the ids of the people in it.
export interface DemoFamily { parentId: string; susanId: string; mikeId: string; emmaId: string }

export async function seedFamily(client: PoolClient, sandboxId: string): Promise<DemoFamily> {
  const schedule = await demoSchedule();
  // ---- dates: today in Chicago, and the calendar anchor (a Thursday about two weeks back)
  const { rows: [d] } = await client.query(
    `SELECT to_char(t, 'YYYY-MM-DD') AS today, to_char(a, 'YYYY-MM-DD') AS anchor, (t - a) AS offset
     FROM (SELECT t, t - 14 - ((extract(isodow FROM t)::int - 4 + 7) % 7) AS a
           FROM (SELECT timezone($1, now())::date AS t) x) y`,
    [TZ],
  );
  const at = `(($1::date + $2::int) + $3::time) AT TIME ZONE '${TZ}'`; // local wall-clock -> timestamptz

  // ---- people
  const person = async (key: DemoPersona): Promise<{ id: string }> => (await client.query(
    `INSERT INTO users (full_name, email, password_hash, demo_sandbox_id, demo_persona) VALUES ($1, $2, $3, $4, $5) RETURNING id`,
    [DEMO_PERSONAS[key].fullName, DEMO_PERSONAS[key].email, NO_PASSWORD, sandboxId, key])).rows[0];
  const susan = await person("susan");
  const mike = await person("mike");
  const emma = await person("emma");
  const { rows: [parent] } = await client.query(
    `INSERT INTO parents (full_name, preferred_name, user_id, background_notes, timezone, demo_sandbox_id)
     VALUES ('Susan Carter', 'Susan', $1, $2, $3, $4) RETURNING id`,
    [susan.id, SUSAN_NOTES, TZ, sandboxId]);
  const parentId = parent.id;
  await client.query(
    `INSERT INTO parent_relationships (parent_id, user_id, relationship, status, approved_by, approved_at, created_at)
     VALUES ($1, $2, 'son', 'approved', $3, now() - interval '60 days', now() - interval '60 days')`,
    [parentId, mike.id, susan.id]);
  // Granddaughter Emma has asked to join; Susan decides (shows the approval card on her home screen).
  await client.query(
    `INSERT INTO parent_relationships (parent_id, user_id, relationship, status, created_at)
     VALUES ($1, $2, 'grandchild', 'pending', now() - interval '3 hours')`,
    [parentId, emma.id]);

  // ---- documents: two confirmed visit summaries (so "What changed" has something to compare)
  //      and one appointment letter still waiting for Susan to check.
  const spring = {
    documentType: "after_visit_summary",
    medications: [
      med("Lisinopril", "10 mg", "Once daily in the morning", "active", "29046", "lisinopril"),
      med("Atorvastatin", "20 mg", "Once daily at bedtime", "active", "83367", "atorvastatin"),
      med("Vitamin D3", "1000 IU", "Once daily with breakfast", "active", "2418", "cholecalciferol"),
    ],
    appointments: [],
    followUps: [{ description: "Blood pressure and lab review with Dr. Evans", timeframe: "in 6 months" }],
    instructions: ["Walk 20 minutes most days.", "Limit salt; read labels for sodium."],
  };
  const recent = {
    documentType: "after_visit_summary",
    medications: [
      med("Lisinopril", "20 mg", "Once daily in the morning", "changed", "29046", "lisinopril"),
      med("Atorvastatin", "20 mg", "Once daily at bedtime", "active", "83367", "atorvastatin"),
      med("Vitamin D3", "1000 IU", "Once daily with breakfast", "active", "2418", "cholecalciferol"),
    ],
    appointments: [],
    followUps: [{ description: "Recheck blood pressure after the dose change", timeframe: "in 4 weeks" }],
    instructions: ["Take blood pressure at home each morning and write it down.", "Call the clinic if dizzy when standing up."],
  };
  const docSql = `INSERT INTO documents (parent_id, uploaded_by, document_name, document_type, storage_key, mime_type,
                    file_size_bytes, extracted_data, reviewed_data, status, reviewed_by, reviewed_at, created_at)
                  VALUES ($1, $2, $3, $4, $5, 'application/pdf', $6, $7::jsonb, $8::jsonb, $9, $10,
                          CASE WHEN $9 = 'confirmed' THEN now() - make_interval(days => $11) END,
                          now() - make_interval(days => $11))
                  RETURNING id`;
  const { rows: [docSpring] } = await client.query(docSql, [parentId, susan.id, "Dr. Evans - earlier visit.pdf",
    "after_visit_summary", "demo-visit-spring", 182344, JSON.stringify(spring), JSON.stringify(spring), "confirmed", susan.id, 160]);
  const { rows: [docRecent] } = await client.query(docSql, [parentId, susan.id, "Dr. Evans - latest visit.pdf",
    "after_visit_summary", "demo-visit-recent", 201877, JSON.stringify(recent), JSON.stringify(recent), "confirmed", susan.id, 12]);

  const { rows: [heart] } = await client.query(`SELECT to_char($1::date + 24, 'YYYY-MM-DD') AS day`, [d.today]);
  const heartLetter = {
    documentType: "appointment_letter",
    medications: [],
    appointments: [{ type: "Cardiology consultation", provider: "Dr. Hannah Lee, MD", date: heart.day, time: "10:30 AM",
      location: "Springfield Heart Institute, 800 E Carpenter St, Springfield, IL" }],
    followUps: [],
    instructions: ["Bring your home blood pressure log and a list of your medicines.", "Wear a short-sleeved shirt."],
  };
  await client.query(docSql, [parentId, susan.id, "Springfield Heart Institute.pdf", "appointment_letter",
    "demo-heart-letter", 96512, JSON.stringify(heartLetter), null, "needs_confirmation", null, 1]);

  // ---- the confirmed care record that those documents produced
  const medSql = `INSERT INTO medications (parent_id, drug_name, strength, dose_instructions, rxnorm_code, status,
                    source_document_id, confirmed_by, confirmed_at, replaces_medication_id, created_at)
                  VALUES ($1, $2, $3, $4, $5, $6, $7, $8, now() - make_interval(days => $9), $10, now() - make_interval(days => $9))
                  RETURNING id`;
  const { rows: [oldLisinopril] } = await client.query(medSql,
    [parentId, "Lisinopril", "10 mg", "Once daily in the morning", "29046", "completed", docSpring.id, susan.id, 160, null]);
  await client.query(medSql, [parentId, "Lisinopril", "20 mg", "Once daily in the morning", "29046", "active", docRecent.id, susan.id, 12, oldLisinopril.id]);
  await client.query(medSql, [parentId, "Atorvastatin", "20 mg", "Once daily at bedtime", "83367", "active", docSpring.id, susan.id, 160, null]);
  await client.query(medSql, [parentId, "Vitamin D3", "1000 IU", "Once daily with breakfast", "2418", "active", docSpring.id, susan.id, 160, null]);

  const apptSql = `INSERT INTO appointments (parent_id, title, starts_at, timezone, clinic, provider_name, location, status, created_by, source_document_id)
                   VALUES ($4, $5, ${at}, '${TZ}', $6, $7, $8, 'confirmed', $9, $10) RETURNING id`;
  const { rows: [bpCheck] } = await client.query(apptSql, [d.today, 9, "09:00", parentId, "Blood pressure recheck",
    "Springfield Memorial Clinic", "Dr. Robert Evans, MD", "701 N 1st St, Springfield, IL 62781", susan.id, docRecent.id]);
  await client.query(apptSql, [d.today, 19, "10:00", parentId, "Hearing check",
    "Springfield Hearing Center", "Dr. Maria Lopez, AuD", "2501 Chatham Rd, Springfield, IL 62704", mike.id, null]);

  // ---- the family calendar
  // Insert the month's events in one round trip, including their local wall-clock times.
  await client.query(
    `INSERT INTO schedule (parent_id, title, description, category, start_time, end_time, location, address, with_whom, status, attendance_status)
     SELECT $1, e.title, e.description, e.category,
            (($2::date + e.day) + e.start::time) AT TIME ZONE $4,
            (($2::date + e.day) + e."end"::time) AT TIME ZONE $4,
            e.location, e.address, e."withWhom", 'scheduled',
            CASE WHEN e.day >= $3::int - 2 THEN 'not_recorded'
                 WHEN e.title LIKE '%Catch-up with Sister Carol%' THEN 'missed' ELSE 'attended' END
       FROM jsonb_to_recordset($5::jsonb) AS e(day int, start text, "end" text, title text,
         description text, category text, location text, address text, "withWhom" text)`,
    [parentId, d.anchor, d.offset, TZ, JSON.stringify(schedule)]
  );

  // ---- things Susan asked her family for (from the voice assistant and by hand)
  const actSql = `INSERT INTO caregiver_actions (parent_id, created_by_user_id, action_text, status, source, appointment_id,
                    scheduled_date, scheduled_time, created_at, completed_at)
                  VALUES ($1, $2, $3, $4, $5, $6, $7::date, $8::time, now() - make_interval(hours => $9),
                          CASE WHEN $4 = 'done' THEN now() - make_interval(hours => $9 - 20) END)`;
  await client.query(actSql, [parentId, susan.id, "Could someone drive me to my blood pressure recheck?", "open", "voice", bpCheck.id, null, null, 5]);
  await client.query(actSql, [parentId, susan.id, "Please pick up my new lisinopril prescription from Walgreens.", "open", "voice", null, null, null, 26]);
  await client.query(actSql, [parentId, susan.id, "Can someone help me hang the new bird feeder in the backyard?", "open", "manual", null,
    (await client.query(`SELECT ($1::date + 6)::text AS day`, [d.today])).rows[0].day, "14:00", 50]);
  await client.query(actSql, [parentId, susan.id, "The smoke alarm in the hallway keeps chirping.", "done", "voice", null, null, null, 120]);

  // ---- personal trivia, written by family
  const facts: [string, string, string[]][] = [
    ["What is the name of your cat?", "Whiskers", ["Mittens", "Shadow", "Ginger"]],
    ["Which town does your sister Carol live in?", "Peoria", ["Decatur", "Champaign", "Bloomington"]],
    ["What were the names of your two grandchildren who came to bake apple pie?", "Emma and Lucas", ["Lily and Noah", "Grace and Owen", "Ava and Ben"]],
    ["Where did you work for 28 years?", "An elementary school library", ["The post office", "A bakery", "The county courthouse"]],
    ["What kind of music do you love most?", "Classic country", ["Jazz", "Opera", "Rock and roll"]],
    ["What is the name of your friend from church?", "Linda", ["Martha", "Dorothy", "Joan"]],
  ];
  for (const [question, answer, wrong] of facts) {
    await client.query(`INSERT INTO family_facts (parent_id, question, answer, wrong_answers) VALUES ($1, $2, $3, $4)`,
      [parentId, question, answer, wrong]);
  }

  // ---- brain-game history over the last three weeks
  const games: [number, string, Record<string, number>][] = [
    [19, "trivia", { q: 8, c: 6, mq: 3, mc: 2, s: 9.4 }], [16, "sudoku", { moves: 52, mistakes: 4, hes: 6, s: 7.8 }],
    [13, "trivia", { q: 8, c: 7, mq: 3, mc: 3, s: 8.1 }], [9, "solitaire", { moves: 88, mistakes: 3, hes: 9, s: 5.2 }],
    [6, "trivia", { q: 8, c: 6, mq: 3, mc: 2, s: 8.8 }], [4, "sudoku", { moves: 49, mistakes: 2, hes: 4, s: 7.1 }],
    [2, "trivia", { q: 8, c: 7, mq: 3, mc: 3, s: 7.6 }],
  ];
  for (const [daysAgo, game, r] of games) {
    await client.query(
      `INSERT INTO game_results (parent_id, played_by, game, play_date, started_at, finished_at, completed, avg_seconds,
          questions_answered, correct_answers, memory_answered, memory_correct, moves, mistakes, hesitations, details, created_at)
       VALUES ($1, $2, $3, $4::date - $5::int, now() - make_interval(days => $5, mins => 12), now() - make_interval(days => $5),
               true, $6, $7, $8, $9, $10, $11, $12, $13, '{"seeded": true}'::jsonb, now() - make_interval(days => $5))`,
      [parentId, susan.id, game, d.today, daysAgo, r.s, r.q ?? null, r.c ?? null, r.mq ?? null, r.mc ?? null,
       r.moves ?? null, r.mistakes ?? null, r.hes ?? null]);
  }

  // ---- check-ins and streaks
  for (const daysAgo of [20, 15, 13, 8, 6, 3, 1]) {
    await client.query(
      `INSERT INTO checkins (parent_id, submitted_by, activity_notes, checked_in_at, created_at)
       VALUES ($1, $2, 'Activity check-in', now() - make_interval(days => $3), now() - make_interval(days => $3))`,
      [parentId, susan.id, daysAgo]);
  }
  await client.query(
    `INSERT INTO parent_streak (parent_id, streak, last_checkin_date, last_active_week, updated_at)
     VALUES ($1, 3, $2::date - 1, date_trunc('week', $2::date - 1)::date, now() - interval '1 day')`,
    [parentId, d.today]);
  await client.query(
    `INSERT INTO child_streak (child_id, streak, updated_at) VALUES ($1, 4, timezone($2, now()) - interval '6 days')`,
    [mike.id, TZ]);

  return { parentId, susanId: susan.id, mikeId: mike.id, emmaId: emma.id };
}
