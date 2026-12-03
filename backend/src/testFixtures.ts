// Named people for the database-backed test suites. The test runner (scripts/run-tests.mjs) loads these
// into a freshly migrated, throwaway test database before the suites run, so every suite starts from
// the same known state instead of depending on whatever a shared database happened to contain.
// All data is synthetic.
import { readFile } from "node:fs/promises";
import type { ClientBase } from "pg";

export const FIXTURES = {
  // A parent with background notes and a full calendar (including Whiskers' vet visit, a Medical
  // calendar event that must never be mistaken for an appointment), and no appointments at all.
  seed: { userId: "f5062b07-eb3e-4edc-bf5f-d0e28c6e6ac8", parentId: "3c8bb77b-bdf6-444d-a656-ca8046e766b3", email: "seed.parent@ypia.test", name: "Ruth Bennett" },
  // The main test parent: background, calendar and one confirmed document.
  susan: { userId: "9b1f9d0e-4c6a-4f0f-9a43-5a1d1e0c0001", parentId: "9b1f9d0e-4c6a-4f0f-9a43-5a1d1e0c0002", email: "susan.demo@ypia.test", name: "Susan Carter" },
  // An unrelated parent: must never see, confirm or change Susan's records.
  other: { userId: "9b1f9d0e-4c6a-4f0f-9a43-5a1d1e0c0003", parentId: "9b1f9d0e-4c6a-4f0f-9a43-5a1d1e0c0004", email: "other.parent@ypia.test", name: "Oscar Lindqvist" },
  // A parent with nothing recorded: the "no data" control.
  empty: { userId: "9b1f9d0e-4c6a-4f0f-9a43-5a1d1e0c0005", parentId: "9b1f9d0e-4c6a-4f0f-9a43-5a1d1e0c0006", email: "empty.parent@ypia.test", name: "Edith Empty" },
} as const;

const NOTES =
  "Retired teacher, 78. Lives alone with her cat Whiskers. Enjoys gardening, crosswords and church on Sundays. " +
  "Daughter visits on weekends. Prefers morning appointments.";
const TZ = "America/Chicago";
const NO_PASSWORD = "!fixture-no-password";

interface Event { day: number; start: string; end: string; title: string; description: string; category: string; location: string; address: string; withWhom: string }

async function addCalendar(client: ClientBase, parentId: string): Promise<void> {
  const events = JSON.parse(await readFile(new URL("../db/demo/schedule.json", import.meta.url), "utf8")).events as Event[];
  for (const event of events) {
    // Day 14 of the demo calendar is today: two weeks of history and about two weeks ahead.
    await client.query(
      `INSERT INTO schedule (parent_id, title, description, category, start_time, end_time, location, address, with_whom, status, attendance_status)
       VALUES ($1, $2, $3, $4,
               ((timezone($5, now())::date + $6::int) + $7::time) AT TIME ZONE $5,
               ((timezone($5, now())::date + $6::int) + $8::time) AT TIME ZONE $5,
               $9, $10, $11, 'scheduled', 'not_recorded')`,
      [parentId, event.title, event.description, event.category, TZ, event.day - 14, event.start, event.end, event.location, event.address, event.withWhom],
    );
  }
}

export async function seedTestFixtures(client: ClientBase): Promise<void> {
  for (const person of Object.values(FIXTURES)) {
    await client.query("INSERT INTO users (id, full_name, email, password_hash) VALUES ($1, $2, $3, $4)", [person.userId, person.name, person.email, NO_PASSWORD]);
    await client.query("INSERT INTO parents (id, full_name, user_id, timezone) VALUES ($1, $2, $3, $4)", [person.parentId, person.name, person.userId, TZ]);
  }
  for (const person of [FIXTURES.seed, FIXTURES.susan]) {
    await client.query("UPDATE parents SET background_notes = $2 WHERE id = $1", [person.parentId, NOTES]);
    await addCalendar(client, person.parentId);
  }
  const visit = {
    documentType: "after_visit_summary",
    medications: [{ name: "Lisinopril", dose: "10 mg", frequency: "Once daily", status: "active" }],
    appointments: [],
    followUps: [],
    instructions: [],
  };
  await client.query(
    `INSERT INTO documents (parent_id, uploaded_by, document_name, document_type, storage_key, mime_type, file_size_bytes,
                            extracted_data, reviewed_data, status, reviewed_by, reviewed_at)
     VALUES ($1, $2, 'Visit summary (fixture).pdf', 'after_visit_summary', 'fixture-visit', 'application/pdf', 1024,
             $3::jsonb, $3::jsonb, 'confirmed', $2, now())`,
    [FIXTURES.susan.parentId, FIXTURES.susan.userId, JSON.stringify(visit)],
  );
}
