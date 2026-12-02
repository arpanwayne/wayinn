// One open cleaning job per room. Checkout, a room move and the front desk can all ask for the same room to be
// cleaned; without this the room showed up twice in HK lists, the HK command and the day-end report.
const RANK = { low: 0, normal: 1, high: 2, urgent: 3 };
export const higherPriority = (a, b) => ((RANK[a] ?? 1) >= (RANK[b] ?? 1) ? a : b);
export const CLEANING_TYPES = ['cleaning', 'deep_clean'];

/**
 * Create a housekeeping task, or merge into the room's open task of the same kind (cleaning and deep clean count
 * as the same job): the open task keeps the higher priority and gets the new note. Locks the room row so two
 * requests at the same moment cannot both insert. Returns { task, created }.
 */
export async function upsertHkTask(db, { hotelId, roomId, taskType = 'cleaning', priority = 'normal', trigger = null, notes = null, createdBy = null }) {
  await db.one('SELECT id FROM rooms WHERE id = $1 AND hotel_id = $2 FOR UPDATE', [roomId, hotelId]);
  const types = CLEANING_TYPES.includes(taskType) ? CLEANING_TYPES : [taskType];
  const open = await db.one(
    `SELECT * FROM hk_tasks WHERE hotel_id = $1 AND room_id = $2 AND task_type = ANY($3) AND status IN ('pending','in_progress')
      ORDER BY created_at LIMIT 1 FOR UPDATE`, [hotelId, roomId, types]);
  if (open) {
    const task = await db.one(
      `UPDATE hk_tasks SET priority = $2,
              task_type = CASE WHEN $3 = 'deep_clean' THEN 'deep_clean' ELSE task_type END,
              notes = CASE WHEN $4::text IS NULL OR COALESCE(notes, '') LIKE '%' || $4::text || '%' THEN notes
                           ELSE COALESCE(notes || E'\\n', '') || $4::text END
        WHERE id = $1 RETURNING *`, [open.id, higherPriority(priority, open.priority), taskType, notes]);
    return { task, created: false };
  }
  const task = await db.one(
    `INSERT INTO hk_tasks (hotel_id, room_id, task_type, priority, trigger, notes, created_by)
     VALUES ($1,$2,$3,$4,COALESCE($5, 'manual'),$6,$7) RETURNING *`, [hotelId, roomId, taskType, priority, trigger, notes, createdBy]);
  return { task, created: true };
}
