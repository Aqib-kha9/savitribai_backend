import pg from 'pg';
import dotenv from 'dotenv';
import path from 'path';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

dotenv.config({ path: path.resolve(__dirname, '../.env') });

const { Pool } = pg;
const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: { rejectUnauthorized: false }
});

async function main() {
  try {
    const client = await pool.connect();
    console.log('Connected to DB successfully!');

    // 1. Find agents Monu and Sonu
    const staffRes = await client.query(`
      SELECT s.id as staff_id, s.staff_code, s.full_name, a.id as agent_id, a.is_active
      FROM staff s
      LEFT JOIN agent a ON a.staff_id = s.id
      WHERE s.staff_code ILIKE '%MONU%' 
         OR s.staff_code ILIKE '%SONU%'
         OR s.full_name ILIKE '%Monu%'
         OR s.full_name ILIKE '%Sonu%'
    `);
    console.log('Agents/Staff found:');
    console.table(staffRes.rows);

    for (const agent of staffRes.rows) {
      if (!agent.agent_id) continue;

      // Total entries
      const countRes = await client.query(`
        SELECT 
          count(*) as total_entries,
          count(*) FILTER (WHERE is_deleted = false) as non_deleted,
          count(*) FILTER (WHERE is_deleted = true) as deleted,
          count(*) FILTER (WHERE status = 'accepted') as accepted,
          count(*) FILTER (WHERE status = 'waiting') as waiting,
          count(*) FILTER (WHERE status = 'rejected') as rejected,
          count(*) FILTER (WHERE status = 'requiresReview') as requires_review,
          count(*) FILTER (WHERE is_duplicate = true) as duplicate,
          count(*) FILTER (WHERE posted_at IS NOT NULL) as posted,
          count(*) FILTER (WHERE posted_at IS NULL) as unposted
        FROM collection_entry
        WHERE agent_id = $1
      `, [agent.agent_id]);

      console.log(`\n=== Stats for ${agent.full_name} (${agent.staff_code}) [Agent ID: ${agent.agent_id}] ===`);
      console.table(countRes.rows);

      // Check date distribution of entries
      const dateDist = await client.query(`
        SELECT business_date, 
               count(*) as total_count, 
               count(*) FILTER (WHERE is_deleted = false) as active_count,
               count(*) FILTER (WHERE is_deleted = true) as deleted_count
        FROM collection_entry
        WHERE agent_id = $1
        GROUP BY business_date
        ORDER BY business_date DESC
        LIMIT 10
      `, [agent.agent_id]);
      console.log(`Date distribution for ${agent.full_name}:`);
      console.table(dateDist.rows);

      // Check offline / duplicate breakdown
      const offlineDist = await client.query(`
        SELECT submitted_from_offline, is_duplicate, status, is_deleted, count(*)
        FROM collection_entry
        WHERE agent_id = $1
        GROUP BY submitted_from_offline, is_duplicate, status, is_deleted
      `, [agent.agent_id]);
      console.log(`Offline/Duplicate breakdown for ${agent.full_name}:`);
      console.table(offlineDist.rows);
    }

    // Also check total collections count in database overall
    const overallRes = await client.query(`
      SELECT 
        count(*) as total_overall,
        count(*) FILTER (WHERE is_deleted = false) as non_deleted_overall
      FROM collection_entry
    `);
    console.log('\nOverall Collections in DB:');
    console.table(overallRes.rows);

    client.release();
    await pool.end();
  } catch (err) {
    console.error('DB query error:', err);
  }
}

main();
