const express = require('express');
const cors = require('cors');
const path = require('path');
const fs = require('fs');
const multer = require('multer');
const XLSX = require('xlsx');
const { db, dbRun, dbAll, dbGet, initDb, seedDatabase, refreshAgentStage } = require('./db');
const { restoreFromGitHub, scheduleBackup, backupToGitHub, getBackupStatus, exportAllData, applyDataToDb, syncLocalBackupFile } = require('./gitBackup');
const { ensureAuthSchemaAndUsers, registerAuthRoutes } = require('./auth');

const app = express();
const PORT = process.env.PORT || 5000;
const upload = multer({ storage: multer.memoryStorage() });

app.use(cors());
app.use(express.json());

// Prevent browser/PWA from caching API requests or HTML pages
app.use((req, res, next) => {
  if (req.path.startsWith('/api') || req.path === '/' || req.path.endsWith('.html') || req.path.endsWith('sw.js')) {
    res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
    res.setHeader('Pragma', 'no-cache');
    res.setHeader('Expires', '0');
  }
  next();
});

const staticOptions = {
  setHeaders: (res, filePath) => {
    if (filePath.endsWith('.html') || filePath.endsWith('sw.js')) {
      res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
      res.setHeader('Pragma', 'no-cache');
      res.setHeader('Expires', '0');
    }
  }
};

// Serve static frontend in production
app.use(express.static(path.join(__dirname, 'dist'), staticOptions));
app.use(express.static(path.join(__dirname, '../dist'), staticOptions));
app.use(express.static(path.join(__dirname, 'client/dist'), staticOptions));
app.use(express.static(path.join(__dirname, '../client/dist'), staticOptions));

// Never return HTML index for missing /assets requests
app.use('/assets', (req, res) => {
  res.status(404).type('text/plain').send('Asset not found');
});

// Explicit root route - always serve latest compiled React app
app.get('/', (req, res) => {
  res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
  res.setHeader('Pragma', 'no-cache');
  res.setHeader('Expires', '0');
  const distIndex = path.join(__dirname, 'dist', 'index.html');
  const parentDistIndex = path.join(__dirname, '../dist', 'index.html');
  const clientDistIndex = path.join(__dirname, 'client', 'dist', 'index.html');
  if (fs.existsSync(distIndex)) return res.sendFile(distIndex);
  if (fs.existsSync(parentDistIndex)) return res.sendFile(parentDistIndex);
  if (fs.existsSync(clientDistIndex)) return res.sendFile(clientDistIndex);
  res.send(`<!DOCTYPE html><html><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Travelx CRM</title></head><body style="background:#0f172a;color:#f8fafc;font-family:sans-serif;text-align:center;padding:50px"><h1>✈️ Travelx CRM</h1><p>Loading...</p></body></html>`);
});

// ==================== AUTHENTICATION & ACCESS CONTROL ====================
// Public auth routes (/api/auth/login, /api/auth/logout, /api/auth/me) + Admin user management
const { requireAuth, requireAdmin } = registerAuthRoutes(app, {
  db,
  dbRun,
  dbAll,
  dbGet,
  syncLocalBackupFile,
  scheduleBackup
});

// Protect EVERY subsequent /api/* route behind server-side session verification
app.use('/api', (req, res, next) => {
  if (req.path.startsWith('/auth/')) return next();
  return requireAuth(req, res, next);
});

// ==================== AUTO BACKUP MANAGEMENT ENDPOINTS ====================

// Check Backup Status
app.get('/api/backup/status', (req, res) => {
  const status = getBackupStatus();
  res.json({ success: true, status });
});

// Download full database backup as JSON anytime (Admin only)
app.get('/api/backup/download', requireAdmin, async (req, res) => {
  try {
    const data = await exportAllData(db);
    res.setHeader('Content-Type', 'application/json');
    res.setHeader('Content-Disposition', `attachment; filename="travelx-crm-backup-${new Date().toISOString().slice(0, 10)}.json"`);
    res.send(JSON.stringify(data, null, 2));
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// Manually trigger immediate backup to GitHub & disk (Admin only)
app.post('/api/backup/now', requireAdmin, async (req, res) => {
  try {
    const result = await backupToGitHub(db);
    res.json({ success: true, result });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// Manually trigger immediate restore from GitHub cloud backup (Admin only)
app.post('/api/backup/restore', requireAdmin, async (req, res) => {
  try {
    const success = await restoreFromGitHub(db, dbRun, dbAll);
    const data = await exportAllData(db);
    res.json({
      success,
      message: success ? 'Database restored from GitHub successfully!' : 'Failed to restore from GitHub',
      records: {
        agents: data.agents.length,
        visits: data.marketing_visits.length,
        calls: data.telephonic_calls.length,
        queries: data.queries.length
      }
    });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// Upload and restore database from a local laptop JSON backup file (Admin only)
app.post('/api/backup/upload-restore', requireAdmin, upload.single('backupFile'), async (req, res) => {
  try {
    let data = null;
    if (req.file) {
      data = JSON.parse(req.file.buffer.toString('utf8'));
    } else if (req.body && req.body.backupData) {
      data = typeof req.body.backupData === 'string' ? JSON.parse(req.body.backupData) : req.body.backupData;
    } else if (req.body && (req.body.agents || req.body.marketing_visits)) {
      data = req.body;
    }

    if (!data || (!Array.isArray(data.agents) && !Array.isArray(data.marketing_visits))) {
      return res.status(400).json({ success: false, error: 'Invalid backup file format. Expected agents or visits array.' });
    }

    console.log(`[LaptopRestore] Restoring database from uploaded laptop file...`);
    await applyDataToDb(data, dbRun, dbAll);

    // Sync to GitHub cloud backup as well
    scheduleBackup(db);

    const counts = await exportAllData(db);
    res.json({
      success: true,
      message: `Database successfully restored from laptop file! Loaded ${counts.agents.length} agents, ${counts.marketing_visits.length} visits, ${counts.telephonic_calls.length} calls, ${counts.queries.length} queries.`,
      records: {
        agents: counts.agents.length,
        visits: counts.marketing_visits.length,
        calls: counts.telephonic_calls.length,
        queries: counts.queries.length
      }
    });
  } catch (err) {
    console.error('[LaptopRestore] Error:', err);
    res.status(500).json({ success: false, error: err.message });
  }
});

// ==================== TODAY'S FOLLOW-UPS ALERT SYSTEM ====================

app.get('/api/followups/due', async (req, res) => {
  try {
    const today = req.query.date || new Date().toISOString().split('T')[0];

    // 1. Marketing Visits Followups Due
    const visitFollowups = await dbAll(`
      SELECT 
        mv.id,
        mv.visit_date as interaction_date,
        mv.next_followup_date as due_date,
        mv.executive_name,
        mv.person_met as contact_person,
        mv.mobile,
        mv.products_pitched,
        mv.response_level,
        mv.remarks,
        'visit' as source_type,
        a.id as agent_id,
        a.company_name,
        a.name as agent_name,
        a.city as agent_city,
        a.area as agent_area,
        a.stage as agent_stage
      FROM marketing_visits mv
      JOIN agents a ON mv.agent_id = a.id
      WHERE mv.next_followup_date IS NOT NULL 
        AND mv.next_followup_date != ''
        AND mv.next_followup_date <= ?
      ORDER BY mv.next_followup_date ASC
    `, [today]);

    // 2. Telephonic Calls Followups Due
    const callFollowups = await dbAll(`
      SELECT 
        tc.id,
        tc.call_date as interaction_date,
        tc.next_followup_date as due_date,
        tc.executive_name,
        tc.services_discussed as products_pitched,
        tc.interest_level as response_level,
        tc.call_result,
        tc.remarks,
        'call' as source_type,
        a.id as agent_id,
        a.company_name,
        a.name as contact_person,
        a.mobile,
        a.city as agent_city,
        a.area as agent_area,
        a.stage as agent_stage
      FROM telephonic_calls tc
      JOIN agents a ON tc.agent_id = a.id
      WHERE tc.next_followup_date IS NOT NULL 
        AND tc.next_followup_date != ''
        AND tc.next_followup_date <= ?
      ORDER BY tc.next_followup_date ASC
    `, [today]);

    // 3. Queries / Quotation Followups Due
    const queryFollowups = await dbAll(`
      SELECT 
        q.id,
        q.query_date as interaction_date,
        q.followup_date as due_date,
        q.handling_employee as executive_name,
        q.product as products_pitched,
        q.status,
        q.query_details as remarks,
        q.quoted_amount,
        'query' as source_type,
        a.id as agent_id,
        a.company_name,
        a.name as contact_person,
        a.mobile,
        a.city as agent_city,
        a.area as agent_area,
        a.stage as agent_stage
      FROM queries q
      JOIN agents a ON q.agent_id = a.id
      WHERE q.followup_date IS NOT NULL 
        AND q.followup_date != ''
        AND q.followup_date <= ?
        AND q.status NOT IN ('Converted', 'Rejected', 'Lost')
      ORDER BY q.followup_date ASC
    `, [today]);

    const allFollowups = [
      ...visitFollowups,
      ...callFollowups,
      ...queryFollowups
    ];

    res.json({
      success: true,
      today,
      total_due: allFollowups.length,
      counts: {
        total: allFollowups.length,
        visits: visitFollowups.length,
        calls: callFollowups.length,
        queries: queryFollowups.length
      },
      followups: allFollowups
    });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});


// ==================== 1. EXCEL / CSV IMPORT & DATA MANAGEMENT ====================

// Sample Template Download
app.get('/api/agents/sample-template', (req, res) => {
  try {
    const sampleData = [
      {
        "Agent ID": "AGT-1001",
        "Company Name": "Royal Travels & Holidays",
        "Contact Person": "Gurpreet Singh",
        "Mobile": "9876543210",
        "City": "Gurdaspur",
        "Area": "Main Market",
        "Agent Type": "Retail Travel Agent",
        "Assigned Marketing Exec": "Bikramjit Singh",
        "Assigned Telephonic Exec": "Simranjit Kaur"
      },
      {
        "Agent ID": "AGT-1002",
        "Company Name": "Globe Trotter B2B",
        "Contact Person": "Rajesh Sharma",
        "Mobile": "9812345678",
        "City": "Batala",
        "Area": "Jalandhar Road",
        "Agent Type": "Flight Specialist",
        "Assigned Marketing Exec": "Bikramjit Singh",
        "Assigned Telephonic Exec": "Simranjit Kaur"
      },
      {
        "Agent ID": "AGT-1003",
        "Company Name": "Star Air Holidays",
        "Contact Person": "Harmandeep Kaur",
        "Mobile": "9898989898",
        "City": "Pathankot",
        "Area": "Dhangu Road",
        "Agent Type": "Package Specialist",
        "Assigned Marketing Exec": "Bikramjit Singh",
        "Assigned Telephonic Exec": "Simranjit Kaur"
      }
    ];
    const ws = XLSX.utils.json_to_sheet(sampleData);
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, ws, "Agents Template");
    const buf = XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' });

    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', 'attachment; filename=Travelx_Agents_Import_Template.xlsx');
    res.send(buf);
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// Helper to generate next unique Agent ID based on max existing numeric ID
async function getNextAgentId() {
  const rows = await dbAll(`SELECT id FROM agents`);
  let maxNum = 1000;
  for (const r of rows) {
    const num = parseInt((r.id || '').replace(/\D/g, ''));
    if (!isNaN(num) && num > maxNum) {
      maxNum = num;
    }
  }
  return `AGT-${maxNum + 1}`;
}

// Import Excel or CSV file
app.post('/api/agents/import', upload.single('file'), async (req, res) => {
  try {
    if (!req.file) {
      return res.status(400).json({ success: false, error: 'No file uploaded' });
    }

    const workbook = req.file.buffer
      ? XLSX.read(req.file.buffer, { type: 'buffer' })
      : XLSX.readFile(req.file.path);
    const sheetName = workbook.SheetNames[0];
    const sheetData = XLSX.utils.sheet_to_json(workbook.Sheets[sheetName]);

    let importedCount = 0;
    const allRows = await dbAll(`SELECT id FROM agents`);
    let maxNum = 1000;
    for (const r of allRows) {
      const num = parseInt((r.id || '').replace(/\D/g, ''));
      if (!isNaN(num) && num > maxNum) {
        maxNum = num;
      }
    }
    let nextIdCounter = maxNum + 1;

    for (const row of sheetData) {
      const companyName = row['Company Name'] || row['Firm Name'] || row['Agency Name'] || row['Company'] || row['company_name'] || 'Travel Agency';
      const name = row['Contact Person'] || row['Agent Name'] || row['Name'] || row['name'] || 'Contact Person';
      const mobile = String(row['Mobile'] || row['Phone'] || row['Mobile Number'] || row['mobile'] || '9800000000');
      const city = row['City'] || row['Location'] || row['city'] || 'Gurdaspur';
      const area = row['Area'] || row['area'] || 'Main Market';
      const agentType = row['Agent Type'] || row['Type'] || row['agent_type'] || 'Retail Travel Agent';
      const mktExec = row['Assigned Marketing Exec'] || row['Marketing Exec'] || row['assigned_marketing_exec'] || 'Bikramjit Singh';
      const teleExec = row['Assigned Telephonic Exec'] || row['Telephonic Exec'] || row['assigned_telephonic_exec'] || 'Simranjit Kaur';
      const agentId = row['Agent ID'] || row['ID'] || `AGT-${nextIdCounter++}`;
      const stage = row['Stage'] || row['Status'] || 'Inactive';
      const createdAt = new Date().toISOString().split('T')[0];

      await dbRun(
        `INSERT OR REPLACE INTO agents (id, name, company_name, mobile, city, area, agent_type, stage, assigned_marketing_exec, assigned_telephonic_exec, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [agentId, name, companyName, mobile, city, area, agentType, stage, mktExec, teleExec, createdAt]
      );
      importedCount++;
    }

    scheduleBackup(db);

    res.json({ success: true, count: importedCount, message: `Successfully imported ${importedCount} agents into Master Database!` });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// Clear all database agents
app.post('/api/agents/clear', requireAdmin, async (req, res) => {
  try {
    await dbRun(`DELETE FROM queries`);
    await dbRun(`DELETE FROM telephonic_calls`);
    await dbRun(`DELETE FROM marketing_visits`);
    await dbRun(`DELETE FROM agents`);
    scheduleBackup(db);
    res.json({ success: true, message: 'All database records cleared! You can now import your 700+ agents list from Excel.' });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// ==================== 2. AGENT MASTER ENDPOINTS ====================

// List agents with search, filter, and pagination
app.get('/api/agents', async (req, res) => {
  try {
    const { search, city, stage, agent_type, exec, visit_from_date, visit_to_date, visit_executive, query_active, limit = 100, offset = 0 } = req.query;

    const now = new Date();
    const lastMonthDate = new Date(now.getFullYear(), now.getMonth() - 1, 1);
    const lastMonthStart = `${lastMonthDate.getFullYear()}-${String(lastMonthDate.getMonth() + 1).padStart(2, '0')}-01`;
    const curMonthStart = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-01`;

    const mvWhere = [];
    const mvParams = [];
    if (visit_from_date) {
      mvWhere.push(`mv1.visit_date >= ?`);
      mvParams.push(visit_from_date);
    }
    if (visit_to_date) {
      mvWhere.push(`mv1.visit_date <= ?`);
      mvParams.push(visit_to_date);
    }
    if (visit_executive && visit_executive !== 'all') {
      mvWhere.push(`(mv1.executive_name = ? OR mv1.executive_name LIKE ?)`);
      mvParams.push(visit_executive, `%${visit_executive}%`);
    }

    const mvJoinClause = mvWhere.length > 0
      ? `LEFT JOIN (
          SELECT agent_id, MAX(visit_date) as visit_date
          FROM marketing_visits mv1
          WHERE ${mvWhere.join(' AND ')}
          GROUP BY agent_id
        ) mv ON a.id = mv.agent_id`
      : `LEFT JOIN marketing_visits mv ON a.id = mv.agent_id`;

    let query = `
      SELECT a.*,
             COUNT(DISTINCT q.id) as total_queries,
             COUNT(DISTINCT CASE WHEN q.status = 'Converted' THEN q.id END) as total_bookings,
             COALESCE(SUM(CASE WHEN q.status = 'Converted' THEN q.booking_value ELSE 0 END), 0) as total_business_value,
             COUNT(DISTINCT CASE WHEN q.query_date >= ? THEN q.id END) as recent_queries_count,
             COUNT(DISTINCT CASE WHEN q.query_date >= ? AND q.status = 'Converted' THEN q.id END) as recent_bookings_count,
             MAX(CASE WHEN q.query_date >= ? THEN 1 ELSE 0 END) as is_query_active,
             MAX(mv.visit_date) as last_visit_date,
             lv.latest_visit_date as all_time_visit_date,
             lv.latest_visit_executive as last_visit_executive,
             lv.latest_visit_person_met as last_visit_person_met,
             lv.latest_visit_response as last_visit_response,
             lv.latest_visit_remarks as last_visit_remarks,
             MAX(tc.call_date) as last_call_date,
             MAX(q.query_date) as last_query_date,
             MAX(CASE WHEN q.status = 'Converted' THEN q.booking_date END) as last_booking_date,
             lq.latest_query_id,
             lq.latest_query_product,
             lq.latest_query_date,
             lq.latest_query_details,
             lq.latest_query_status,
             lq.latest_quoted_amount,
             lq.latest_booking_ref,
             lq.latest_rejection_reason
      FROM agents a
      ${mvJoinClause}
      LEFT JOIN telephonic_calls tc ON a.id = tc.agent_id
      LEFT JOIN queries q ON a.id = q.agent_id
      LEFT JOIN (
        SELECT q1.agent_id,
               q1.id as latest_query_id,
               q1.product as latest_query_product,
               q1.query_date as latest_query_date,
               q1.query_details as latest_query_details,
               q1.status as latest_query_status,
               q1.quoted_amount as latest_quoted_amount,
               q1.booking_ref_no as latest_booking_ref,
               q1.rejection_reason as latest_rejection_reason
        FROM queries q1
        JOIN (
          SELECT agent_id, MAX(query_date) as max_date, MAX(id) as max_id
          FROM queries
          GROUP BY agent_id
        ) qmax ON q1.agent_id = qmax.agent_id AND q1.query_date = qmax.max_date AND q1.id = qmax.max_id
      ) lq ON a.id = lq.agent_id
      LEFT JOIN (
        SELECT v1.agent_id,
               v1.id as latest_visit_id,
               v1.visit_date as latest_visit_date,
               v1.executive_name as latest_visit_executive,
               v1.person_met as latest_visit_person_met,
               v1.response_level as latest_visit_response,
               v1.remarks as latest_visit_remarks
        FROM marketing_visits v1
        JOIN (
          SELECT agent_id, MAX(visit_date) as max_date, MAX(id) as max_id
          FROM marketing_visits
          WHERE id NOT IN (SELECT id FROM deleted_entities WHERE entity_type = 'visit')
          GROUP BY agent_id
        ) vmax ON v1.agent_id = vmax.agent_id AND v1.visit_date = vmax.max_date AND v1.id = vmax.max_id
      ) lv ON a.id = lv.agent_id
      WHERE 1=1
        AND a.id NOT IN (SELECT id FROM deleted_entities WHERE entity_type = 'agent')
    `;
    const params = [lastMonthStart, lastMonthStart, lastMonthStart, ...mvParams];

    if (search) {
      query += ` AND (a.name LIKE ? OR a.company_name LIKE ? OR a.mobile LIKE ? OR a.id LIKE ?)`;
      const s = `%${search}%`;
      params.push(s, s, s, s);
    }

    if (city) {
      query += ` AND (TRIM(LOWER(a.city)) = TRIM(LOWER(?)))`;
      params.push(city);
    }

    const { location } = req.query;
    if (location) {
      query += ` AND (a.city LIKE ? OR a.area LIKE ?)`;
      const loc = `%${location}%`;
      params.push(loc, loc);
    }

    if (stage) {
      if (stage === 'Visited') {
        query += ` AND (a.stage = 'Visited' AND a.id IN (SELECT DISTINCT agent_id FROM marketing_visits))`;
      } else if (stage === 'Inactive') {
        query += ` AND (a.stage = 'Inactive' OR (a.id NOT IN (SELECT DISTINCT agent_id FROM marketing_visits) AND a.id NOT IN (SELECT DISTINCT agent_id FROM queries)))`;
      } else if (stage === 'ActiveQuery' || stage === 'Active') {
        query += ` AND (a.id IN (SELECT DISTINCT agent_id FROM queries WHERE query_date >= ?))`;
        params.push(lastMonthStart);
      } else {
        query += ` AND a.stage = ?`;
        params.push(stage);
      }
    }

    if (query_active === '1' || query_active === 'true') {
      query += ` AND (a.id IN (SELECT DISTINCT agent_id FROM queries WHERE query_date >= ?))`;
      params.push(lastMonthStart);
    }

    if (agent_type) {
      query += ` AND a.agent_type = ?`;
      params.push(agent_type);
    }

    if (exec) {
      query += ` AND (a.assigned_marketing_exec = ? OR a.assigned_telephonic_exec = ?)`;
      params.push(exec, exec);
    }

    query += ` GROUP BY a.id ORDER BY a.id ASC LIMIT ? OFFSET ?`;
    params.push(parseInt(limit), parseInt(offset));

    const agents = await dbAll(query, params);

    // Get total count for pagination
    let countQuery = `SELECT COUNT(*) as total FROM agents WHERE 1=1 AND id NOT IN (SELECT id FROM deleted_entities WHERE entity_type = 'agent')`;
    const countParams = [];
    if (search) {
      countQuery += ` AND (name LIKE ? OR company_name LIKE ? OR mobile LIKE ? OR id LIKE ?)`;
      const s = `%${search}%`;
      countParams.push(s, s, s, s);
    }
    if (city) {
      countQuery += ` AND (city = ? OR area = ?)`;
      countParams.push(city, city);
    }
    if (location) {
      countQuery += ` AND (city LIKE ? OR area LIKE ?)`;
      const loc = `%${location}%`;
      countParams.push(loc, loc);
    }
    if (stage) {
      if (stage === 'Visited') {
        countQuery += ` AND (stage = 'Visited' AND id IN (SELECT DISTINCT agent_id FROM marketing_visits))`;
      } else if (stage === 'Inactive') {
        countQuery += ` AND (stage = 'Inactive' OR (id NOT IN (SELECT DISTINCT agent_id FROM marketing_visits) AND id NOT IN (SELECT DISTINCT agent_id FROM queries)))`;
      } else if (stage === 'ActiveQuery' || stage === 'Active') {
        countQuery += ` AND (id IN (SELECT DISTINCT agent_id FROM queries WHERE query_date >= ?))`;
        countParams.push(lastMonthStart);
      } else {
        countQuery += ` AND stage = ?`;
        countParams.push(stage);
      }
    }
    if (query_active === '1' || query_active === 'true') {
      countQuery += ` AND (id IN (SELECT DISTINCT agent_id FROM queries WHERE query_date >= ?))`;
      countParams.push(lastMonthStart);
    }

    const { total } = await dbGet(countQuery, countParams);

    const enrichedAgents = agents.map(ag => {
      const isQueryActive = Boolean(ag.is_query_active || (ag.recent_queries_count > 0));
      let queryMonthLabel = null;
      if (ag.latest_query_date) {
        if (ag.latest_query_date >= curMonthStart) {
          queryMonthLabel = 'This Month';
        } else if (ag.latest_query_date >= lastMonthStart) {
          queryMonthLabel = 'Last Month';
        }
      }
      return {
        ...ag,
        last_visit_date: ag.last_visit_date || null,
        all_time_visit_date: ag.all_time_visit_date || ag.last_visit_date || null,
        last_visit_executive: ag.last_visit_executive || ag.assigned_marketing_exec || null,
        last_visit_person_met: ag.last_visit_person_met || null,
        last_visit_response: ag.last_visit_response || null,
        last_visit_remarks: ag.last_visit_remarks || null,
        is_query_active: isQueryActive,
        recent_queries_count: ag.recent_queries_count || 0,
        recent_bookings_count: ag.recent_bookings_count || 0,
        query_month_label: queryMonthLabel,
        active_badge: isQueryActive ? `Active (${queryMonthLabel || 'Recent'} Query)` : null
      };
    });

    res.json({ success: true, agents: enrichedAgents, total });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// Endpoint to fetch dynamic distinct cities and areas from imported agents DB
app.get('/api/agents/locations', async (req, res) => {
  try {
    const rawCities = await dbAll(`SELECT DISTINCT TRIM(city) as city FROM agents WHERE city IS NOT NULL AND city != '' ORDER BY city ASC`);
    const rawAreas = await dbAll(`SELECT DISTINCT area FROM agents WHERE area IS NOT NULL AND area != '' ORDER BY area ASC`);

    function toTitleCase(str) {
      if (!str) return '';
      return str.trim().replace(/\s+/g, ' ').split(' ').map(w => w.charAt(0).toUpperCase() + w.slice(1).toLowerCase()).join(' ');
    }

    // Deduplicate cities: use Map keyed on lowercase to ensure no case-duplicates
    const citiesMap = new Map();
    rawCities.forEach(c => {
      const clean = toTitleCase(c.city);
      if (clean) {
        const key = clean.toLowerCase();
        if (!citiesMap.has(key)) citiesMap.set(key, clean);
      }
    });

    const areasSet = new Set();
    rawAreas.forEach(a => {
      const clean = toTitleCase(a.area);
      if (clean) areasSet.add(clean);
    });

    res.json({
      success: true,
      cities: Array.from(citiesMap.values()).sort((a, b) => a.localeCompare(b)),
      areas: Array.from(areasSet).sort((a, b) => a.localeCompare(b))
    });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// Get 360 Agent Profile Details
app.get('/api/agents/:id', async (req, res) => {
  try {
    const agent = await dbGet(`SELECT * FROM agents WHERE id = ?`, [req.params.id]);
    if (!agent) {
      return res.status(404).json({ success: false, error: 'Agent not found' });
    }

    const visits = await dbAll(`SELECT * FROM marketing_visits WHERE agent_id = ? ORDER BY visit_date DESC`, [agent.id]);
    const calls = await dbAll(`SELECT * FROM telephonic_calls WHERE agent_id = ? ORDER BY call_date DESC`, [agent.id]);
    const queries = await dbAll(`SELECT * FROM queries WHERE agent_id = ? ORDER BY query_date DESC`, [agent.id]);
    const bookings = queries.filter(q => q.status === 'Converted');

    const totalBusinessValue = bookings.reduce((sum, b) => sum + (b.booking_value || 0), 0);

    res.json({
      success: true,
      agent: {
        ...agent,
        visits,
        calls,
        queries,
        bookings,
        total_queries: queries.length,
        total_bookings: bookings.length,
        total_business_value: totalBusinessValue
      }
    });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// Create new Agent
app.post('/api/agents', async (req, res) => {
  try {
    const { name, company_name, mobile, city, area, agent_type, assigned_marketing_exec, assigned_telephonic_exec } = req.body;

    const nextId = await getNextAgentId();
    const createdAt = new Date().toISOString().split('T')[0];

    await dbRun(
      `INSERT INTO agents (id, name, company_name, mobile, city, area, agent_type, stage, assigned_marketing_exec, assigned_telephonic_exec, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, 'Inactive', ?, ?, ?)`,
      [nextId, name, company_name, mobile, city, area, agent_type, assigned_marketing_exec || 'Bikramjit Singh', assigned_telephonic_exec || 'Simranjit Kaur', createdAt]
    );

    scheduleBackup(db);

    res.json({ success: true, message: 'Agent created successfully', agent_id: nextId });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// Update Agent details
app.put('/api/agents/:id', async (req, res) => {
  try {
    const { name, company_name, mobile, city, area, agent_type, assigned_marketing_exec, assigned_telephonic_exec } = req.body;
    const agentId = req.params.id;

    await dbRun(
      `UPDATE agents
       SET name = ?, company_name = ?, mobile = ?, city = ?, area = ?, agent_type = ?,
           assigned_marketing_exec = COALESCE(?, assigned_marketing_exec),
           assigned_telephonic_exec = COALESCE(?, assigned_telephonic_exec)
       WHERE id = ?`,
      [name, company_name, mobile, city, area, agent_type, assigned_marketing_exec, assigned_telephonic_exec, agentId]
    );

    scheduleBackup(db);

    res.json({ success: true, message: 'Agent details updated successfully' });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// Update Agent Stage Directly (Active / Inactive / Closed / Dormant)
app.put('/api/agents/:id/stage', async (req, res) => {
  try {
    const { stage } = req.body;
    const agentId = req.params.id;
    if (!stage) {
      return res.status(400).json({ success: false, error: 'Stage is required' });
    }
    await dbRun(`UPDATE agents SET stage = ? WHERE id = ?`, [stage, agentId]);
    scheduleBackup(db);
    res.json({ success: true, message: `Agent stage updated to ${stage}` });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// Delete Agent
app.delete('/api/agents/:id', async (req, res) => {
  try {
    const rawId = req.params.id;
    const cleanId = String(rawId || '').trim();
    if (!cleanId) {
      return res.status(400).json({ success: false, error: 'Agent ID is required' });
    }

    // Permanently record tombstone so this agent can NEVER resurrect from any backup or restart
    await dbRun(`INSERT OR REPLACE INTO deleted_entities (id, entity_type, deleted_at) VALUES (?, 'agent', CURRENT_TIMESTAMP)`, [cleanId]);
    if (rawId && rawId !== cleanId) {
      await dbRun(`INSERT OR REPLACE INTO deleted_entities (id, entity_type, deleted_at) VALUES (?, 'agent', CURRENT_TIMESTAMP)`, [rawId]);
    }

    await dbRun(`DELETE FROM queries WHERE agent_id = ? OR agent_id = ?`, [cleanId, rawId]);
    await dbRun(`DELETE FROM telephonic_calls WHERE agent_id = ? OR agent_id = ?`, [cleanId, rawId]);
    await dbRun(`DELETE FROM marketing_visits WHERE agent_id = ? OR agent_id = ?`, [cleanId, rawId]);
    await dbRun(`DELETE FROM agents WHERE id = ? OR id = ?`, [cleanId, rawId]);

    // Immediately persist clean state to local liveBackup.json file so restarts cannot resurrect it
    if (typeof syncLocalBackupFile === 'function') {
      await syncLocalBackupFile(db);
    }

    scheduleBackup(db, { allowFewer: true });

    res.json({ success: true, message: 'Agent deleted successfully', deletedId: cleanId });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// ==================== 2. STAGE 1 - MARKETING VISITS ====================

app.get('/api/visits', async (req, res) => {
  try {
    const { executive, city, date, from_date, to_date } = req.query;
    let query = `
      SELECT mv.*, a.name as agent_name, a.company_name, a.city as agent_city, a.area as agent_area, a.mobile as agent_mobile
      FROM marketing_visits mv
      JOIN agents a ON mv.agent_id = a.id
      WHERE 1=1
        AND mv.id NOT IN (SELECT id FROM deleted_entities WHERE entity_type = 'visit')
        AND mv.agent_id NOT IN (SELECT id FROM deleted_entities WHERE entity_type = 'agent')
        AND a.id NOT IN (SELECT id FROM deleted_entities WHERE entity_type = 'agent')
    `;
    const params = [];

    if (executive) {
      query += ` AND mv.executive_name = ?`;
      params.push(executive);
    }
    if (city) {
      query += ` AND a.city = ?`;
      params.push(city);
    }
    if (date) {
      query += ` AND mv.visit_date = ?`;
      params.push(date);
    }
    if (from_date) {
      query += ` AND mv.visit_date >= ?`;
      params.push(from_date);
    }
    if (to_date) {
      query += ` AND mv.visit_date <= ?`;
      params.push(to_date);
    }

    query += ` ORDER BY mv.visit_date DESC, mv.id DESC LIMIT 5000`;

    const visits = await dbAll(query, params);
    res.json({ success: true, visits });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// Visited Agents Queue for Telephonic Follow-up (Bikramjit Field Visits Queue for Simranjit Next-Day Feedback)
app.get('/api/visits/pending-followup', async (req, res) => {
  try {
    const now = new Date();
    const lastMonthDate = new Date(now.getFullYear(), now.getMonth() - 1, 1);
    const lastMonthStart = `${lastMonthDate.getFullYear()}-${String(lastMonthDate.getMonth() + 1).padStart(2, '0')}-01`;
    const curMonthStart = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-01`;

    const visits = await dbAll(`
      SELECT 
        mv.id as visit_id,
        mv.visit_date,
        mv.executive_name as visited_by,
        mv.person_met,
        mv.mobile as contact_mobile,
        mv.products_pitched,
        mv.response_level,
        mv.remarks as visit_remarks,
        mv.gps_latitude,
        mv.gps_longitude,
        a.id as agent_id,
        a.company_name,
        a.city as agent_city,
        a.area as agent_area,
        lq.latest_query_id,
        lq.latest_query_product,
        lq.latest_query_date,
        lq.latest_query_details,
        lq.latest_query_status,
        lq.latest_quoted_amount,
        (CASE WHEN lq.latest_query_date >= ? THEN 1 ELSE 0 END) as is_query_active
      FROM marketing_visits mv
      JOIN agents a ON mv.agent_id = a.id
      LEFT JOIN (
        SELECT q1.agent_id,
               q1.id as latest_query_id,
               q1.product as latest_query_product,
               q1.query_date as latest_query_date,
               q1.query_details as latest_query_details,
               q1.status as latest_query_status,
               q1.quoted_amount as latest_quoted_amount
        FROM queries q1
        JOIN (
          SELECT agent_id, MAX(query_date) as max_date, MAX(id) as max_id
          FROM queries
          GROUP BY agent_id
        ) qmax ON q1.agent_id = qmax.agent_id AND q1.query_date = qmax.max_date AND q1.id = qmax.max_id
      ) lq ON a.id = lq.agent_id
      WHERE mv.id NOT IN (SELECT id FROM deleted_entities WHERE entity_type = 'visit')
        AND mv.agent_id NOT IN (SELECT id FROM deleted_entities WHERE entity_type = 'agent')
        AND a.id NOT IN (SELECT id FROM deleted_entities WHERE entity_type = 'agent')
      ORDER BY mv.visit_date DESC, mv.id DESC
      LIMIT 5000
    `, [lastMonthStart]);

    const calls = await dbAll(`SELECT * FROM telephonic_calls WHERE id NOT IN (SELECT id FROM deleted_entities WHERE entity_type = 'call') AND agent_id NOT IN (SELECT id FROM deleted_entities WHERE entity_type = 'agent') ORDER BY call_date DESC, id DESC`);

    const queue = visits.map(v => {
      const call = calls.find(c => c.visit_id === v.visit_id) 
                || calls.find(c => c.agent_id === v.agent_id && c.call_date >= v.visit_date);
      let queryMonthLabel = null;
      if (v.latest_query_date) {
        if (v.latest_query_date >= curMonthStart) queryMonthLabel = 'This Month';
        else if (v.latest_query_date >= lastMonthStart) queryMonthLabel = 'Last Month';
      }
      return {
        ...v,
        is_query_active: Boolean(v.is_query_active),
        query_month_label: queryMonthLabel,
        call_id: call ? call.id : null,
        call_date: call ? call.call_date : null,
        call_executive: call ? call.executive_name : null,
        call_result: call ? call.call_result : null,
        call_feedback: call ? call.remarks : null,
        agent_requirement: call ? call.agent_requirement : null,
        payment_terms: call ? call.payment_terms : null,
        services_discussed: call ? call.services_discussed : null,
        is_connected: call ? call.is_connected : null,
        next_followup_date: call ? call.next_followup_date : null
      };
    });

    res.json({ success: true, queue });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// Territory Location Coverage & Agent Visit Status (Bikramjit Visited vs Unvisited Breakdown for Simranjit)
app.get('/api/location-coverage', async (req, res) => {
  try {
    const { city, filter } = req.query;
    
    const citiesRaw = await dbAll(`SELECT DISTINCT TRIM(city) as city FROM agents WHERE city IS NOT NULL AND city != '' ORDER BY city ASC`);
    // Deduplicate by lowercase key so casing variants don't produce duplicate entries
    const citiesDeduped = new Map();
    citiesRaw.forEach(c => {
      const key = c.city.trim().toLowerCase();
      if (!citiesDeduped.has(key)) citiesDeduped.set(key, c.city.trim());
    });
    const citiesList = Array.from(citiesDeduped.values()).sort((a, b) => a.localeCompare(b));

    const selectedCity = city || citiesList[0] || 'Gurdaspur';

    let sql = `
      SELECT 
        a.id as agent_id,
        a.company_name,
        a.name as contact_person,
        a.mobile,
        a.city,
        a.area,
        a.agent_type,
        a.stage,
        mv.id as visit_id,
        mv.visit_date,
        mv.person_met,
        mv.products_pitched,
        mv.response_level,
        mv.remarks as visit_remarks,
        tc.id as call_id,
        tc.call_date,
        tc.call_result,
        tc.remarks as call_remarks
      FROM agents a
      LEFT JOIN (
        SELECT mv1.* FROM marketing_visits mv1
        INNER JOIN (
          SELECT agent_id, MAX(id) as max_id FROM marketing_visits GROUP BY agent_id
        ) mv2 ON mv1.id = mv2.max_id
      ) mv ON a.id = mv.agent_id
      LEFT JOIN (
        SELECT tc1.* FROM telephonic_calls tc1
        INNER JOIN (
          SELECT agent_id, MAX(id) as max_id FROM telephonic_calls GROUP BY agent_id
        ) tc2 ON tc1.id = tc2.max_id
      ) tc ON a.id = tc.agent_id
      WHERE a.city = ?
    `;

    const params = [selectedCity];

    if (filter === 'visited') {
      sql += ` AND mv.id IS NOT NULL`;
    } else if (filter === 'unvisited') {
      sql += ` AND mv.id IS NULL`;
    }

    sql += ` ORDER BY mv.id DESC, a.company_name ASC`;

    const agentsList = await dbAll(sql, params);

    const stats = await dbGet(`
      SELECT 
        COUNT(DISTINCT a.id) as total_agents,
        COUNT(DISTINCT mv.agent_id) as visited_agents,
        (COUNT(DISTINCT a.id) - COUNT(DISTINCT mv.agent_id)) as unvisited_agents
      FROM agents a
      LEFT JOIN marketing_visits mv ON a.id = mv.agent_id
      WHERE a.city = ?
    `, [selectedCity]);

    res.json({
      success: true,
      selectedCity,
      cities: citiesList,
      stats: stats || { total_agents: 0, visited_agents: 0, unvisited_agents: 0 },
      agents: agentsList
    });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

app.post('/api/visits', async (req, res) => {
  try {
    const { visit_date, agent_id, executive_name, person_met, mobile, is_new_agent, products_pitched, response_level, remarks, next_followup_date, location, gps_latitude, gps_longitude, gps_address } = req.body;

    const effectiveVisitDate = (visit_date && String(visit_date).trim()) || new Date().toISOString().split('T')[0];
    const pitchedJson = Array.isArray(products_pitched) ? JSON.stringify(products_pitched) : (products_pitched || '[]');

    const result = await dbRun(
      `INSERT INTO marketing_visits (visit_date, agent_id, executive_name, person_met, mobile, is_new_agent, products_pitched, response_level, remarks, next_followup_date, location, gps_latitude, gps_longitude, gps_address)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [effectiveVisitDate, agent_id, executive_name || 'Bikramjit Singh', person_met || '', mobile || '', is_new_agent ? 1 : 0, pitchedJson, response_level || 'Good / Interested', remarks || '', next_followup_date || null, location || '', gps_latitude || null, gps_longitude || null, gps_address || null]
    );

    // Update agent stage
    await refreshAgentStage(agent_id);

    // Auto-backup to GitHub so data survives redeploys
    scheduleBackup(db);

    res.json({ success: true, id: result.lastID, message: 'Marketing visit logged successfully with GPS verification' });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// Delete Marketing Visit
app.delete('/api/visits/:id', async (req, res) => {
  try {
    const rawId = req.params.id;
    const cleanId = String(rawId || '').trim();
    const visit = await dbGet(`SELECT agent_id FROM marketing_visits WHERE id = ?`, [cleanId]);
    await dbRun(`INSERT OR REPLACE INTO deleted_entities (id, entity_type, deleted_at) VALUES (?, 'visit', CURRENT_TIMESTAMP)`, [cleanId]);
    await dbRun(`UPDATE telephonic_calls SET visit_id = NULL WHERE visit_id = ?`, [cleanId]);
    await dbRun(`DELETE FROM marketing_visits WHERE id = ?`, [cleanId]);
    if (visit) {
      await refreshAgentStage(visit.agent_id);
    }
    if (typeof syncLocalBackupFile === 'function') {
      await syncLocalBackupFile(db);
    }
    scheduleBackup(db, { allowFewer: true });
    res.json({ success: true, message: 'Marketing visit log deleted successfully', deletedId: cleanId });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// ==================== FIELD TRIP & CONVEYANCE TRACKING ROUTES ====================

app.get('/api/field-trips', async (req, res) => {
  try {
    const { executive, date } = req.query;
    let query = `SELECT * FROM field_trips WHERE 1=1`;
    const params = [];
    if (executive) {
      query += ` AND executive_name = ?`;
      params.push(executive);
    }
    if (date) {
      query += ` AND trip_date = ?`;
      params.push(date);
    }
    query += ` ORDER BY trip_date DESC, id DESC LIMIT 100`;

    const trips = await dbAll(query, params);
    res.json({ success: true, trips });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

function cleanLocationList(rawStr) {
  if (!rawStr) return [];
  const parts = rawStr.split('||').map(s => s.trim()).filter(Boolean);
  const seen = new Set();
  const result = [];
  for (const item of parts) {
    const key = item.toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      result.push(item);
    }
  }
  return result;
}

function cleanAreaList(rawStr, cities = []) {
  if (!rawStr) return [];
  const citySet = new Set(cities.map(c => c.toLowerCase()));
  const parts = rawStr.split('||').map(s => s.trim()).filter(Boolean);
  const seen = new Set();
  const result = [];
  for (const item of parts) {
    const key = item.toLowerCase();
    if (citySet.has(key) || key === 'main market' || key === 'gurdaspur' || key === 'gsp') continue;
    if (!seen.has(key)) {
      seen.add(key);
      result.push(item);
    }
  }
  return result;
}

async function getVisitsSummaryMap() {
  const visitsQuery = `
    SELECT 
      v.visit_date,
      v.executive_name,
      COUNT(v.id) as visit_count,
      GROUP_CONCAT(COALESCE(NULLIF(a.city, ''), NULLIF(v.location, ''), a.area), '||') as raw_cities,
      GROUP_CONCAT(COALESCE(NULLIF(a.area, ''), NULLIF(a.city, ''), v.location), '||') as raw_areas,
      GROUP_CONCAT(COALESCE(NULLIF(a.company_name, ''), a.name), '||') as raw_agencies
    FROM marketing_visits v
    LEFT JOIN agents a ON v.agent_id = a.id
    WHERE v.id NOT IN (SELECT id FROM deleted_entities WHERE entity_type = 'visit')
    GROUP BY v.visit_date, v.executive_name
  `;
  const allVisits = await dbAll(visitsQuery);
  const visitsMap = new Map();
  for (const v of allVisits) {
    const fullKey = `${v.visit_date}_${(v.executive_name || '').toLowerCase().trim()}`;
    visitsMap.set(fullKey, v);
    if (!visitsMap.has(v.visit_date)) {
      visitsMap.set(v.visit_date, v);
    }
  }
  return { allVisits, visitsMap };
}

function matchVisitData(tripDate, tripExecName, allVisits, visitsMap) {
  const execStr = (tripExecName || '').toLowerCase().trim();
  let match = visitsMap.get(`${tripDate}_${execStr}`);
  if (!match) {
    for (const v of allVisits) {
      if (v.visit_date === tripDate) {
        const vExec = (v.executive_name || '').toLowerCase().trim();
        if (
          execStr === vExec ||
          execStr.includes(vExec) ||
          vExec.includes(execStr) ||
          (execStr.includes('bikram') && vExec.includes('bikram'))
        ) {
          match = v;
          break;
        }
      }
    }
  }
  if (!match) {
    match = visitsMap.get(tripDate);
  }
  return match;
}

app.get('/api/field-trips/report', async (req, res) => {
  try {
    const { month, executive } = req.query;
    let query = `
      SELECT 
        trip_date,
        executive_name,
        MIN(start_meter_reading) as day_start_km,
        MAX(end_meter_reading) as day_end_km,
        MAX(rate_per_km) as rate_per_km,
        COUNT(id) as total_trips
      FROM field_trips
      WHERE (status = 'Completed' OR end_meter_reading IS NOT NULL)
    `;
    const params = [];
    if (month && month !== 'all') {
      query += ` AND trip_date LIKE ?`;
      params.push(`${month}%`);
    }
    if (executive && executive !== 'all') {
      query += ` AND executive_name = ?`;
      params.push(executive);
    }
    query += `
      GROUP BY trip_date, executive_name
      ORDER BY trip_date DESC
    `;

    const [rawReport, { allVisits, visitsMap }] = await Promise.all([
      dbAll(query, params),
      getVisitsSummaryMap()
    ]);

    const report = rawReport.map(r => {
      const start = parseFloat(r.day_start_km || 0);
      const end = parseFloat(r.day_end_km || 0);
      const rate = parseFloat(r.rate_per_km || 3.0);
      const totalKm = Math.max(0, end - start);
      const totalConveyance = Math.round(totalKm * rate);

      const visitMatch = matchVisitData(r.trip_date, r.executive_name, allVisits, visitsMap);
      const cities = visitMatch ? cleanLocationList(visitMatch.raw_cities) : [];
      const areas = visitMatch ? cleanAreaList(visitMatch.raw_areas, cities) : [];
      const agencies = visitMatch ? cleanLocationList(visitMatch.raw_agencies) : [];
      const visitCount = visitMatch ? visitMatch.visit_count : 0;

      return {
        ...r,
        total_day_km: totalKm,
        total_day_conveyance: totalConveyance,
        visit_count: visitCount,
        visited_cities: cities,
        visited_areas: areas,
        visited_agencies: agencies,
        visited_summary: visitCount > 0 ? `${visitCount} Visits: ${cities.join(', ')}` : 'No visits logged (Direct/Travel)',
        is_verified: visitCount > 0
      };
    });

    res.json({ success: true, report });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

app.post('/api/field-trips/start', async (req, res) => {
  try {
    const { trip_date, executive_name, start_meter_reading, start_location, rate_per_km, remarks } = req.body;
    const nowTime = new Date().toLocaleTimeString('en-US', { hour: '2-digit', minute: '2-digit' });
    const createdAt = new Date().toISOString();

    const result = await dbRun(
      `INSERT INTO field_trips (trip_date, executive_name, start_meter_reading, start_time, start_location, rate_per_km, status, remarks, created_at)
       VALUES (?, ?, ?, ?, ?, ?, 'Ongoing', ?, ?)`,
      [trip_date || new Date().toISOString().split('T')[0], executive_name || 'Bikramjit Singh', parseFloat(start_meter_reading), nowTime, start_location || 'Office Departure', parseFloat(rate_per_km || 3.0), remarks || '', createdAt]
    );

    if (typeof syncLocalBackupFile === 'function') {
      await syncLocalBackupFile(db);
    }
    scheduleBackup(db);

    res.json({ success: true, id: result.lastID, message: '🏍️ Field trip started successfully! Start Meter Reading logged.' });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

app.post('/api/field-trips/direct', async (req, res) => {
  try {
    const { trip_date, executive_name, start_meter_reading, end_meter_reading, rate_per_km, remarks, start_location, end_location } = req.body;
    const startKM = parseFloat(start_meter_reading || 0);
    const endKM = parseFloat(end_meter_reading || 0);
    const rate = parseFloat(rate_per_km || 3.0);
    const totalKM = Math.max(0, endKM - startKM);
    const conveyance = Math.round(totalKM * rate);
    const nowTime = new Date().toLocaleTimeString('en-US', { hour: '2-digit', minute: '2-digit' });
    const createdAt = new Date().toISOString();

    const result = await dbRun(
      `INSERT INTO field_trips (trip_date, executive_name, start_meter_reading, end_meter_reading, start_time, end_time, start_location, end_location, total_km, rate_per_km, conveyance_amount, status, remarks, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'Completed', ?, ?)`,
      [
        trip_date || new Date().toISOString().split('T')[0],
        executive_name || 'Bikramjit Singh',
        startKM,
        endKM,
        nowTime,
        nowTime,
        start_location || 'Office Departure',
        end_location || 'Office Return',
        totalKM,
        rate,
        conveyance,
        remarks || '',
        createdAt
      ]
    );

    if (typeof syncLocalBackupFile === 'function') {
      await syncLocalBackupFile(db);
    }
    scheduleBackup(db);

    res.json({
      success: true,
      id: result.lastID,
      total_km: totalKM,
      conveyance_amount: conveyance,
      message: `🏍️ Conveyance trip saved successfully! ${totalKM} KM – ₹${conveyance}`
    });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

app.post('/api/field-trips/end/:id', async (req, res) => {
  try {
    const tripId = req.params.id;
    const { end_meter_reading, end_location, remarks } = req.body;
    const trip = await dbGet(`SELECT * FROM field_trips WHERE id = ?`, [tripId]);

    if (!trip) {
      return res.status(404).json({ success: false, error: 'Trip record not found' });
    }

    const startKM = parseFloat(trip.start_meter_reading);
    const endKM = parseFloat(end_meter_reading);
    const totalKM = Math.max(0, endKM - startKM);
    const rate = parseFloat(trip.rate_per_km || 3.0);
    const conveyance = Math.round(totalKM * rate);
    const nowTime = new Date().toLocaleTimeString('en-US', { hour: '2-digit', minute: '2-digit' });

    await dbRun(
      `UPDATE field_trips
       SET end_meter_reading = ?, end_time = ?, end_location = ?, total_km = ?, conveyance_amount = ?, status = 'Completed', remarks = COALESCE(NULLIF(?, ''), remarks)
       WHERE id = ?`,
      [endKM, nowTime, end_location || 'Office Return', totalKM, conveyance, remarks || '', tripId]
    );

    if (typeof syncLocalBackupFile === 'function') {
      await syncLocalBackupFile(db);
    }
    scheduleBackup(db);

    res.json({
      success: true,
      total_km: totalKM,
      conveyance_amount: conveyance,
      message: `🏁 Trip ended! Total distance: ${totalKM} KM. Conveyance Allowance: ₹${conveyance}`
    });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

app.delete('/api/field-trips/clear-all', requireAdmin, async (req, res) => {
  try {
    await dbRun(`DELETE FROM field_trips`);
    if (typeof syncLocalBackupFile === 'function') {
      await syncLocalBackupFile(db);
    }
    scheduleBackup(db, { allowFewer: true });
    res.json({ success: true, message: 'All conveyance trip logs cleared successfully' });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

app.put('/api/field-trips/:id', async (req, res) => {
  try {
    const { start_meter_reading, end_meter_reading, rate_per_km, remarks } = req.body;
    const startKM = parseFloat(start_meter_reading || 0);
    const endKM = parseFloat(end_meter_reading || 0);
    const rate = parseFloat(rate_per_km || 3.0);
    const totalKM = Math.max(0, endKM - startKM);
    const conveyance = Math.round(totalKM * rate);

    await dbRun(
      `UPDATE field_trips
       SET start_meter_reading = ?, end_meter_reading = ?, total_km = ?, rate_per_km = ?, conveyance_amount = ?, remarks = COALESCE(NULLIF(?, ''), remarks)
       WHERE id = ?`,
      [startKM, endKM, totalKM, rate, conveyance, remarks || '', req.params.id]
    );

    if (typeof syncLocalBackupFile === 'function') {
      await syncLocalBackupFile(db);
    }
    scheduleBackup(db);

    res.json({ success: true, message: 'Conveyance trip log updated successfully', total_km: totalKM, conveyance_amount: conveyance });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

app.delete('/api/field-trips/:id', requireAdmin, async (req, res) => {
  try {
    const rawId = req.params.id;
    const cleanId = String(rawId || '').trim();
    await dbRun(`INSERT OR REPLACE INTO deleted_entities (id, entity_type, deleted_at) VALUES (?, 'field_trip', CURRENT_TIMESTAMP)`, [cleanId]);
    await dbRun(`DELETE FROM field_trips WHERE id = ?`, [cleanId]);
    if (typeof syncLocalBackupFile === 'function') {
      await syncLocalBackupFile(db);
    }
    scheduleBackup(db, { allowFewer: true });
    res.json({ success: true, message: 'Trip log deleted successfully', deletedId: cleanId });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// ==================== 3. STAGE 2 - TELEPHONIC FOLLOW-UPS ====================

app.get('/api/calls', async (req, res) => {
  try {
    const { executive, date, from_date, to_date, result: callResult } = req.query;
    let query = `
      SELECT tc.*, a.name as agent_name, a.company_name, a.mobile as agent_mobile, a.city as agent_city, mv.visit_date as last_visit_date
      FROM telephonic_calls tc
      JOIN agents a ON tc.agent_id = a.id
      LEFT JOIN marketing_visits mv ON tc.visit_id = mv.id
      WHERE 1=1
        AND tc.id NOT IN (SELECT id FROM deleted_entities WHERE entity_type = 'call')
        AND tc.agent_id NOT IN (SELECT id FROM deleted_entities WHERE entity_type = 'agent')
        AND a.id NOT IN (SELECT id FROM deleted_entities WHERE entity_type = 'agent')
    `;
    const params = [];

    if (executive) {
      query += ` AND tc.executive_name = ?`;
      params.push(executive);
    }
    if (date) {
      query += ` AND tc.call_date = ?`;
      params.push(date);
    }
    if (from_date) {
      query += ` AND tc.call_date >= ?`;
      params.push(from_date);
    }
    if (to_date) {
      query += ` AND tc.call_date <= ?`;
      params.push(to_date);
    }
    if (callResult) {
      if (callResult === 'Not Interested') {
        query += ` AND (tc.call_result LIKE '%Not Interested%' OR tc.call_result LIKE '%Don%t Call%')`;
      } else if (callResult === 'Interested') {
        query += ` AND (tc.call_result LIKE '%Interested%' OR tc.interest_level LIKE '%Interested%') AND tc.call_result NOT LIKE '%Not Interested%'`;
      } else {
        query += ` AND (tc.call_result LIKE ? OR tc.interest_level LIKE ?)`;
        params.push(`%${callResult}%`, `%${callResult}%`);
      }
    }

    const limitVal = parseInt(req.query.limit, 10) || 10000;
    query += ` ORDER BY tc.call_date DESC, tc.id DESC LIMIT ?`;
    params.push(limitVal);

    const calls = await dbAll(query, params);
    res.json({ success: true, calls });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

app.post('/api/calls', async (req, res) => {
  try {
    const { call_date, agent_id, visit_id, executive_name, is_connected, services_discussed, agent_requirement, interest_level, call_result, remarks, next_followup_date, payment_terms } = req.body;

    const effectiveCallDate = (call_date && String(call_date).trim()) || new Date().toISOString().split('T')[0];
    const effectiveExecName = (executive_name && String(executive_name).trim()) || 'Yug';
    const servicesJson = Array.isArray(services_discussed) ? JSON.stringify(services_discussed) : (services_discussed || '[]');

    // Smart visit auto-linking: if visit_id is not passed, find latest visit for this agent
    let linkedVisitId = visit_id || null;
    if (!linkedVisitId && agent_id) {
      const visitRow = await dbGet(
        `SELECT id FROM marketing_visits WHERE agent_id = ? ORDER BY visit_date DESC, id DESC LIMIT 1`,
        [agent_id]
      );
      if (visitRow) linkedVisitId = visitRow.id;
    }

    const result = await dbRun(
      `INSERT INTO telephonic_calls (call_date, agent_id, visit_id, executive_name, is_connected, services_discussed, agent_requirement, interest_level, call_result, remarks, next_followup_date, payment_terms)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [effectiveCallDate, agent_id, linkedVisitId, effectiveExecName, is_connected ? 1 : 0, servicesJson, agent_requirement || '', interest_level || 'Interested / Warm', call_result || 'Call Logged', remarks || '', next_followup_date || null, payment_terms || 'Advance Payment']
    );

    // If payment_terms specified, also update agent record
    if (payment_terms && agent_id) {
      await dbRun(`UPDATE agents SET payment_terms = ? WHERE id = ?`, [payment_terms, agent_id]);
    }

    // Update agent stage
    await refreshAgentStage(agent_id);

    // Auto-backup to GitHub so data survives redeploys
    scheduleBackup(db);

    res.json({ success: true, id: result.lastID, message: 'Telephonic call logged successfully' });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// Update / Edit Telephonic Call Log
app.put('/api/calls/:id', async (req, res) => {
  try {
    const { call_date, executive_name, is_connected, services_discussed, agent_requirement, interest_level, call_result, remarks, next_followup_date, payment_terms } = req.body;
    const servicesJson = services_discussed !== undefined ? (Array.isArray(services_discussed) ? JSON.stringify(services_discussed) : services_discussed) : undefined;

    let existingCall = await dbGet(`SELECT * FROM telephonic_calls WHERE id = ?`, [req.params.id]);
    if (!existingCall) {
      // Fallback 1: check if req.params.id is an agent_id with existing calls
      existingCall = await dbGet(`SELECT * FROM telephonic_calls WHERE agent_id = ? ORDER BY id DESC LIMIT 1`, [req.params.id]);
    }

    if (!existingCall) {
      // Fallback 2: Auto-insert as fresh call record so executive never receives a 404 error
      const targetAgentId = req.body.agent_id || req.params.id;
      const result = await dbRun(
        `INSERT INTO telephonic_calls (call_date, agent_id, executive_name, is_connected, services_discussed, agent_requirement, interest_level, call_result, remarks, next_followup_date, payment_terms)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          call_date || new Date().toISOString().split('T')[0],
          targetAgentId,
          executive_name || 'Yug',
          is_connected ? 1 : 0,
          servicesJson || '[]',
          agent_requirement || '',
          interest_level || 'Interested / Warm',
          call_result || 'Calling: Connected / In Discussion',
          remarks || '',
          next_followup_date || null,
          payment_terms || 'Advance Payment'
        ]
      );

      if (payment_terms && targetAgentId) {
        await dbRun(`UPDATE agents SET payment_terms = ? WHERE id = ?`, [payment_terms, targetAgentId]);
      }
      await refreshAgentStage(targetAgentId);
      scheduleBackup(db);

      return res.json({ success: true, id: result.lastID, message: 'Telephonic call logged successfully' });
    }

    const updatedCallDate = call_date !== undefined ? call_date : existingCall.call_date;
    const updatedExecName = executive_name !== undefined ? executive_name : existingCall.executive_name;
    const updatedIsConn = is_connected !== undefined ? (is_connected ? 1 : 0) : existingCall.is_connected;
    const updatedServices = servicesJson !== undefined ? servicesJson : existingCall.services_discussed;
    const updatedAgentReq = agent_requirement !== undefined ? agent_requirement : existingCall.agent_requirement;
    const updatedIntLevel = interest_level !== undefined ? interest_level : existingCall.interest_level;
    const updatedCallResult = call_result !== undefined ? call_result : existingCall.call_result;
    const updatedRemarks = remarks !== undefined ? remarks : existingCall.remarks;
    const updatedNextDate = next_followup_date !== undefined ? next_followup_date : existingCall.next_followup_date;
    const updatedPaymentTerms = payment_terms !== undefined ? payment_terms : existingCall.payment_terms;

    await dbRun(
      `UPDATE telephonic_calls 
       SET call_date = ?,
           executive_name = ?,
           is_connected = ?,
           services_discussed = ?,
           agent_requirement = ?,
           interest_level = ?,
           call_result = ?,
           remarks = ?,
           next_followup_date = ?,
           payment_terms = ?
       WHERE id = ?`,
      [updatedCallDate, updatedExecName, updatedIsConn, updatedServices, updatedAgentReq, updatedIntLevel, updatedCallResult, updatedRemarks, updatedNextDate, updatedPaymentTerms, req.params.id]
    );

    if (updatedPaymentTerms && existingCall.agent_id) {
      await dbRun(`UPDATE agents SET payment_terms = ? WHERE id = ?`, [updatedPaymentTerms, existingCall.agent_id]);
    }

    await refreshAgentStage(existingCall.agent_id);
    scheduleBackup(db);
    res.json({ success: true, message: 'Telephonic call updated successfully' });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// Delete Telephonic Call Log
app.delete('/api/calls/:id', async (req, res) => {
  try {
    const rawId = req.params.id;
    const cleanId = String(rawId || '').trim();
    const call = await dbGet(`SELECT agent_id FROM telephonic_calls WHERE id = ?`, [cleanId]);
    await dbRun(`INSERT OR REPLACE INTO deleted_entities (id, entity_type, deleted_at) VALUES (?, 'call', CURRENT_TIMESTAMP)`, [cleanId]);
    await dbRun(`DELETE FROM telephonic_calls WHERE id = ?`, [cleanId]);
    if (call) {
      await refreshAgentStage(call.agent_id);
    }
    if (typeof syncLocalBackupFile === 'function') {
      await syncLocalBackupFile(db);
    }
    scheduleBackup(db, { allowFewer: true });
    res.json({ success: true, message: 'Telephonic call log deleted successfully', deletedId: cleanId });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// ==================== 4. STAGE 3 & 4 - QUERIES & BOOKINGS ====================

app.get('/api/queries', async (req, res) => {
  try {
    const { status, product, agent_id, handling_employee, date, from_date, to_date } = req.query;
    let query = `
      SELECT q.*, a.name as agent_name, a.company_name, a.mobile as agent_mobile, a.city as agent_city
      FROM queries q
      LEFT JOIN agents a ON q.agent_id = a.id
      WHERE 1=1
        AND q.id NOT IN (SELECT id FROM deleted_entities WHERE entity_type = 'query')
        AND (q.agent_id IS NULL OR q.agent_id NOT IN (SELECT id FROM deleted_entities WHERE entity_type = 'agent'))
    `;
    const params = [];

    if (status) {
      query += ` AND q.status = ?`;
      params.push(status);
    }
    if (product) {
      query += ` AND q.product = ?`;
      params.push(product);
    }
    if (agent_id) {
      query += ` AND q.agent_id = ?`;
      params.push(agent_id);
    }
    if (handling_employee) {
      query += ` AND q.handling_employee = ?`;
      params.push(handling_employee);
    }
    if (date) {
      query += ` AND q.query_date = ?`;
      params.push(date);
    }
    if (from_date) {
      query += ` AND q.query_date >= ?`;
      params.push(from_date);
    }
    if (to_date) {
      query += ` AND q.query_date <= ?`;
      params.push(to_date);
    }

    query += ` ORDER BY q.query_date DESC, q.id DESC LIMIT 5000`;

    const queries = await dbAll(query, params);
    res.json({ success: true, queries });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// Helper to generate next unique Query ID based on max existing numeric ID
async function getNextQueryId() {
  const rows = await dbAll(`SELECT id FROM queries`);
  let maxNum = 5000;
  for (const r of rows) {
    const num = parseInt((r.id || '').replace(/\D/g, ''));
    if (!isNaN(num) && num > maxNum) {
      maxNum = num;
    }
  }
  return `QRY-${maxNum + 1}`;
}

app.post('/api/queries', async (req, res) => {
  try {
    const { query_date, agent_id, product, query_details, travel_date, pax_details, estimated_value, quoted_amount, handling_employee, followup_date } = req.body;

    const effectiveQueryDate = (query_date && String(query_date).trim()) || new Date().toISOString().split('T')[0];
    const qryId = await getNextQueryId();

    await dbRun(
      `INSERT INTO queries (id, query_date, agent_id, product, query_details, travel_date, pax_details, estimated_value, quoted_amount, handling_employee, followup_date, status)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'New')`,
      [qryId, effectiveQueryDate, agent_id, product || 'Domestic Flight', query_details || '', travel_date || null, pax_details || '2 Adults', estimated_value || 0, quoted_amount || 0, handling_employee || 'Simranjit Kaur', followup_date || null]
    );

    // Refresh agent stage to QueryReceived
    await refreshAgentStage(agent_id);

    // Auto-backup to GitHub so data survives redeploys
    scheduleBackup(db);

    res.json({ success: true, query_id: qryId, message: 'Query created successfully' });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// Update Query Status / Quotation
app.put('/api/queries/:id/status', async (req, res) => {
  try {
    const { status, quoted_amount, followup_date } = req.body;

    await dbRun(
      `UPDATE queries SET status = ?, quoted_amount = COALESCE(?, quoted_amount), followup_date = COALESCE(?, followup_date) WHERE id = ?`,
      [status, quoted_amount, followup_date, req.params.id]
    );

    const qry = await dbGet(`SELECT agent_id FROM queries WHERE id = ?`, [req.params.id]);
    if (qry) await refreshAgentStage(qry.agent_id);

    // Auto-backup to GitHub
    scheduleBackup(db);

    res.json({ success: true, message: 'Query updated successfully' });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// Convert Query to Booking
app.put('/api/queries/:id/convert', async (req, res) => {
  try {
    const { booking_date, booking_value, booking_ref_no, closing_employee, remarks } = req.body;

    await dbRun(
      `UPDATE queries 
       SET status = 'Converted', booking_date = ?, booking_value = ?, booking_ref_no = ?, closing_employee = ?
       WHERE id = ?`,
      [booking_date || new Date().toISOString().split('T')[0], booking_value, booking_ref_no, closing_employee || 'Pooja Rani', req.params.id]
    );

    const qry = await dbGet(`SELECT agent_id FROM queries WHERE id = ?`, [req.params.id]);
    if (qry) {
      await refreshAgentStage(qry.agent_id);
    }

    // Auto-backup to GitHub
    scheduleBackup(db);

    res.json({ success: true, message: 'Query successfully converted to Booking! Agent is now ACTIVE.' });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// Reject / Lost Query
app.put('/api/queries/:id/reject', async (req, res) => {
  try {
    const { rejection_reason, rejection_remarks, status } = req.body;

    await dbRun(
      `UPDATE queries SET status = ?, rejection_reason = ?, rejection_remarks = ? WHERE id = ?`,
      [status || 'Rejected', rejection_reason, rejection_remarks, req.params.id]
    );

    res.json({ success: true, message: 'Query marked as Rejected/Lost' });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// Delete Query
app.delete('/api/queries/:id', async (req, res) => {
  try {
    const rawId = req.params.id;
    const cleanId = String(rawId || '').trim();
    const qry = await dbGet(`SELECT agent_id FROM queries WHERE id = ?`, [cleanId]);
    await dbRun(`INSERT OR REPLACE INTO deleted_entities (id, entity_type, deleted_at) VALUES (?, 'query', CURRENT_TIMESTAMP)`, [cleanId]);
    await dbRun(`DELETE FROM queries WHERE id = ?`, [cleanId]);
    if (qry) {
      await refreshAgentStage(qry.agent_id);
    }
    if (typeof syncLocalBackupFile === 'function') {
      await syncLocalBackupFile(db);
    }
    scheduleBackup(db, { allowFewer: true });
    res.json({ success: true, message: 'Query deleted successfully', deletedId: cleanId });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// ==================== 5. FOCUS LISTS (MANAGEMENT PRIORITY) ====================

app.get('/api/focus-list', async (req, res) => {
  try {
    // 1. 🔥 Hot Opportunity: Very interested response in visit/call, pending quote/follow-up, no booking yet
    const hotOpportunities = await dbAll(`
      SELECT DISTINCT a.*, mv.response_level, mv.visit_date, q.id as pending_query_id, q.product, q.quoted_amount
      FROM agents a
      JOIN marketing_visits mv ON a.id = mv.agent_id
      LEFT JOIN queries q ON a.id = q.agent_id AND q.status IN ('New', 'Quoted', 'Pending', 'Follow-up')
      WHERE (mv.response_level LIKE '%Hot%' OR mv.response_level LIKE '%Very Interested%')
        AND a.id NOT IN (SELECT agent_id FROM queries WHERE status = 'Converted')
      LIMIT 50
    `);

    // 2. 🟠 Query but No Closure: Agents giving queries but 0 converted bookings
    const queryNoBooking = await dbAll(`
      SELECT a.*, COUNT(q.id) as query_count, MAX(q.query_date) as last_query_date
      FROM agents a
      JOIN queries q ON a.id = q.agent_id
      WHERE a.id NOT IN (SELECT agent_id FROM queries WHERE status = 'Converted')
      GROUP BY a.id
      HAVING query_count >= 1
      ORDER BY query_count DESC
      LIMIT 50
    `);

    // 3. 🟡 Visited but No Query: Marketing executive visited but 0 queries generated
    const visitedNoQuery = await dbAll(`
      SELECT a.*, MAX(mv.visit_date) as visit_date, mv.executive_name as visited_by, mv.response_level
      FROM agents a
      JOIN marketing_visits mv ON a.id = mv.agent_id
      WHERE a.id NOT IN (SELECT DISTINCT agent_id FROM queries)
      GROUP BY a.id
      ORDER BY visit_date DESC
      LIMIT 50
    `);

    // 4. 🔴 No Engagement: Visited and called but not responding / cold
    const noEngagement = await dbAll(`
      SELECT DISTINCT a.*, tc.call_result, tc.call_date
      FROM agents a
      JOIN telephonic_calls tc ON a.id = tc.agent_id
      WHERE (tc.call_result IN ('No Response', 'Not Interested', 'Call Again Later') OR tc.is_connected = 0)
        AND a.id NOT IN (SELECT DISTINCT agent_id FROM queries)
      LIMIT 50
    `);

    const thirtyDaysAgoDate = new Date();
    thirtyDaysAgoDate.setDate(thirtyDaysAgoDate.getDate() - 30);
    const thirtyDaysAgo = thirtyDaysAgoDate.toISOString().split('T')[0];

    // 5. ⚠️ Previously Active but Now Inactive (Dormant): Had bookings in past, but zero queries in last 30 days
    const dormantActive = await dbAll(`
      SELECT a.*, MAX(q.booking_date) as last_booking_date, COUNT(q.id) as past_bookings, SUM(q.booking_value) as past_revenue
      FROM agents a
      JOIN queries q ON a.id = q.agent_id AND q.status = 'Converted'
      WHERE a.stage = 'Dormant' OR (q.booking_date < ?)
      GROUP BY a.id
      ORDER BY last_booking_date ASC
      LIMIT 50
    `, [thirtyDaysAgo]);

    res.json({
      success: true,
      categories: {
        hot_opportunities: hotOpportunities,
        query_no_booking: queryNoBooking,
        visited_no_query: visitedNoQuery,
        no_engagement: noEngagement,
        dormant_active: dormantActive
      }
    });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// ==================== 6. MANAGEMENT DASHBOARD & FUNNEL ====================

app.get('/api/dashboard', async (req, res) => {
  try {
    const targetDate = req.query.date || new Date().toISOString().split('T')[0];
    const isMonth = targetDate.length === 7;
    const dateOp = isMonth ? 'LIKE ?' : '= ?';
    const dateVal = isMonth ? `${targetDate}%` : targetDate;

    // Activity Metrics for selected date or month
    const todayVisits = await dbGet(`SELECT COUNT(*) as count FROM marketing_visits WHERE visit_date ${dateOp}`, [dateVal]);
    const todayNewAgents = await dbGet(`SELECT COUNT(*) as count FROM marketing_visits WHERE visit_date ${dateOp} AND is_new_agent = 1`, [dateVal]);
    const todayCalls = await dbGet(`SELECT COUNT(*) as count FROM telephonic_calls WHERE call_date ${dateOp}`, [dateVal]);
    
    // Yug Calling Desk metrics specifically
    const todayYugCalls = await dbGet(
      `SELECT COUNT(*) as count FROM telephonic_calls 
       WHERE call_date ${dateOp} AND (executive_name = 'Yug' OR executive_name LIKE '%Yug%')`, 
      [dateVal]
    );
    const todayYugConnected = await dbGet(
      `SELECT COUNT(*) as count FROM telephonic_calls 
       WHERE call_date ${dateOp} AND (executive_name = 'Yug' OR executive_name LIKE '%Yug%') AND (is_connected = 1 OR call_result LIKE '%Connected%' OR call_result LIKE '%Interested%' OR call_result LIKE '%Requirement%')`, 
      [dateVal]
    );

    const todayQueries = await dbGet(`SELECT COUNT(*) as count FROM queries WHERE query_date ${dateOp}`, [dateVal]);
    const todayConverted = await dbGet(`SELECT COUNT(*) as count FROM queries WHERE booking_date ${dateOp} AND status = 'Converted'`, [dateVal]);
    const todayPending = await dbGet(`SELECT COUNT(*) as count FROM queries WHERE status IN ('New', 'Quoted', 'Pending', 'Follow-up')`);
    const todayRevenue = await dbGet(`SELECT COALESCE(SUM(booking_value), 0) as total FROM queries WHERE booking_date ${dateOp} AND status = 'Converted'`, [dateVal]);

    // Stage counts across all agents
    const totalAgents = await dbGet(`SELECT COUNT(*) as count FROM agents`);
    const contactedAgents = await dbGet(`SELECT COUNT(DISTINCT agent_id) as count FROM marketing_visits`);
    const followupAgents = await dbGet(`SELECT COUNT(DISTINCT agent_id) as count FROM telephonic_calls WHERE is_connected = 1`);
    const queryAgents = await dbGet(`SELECT COUNT(DISTINCT agent_id) as count FROM queries`);
    const activeAgents = await dbGet(`SELECT COUNT(DISTINCT agent_id) as count FROM queries WHERE status = 'Converted'`);
    const dormantAgents = await dbGet(`SELECT COUNT(*) as count FROM agents WHERE stage = 'Dormant'`);

    // Next Month Must-Visit Territory Targets (Cities with unvisited registered travel agencies)
    const territoryTargets = await dbAll(`
      SELECT 
        TRIM(a.city) as city,
        COUNT(a.id) as total_agencies,
        COUNT(CASE WHEN v.id IS NOT NULL THEN 1 END) as visited_count,
        COUNT(CASE WHEN v.id IS NULL THEN 1 END) as unvisited_count
      FROM agents a
      LEFT JOIN (SELECT DISTINCT agent_id, id FROM marketing_visits) v ON a.id = v.agent_id
      WHERE a.city IS NOT NULL AND a.city != ''
      GROUP BY TRIM(a.city)
      HAVING unvisited_count > 0
      ORDER BY unvisited_count DESC, total_agencies DESC
      LIMIT 12
    `);

    // Fruitful Business & Executive ROI Metrics
    const allTimeRevenue = await dbGet(`SELECT COALESCE(SUM(booking_value), 0) as total, COUNT(*) as count FROM queries WHERE status = 'Converted'`);
    const allTimeQuotes = await dbGet(`SELECT COUNT(*) as count, COALESCE(SUM(quoted_amount), 0) as total FROM queries`);
    const pendingCallbacks = await dbGet(`
      SELECT COUNT(*) as count FROM telephonic_calls 
      WHERE (call_result LIKE '%again%' OR call_result LIKE '%follow%') 
        AND next_followup_date IS NOT NULL 
        AND next_followup_date <= date('now')
    `);
    const uncontactedQueue = await dbGet(`
      SELECT COUNT(DISTINCT mv.agent_id) as count
      FROM marketing_visits mv
      LEFT JOIN telephonic_calls tc ON mv.agent_id = tc.agent_id
      WHERE tc.id IS NULL
    `);

    const bikramStats = await dbGet(`
      SELECT 
        COUNT(DISTINCT v.agent_id) as visited_agents,
        COUNT(v.id) as total_visits
      FROM marketing_visits v
      WHERE v.executive_name = 'Bikramjit Singh' OR v.executive_name LIKE '%Bikram%'
    `);
    const conveyanceStats = await dbGet(`
      SELECT 
        COALESCE(SUM(total_day_km), 0) as total_km,
        COALESCE(SUM(total_day_conveyance), 0) as total_conveyance
      FROM (
        SELECT trip_date, (MAX(end_meter_reading) - MIN(start_meter_reading)) as total_day_km,
               ((MAX(end_meter_reading) - MIN(start_meter_reading)) * 3.0) as total_day_conveyance
        FROM field_trips
        GROUP BY trip_date
      )
    `);
    const simranjitStats = await dbGet(`
      SELECT 
        COUNT(*) as total_calls,
        COUNT(CASE WHEN is_connected = 1 THEN 1 END) as connected_calls,
        COUNT(CASE WHEN call_result LIKE '%requirement%' THEN 1 END) as requirements_won
      FROM telephonic_calls
      WHERE executive_name = 'Simranjit Kaur' OR executive_name LIKE '%Simranjit%'
    `);
    const yugStats = await dbGet(`
      SELECT 
        COUNT(*) as total_calls,
        COUNT(CASE WHEN is_connected = 1 THEN 1 END) as connected_calls,
        COUNT(CASE WHEN call_result LIKE '%requirement%' OR call_result LIKE '%interested%' THEN 1 END) as positive_outcomes
      FROM telephonic_calls
      WHERE executive_name = 'Yug' OR executive_name LIKE '%Yug%'
    `);

    // Funnel numbers
    const funnel = {
      total: totalAgents.count,
      contacted: contactedAgents.count,
      visited: contactedAgents.count,
      followup: followupAgents.count,
      query_giving: queryAgents.count,
      active: activeAgents.count,
      query_no_booking: queryAgents.count - activeAgents.count,
      visited_no_query: contactedAgents.count - queryAgents.count,
      no_response: contactedAgents.count - followupAgents.count,
      dormant: dormantAgents.count
    };

    // ==================== MONTH-WISE PERFORMANCE & METRICS ====================
    const selectedMonth = req.query.month || (targetDate.length === 7 ? targetDate : targetDate.slice(0, 7));
    const totalNetworkCount = totalAgents?.count || 0;

    const computeMonthMetrics = async (mStr) => {
      const bikramVisitedRow = await dbGet(
        `SELECT COUNT(DISTINCT agent_id) as count 
         FROM marketing_visits 
         WHERE visit_date LIKE ? AND (executive_name LIKE '%Bikram%' OR executive_name IS NULL OR executive_name = '')`,
        [`${mStr}%`]
      );
      const bikramTotalVisitsRow = await dbGet(
        `SELECT COUNT(id) as count 
         FROM marketing_visits 
         WHERE visit_date LIKE ? AND (executive_name LIKE '%Bikram%' OR executive_name IS NULL OR executive_name = '')`,
        [`${mStr}%`]
      );
      const queryAgentsRow = await dbGet(
        `SELECT COUNT(DISTINCT agent_id) as count FROM queries WHERE query_date LIKE ?`,
        [`${mStr}%`]
      );
      const totalQueriesRow = await dbGet(
        `SELECT COUNT(id) as count FROM queries WHERE query_date LIKE ?`,
        [`${mStr}%`]
      );
      const activeAgentsRow = await dbGet(
        `SELECT COUNT(DISTINCT agent_id) as count 
         FROM queries 
         WHERE (booking_date LIKE ? OR (booking_date IS NULL AND query_date LIKE ?)) AND status = 'Converted'`,
        [`${mStr}%`, `${mStr}%`]
      );
      const ticketsIssuedRow = await dbGet(
        `SELECT COUNT(id) as count 
         FROM queries 
         WHERE (booking_date LIKE ? OR (booking_date IS NULL AND query_date LIKE ?)) AND status = 'Converted'`,
        [`${mStr}%`, `${mStr}%`]
      );
      const revenueRow = await dbGet(
        `SELECT COALESCE(SUM(booking_value), 0) as total 
         FROM queries 
         WHERE (booking_date LIKE ? OR (booking_date IS NULL AND query_date LIKE ?)) AND status = 'Converted'`,
        [`${mStr}%`, `${mStr}%`]
      );

      const visitedCount = bikramVisitedRow?.count || 0;
      const totalVisitsCount = bikramTotalVisitsRow?.count || 0;
      const pendingCount = Math.max(0, totalNetworkCount - visitedCount);
      const coverage = totalNetworkCount > 0 ? Math.round((visitedCount / totalNetworkCount) * 100) : 0;
      const qAgents = queryAgentsRow?.count || 0;
      const totQueries = totalQueriesRow?.count || 0;
      const actAgents = activeAgentsRow?.count || 0;
      const inactAgents = Math.max(0, totalNetworkCount - actAgents);
      const ticketsCount = ticketsIssuedRow?.count || 0;
      const revTotal = revenueRow?.total || 0;
      const winPct = totQueries > 0 ? Math.round((ticketsCount / totQueries) * 100) : 0;

      const [yearStr, monthNum] = mStr.split('-');
      const dateObj = new Date(parseInt(yearStr, 10), parseInt(monthNum, 10) - 1, 1);
      const monthLabel = !isNaN(dateObj.getTime())
        ? dateObj.toLocaleDateString('en-US', { month: 'short', year: 'numeric' })
        : mStr;

      return {
        month: mStr,
        month_label: monthLabel,
        total_network_agents: totalNetworkCount,
        bikram_visited_agents: visitedCount,
        bikram_total_visits: totalVisitsCount,
        pending_agents: pendingCount,
        coverage_pct: coverage,
        query_agents: qAgents,
        total_queries: totQueries,
        active_agents: actAgents,
        non_active_agents: inactAgents,
        tickets_issued: ticketsCount,
        revenue: revTotal,
        win_rate: winPct
      };
    };

    const monthlyPerformance = await computeMonthMetrics(selectedMonth);

    // Compute month-wise history for all recorded months
    const visitMonths = await dbAll(`SELECT DISTINCT substr(visit_date, 1, 7) as m FROM marketing_visits WHERE visit_date IS NOT NULL`);
    const queryMonths = await dbAll(`SELECT DISTINCT substr(query_date, 1, 7) as m FROM queries WHERE query_date IS NOT NULL`);
    const bookingMonths = await dbAll(`SELECT DISTINCT substr(booking_date, 1, 7) as m FROM queries WHERE booking_date IS NOT NULL`);

    const allMonthsSet = new Set();
    visitMonths.forEach(r => r.m && r.m.length === 7 && allMonthsSet.add(r.m));
    queryMonths.forEach(r => r.m && r.m.length === 7 && allMonthsSet.add(r.m));
    bookingMonths.forEach(r => r.m && r.m.length === 7 && allMonthsSet.add(r.m));
    allMonthsSet.add(new Date().toISOString().slice(0, 7));
    if (selectedMonth && selectedMonth.length === 7) allMonthsSet.add(selectedMonth);

    const sortedMonths = Array.from(allMonthsSet).sort().reverse();
    const monthWiseHistory = [];
    for (const mStr of sortedMonths) {
      if (mStr === selectedMonth) {
        monthWiseHistory.push(monthlyPerformance);
      } else {
        monthWiseHistory.push(await computeMonthMetrics(mStr));
      }
    }

    res.json({
      success: true,
      target_date: targetDate,
      selected_month: selectedMonth,
      today: {
        target_date: targetDate,
        visits: todayVisits.count,
        new_agents: todayNewAgents.count,
        calls: todayCalls.count,
        yug_calls: todayYugCalls.count,
        yug_connected: todayYugConnected.count,
        queries: todayQueries.count,
        converted: todayConverted.count,
        pending: todayPending.count,
        revenue: todayRevenue.total
      },
      monthly_performance: monthlyPerformance,
      month_wise_history: monthWiseHistory,
      funnel,
      territory_targets: territoryTargets,
      business_results: {
        total_revenue: allTimeRevenue?.total || 0,
        converted_bookings_count: allTimeRevenue?.count || 0,
        total_quoted_amount: allTimeQuotes?.total || 0,
        total_queries_count: allTimeQuotes?.count || 0,
        pending_callbacks_count: pendingCallbacks?.count || 0,
        uncontacted_visited_queue: uncontactedQueue?.count || 0,
        bikram_conveyance: conveyanceStats?.total_conveyance || 0,
        bikram_km: conveyanceStats?.total_km || 0,
        bikram_unique_agents: bikramStats?.visited_agents || 0,
        simranjit_calls: simranjitStats?.total_calls || 0,
        simranjit_connected: simranjitStats?.connected_calls || 0,
        simranjit_queries_won: simranjitStats?.requirements_won || 0,
        yug_calls: yugStats?.total_calls || 0,
        yug_connected: yugStats?.connected_calls || 0,
        yug_positive: yugStats?.positive_outcomes || 0
      }
    });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});
// ==================== 7. LOCATION & EMPLOYEE ANALYTICS ====================

app.get('/api/analytics/location', async (req, res) => {
  try {
    const month = req.query.month || new Date().toISOString().slice(0, 7);
    const monthPattern = `${month}%`;
    const locations = await dbAll(`
      SELECT 
        MIN(a.city) as location,
        COUNT(DISTINCT a.id) as total_agents,
        COALESCE(calls.yug_called_month, 0) as yug_called_month,
        COALESCE(calls.all_called_month, 0) as all_called_month,
        COALESCE(visits.bikram_visited_month, 0) as bikram_visited_month,
        COALESCE(visits.all_visited_month, 0) as all_visited_month,
        COUNT(DISTINCT mv.agent_id) as visited_count,
        COUNT(DISTINCT q.agent_id) as query_agents,
        COUNT(DISTINCT CASE WHEN q.status = 'Converted' THEN q.agent_id END) as active_agents,
        COUNT(DISTINCT q.id) as total_queries,
        COUNT(DISTINCT CASE WHEN q.status = 'Converted' THEN q.id END) as converted_queries,
        COALESCE(SUM(CASE WHEN q.status = 'Converted' THEN q.booking_value ELSE 0 END), 0) as total_revenue
      FROM agents a
      LEFT JOIN (
        SELECT 
          TRIM(LOWER(ag.city)) as match_city,
          COUNT(DISTINCT CASE WHEN (tc.executive_name = 'Yug' OR tc.executive_name LIKE '%yug%') THEN tc.agent_id END) as yug_called_month,
          COUNT(DISTINCT tc.agent_id) as all_called_month
        FROM telephonic_calls tc
        JOIN agents ag ON tc.agent_id = ag.id
        WHERE tc.call_date LIKE ?
        GROUP BY TRIM(LOWER(ag.city))
      ) calls ON TRIM(LOWER(a.city)) = calls.match_city
      LEFT JOIN (
        SELECT 
          TRIM(LOWER(ag.city)) as match_city,
          COUNT(DISTINCT CASE WHEN (mv1.executive_name = 'Bikramjit Singh' OR mv1.executive_name LIKE '%bikram%') THEN mv1.agent_id END) as bikram_visited_month,
          COUNT(DISTINCT mv1.agent_id) as all_visited_month
        FROM marketing_visits mv1
        JOIN agents ag ON mv1.agent_id = ag.id
        WHERE mv1.visit_date LIKE ?
        GROUP BY TRIM(LOWER(ag.city))
      ) visits ON TRIM(LOWER(a.city)) = visits.match_city
      LEFT JOIN marketing_visits mv ON a.id = mv.agent_id
      LEFT JOIN queries q ON a.id = q.agent_id
      GROUP BY TRIM(LOWER(a.city))
      ORDER BY total_agents DESC
    `, [monthPattern, monthPattern]);

    // Calculate conversion rates and calling / visit progress
    const formatted = locations.map(l => {
      const yugCalled = l.yug_called_month || 0;
      const allCalled = l.all_called_month || 0;
      const bikramVisited = l.bikram_visited_month || 0;
      const allVisited = l.all_visited_month || 0;
      const total = l.total_agents || 0;

      const yugPending = Math.max(0, total - yugCalled);
      const yugCovRate = total > 0 ? Math.min(100, Math.round((yugCalled / total) * 100)) : 0;
      const allCalledPending = Math.max(0, total - allCalled);
      const allCalledCovRate = total > 0 ? Math.min(100, Math.round((allCalled / total) * 100)) : 0;

      const bikramPending = Math.max(0, total - bikramVisited);
      const bikramCovRate = total > 0 ? Math.min(100, Math.round((bikramVisited / total) * 100)) : 0;
      const allVisitedPending = Math.max(0, total - allVisited);
      const allVisitedCovRate = total > 0 ? Math.min(100, Math.round((allVisited / total) * 100)) : 0;

      return {
        ...l,
        // Calling coverage stats
        yug_called_month: yugCalled,
        yug_pending_month: yugPending,
        yug_coverage_rate: yugCovRate,
        all_called_month: allCalled,
        all_pending_month: allCalledPending,
        all_coverage_rate: allCalledCovRate,
        // Field visit coverage stats (Bikram & All)
        bikram_visited_month: bikramVisited,
        bikram_pending_month: bikramPending,
        bikram_coverage_rate: bikramCovRate,
        all_visited_month: allVisited,
        all_visited_pending_month: allVisitedPending,
        all_visited_coverage_rate: allVisitedCovRate,
        // Conversion & visit rates
        conversion_rate: l.query_agents > 0 ? Math.round((l.active_agents / l.query_agents) * 100) : 0,
        visit_rate: total > 0 ? Math.round((l.visited_count / total) * 100) : 0
      };
    });

    res.json({ success: true, locations: formatted });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

app.get('/api/analytics/employee', async (req, res) => {
  try {
    // Marketing Executives performance
    const mktExecs = await dbAll(`
      SELECT 
        mv.executive_name as name,
        'Marketing Executive' as role,
        COUNT(DISTINCT mv.id) as visits_logged,
        COUNT(DISTINCT mv.agent_id) as unique_agents_visited,
        COUNT(DISTINCT CASE WHEN mv.is_new_agent = 1 THEN mv.agent_id END) as new_agents_visited,
        COUNT(DISTINCT q.agent_id) as query_giving_agents,
        (COUNT(DISTINCT mv.agent_id) - COUNT(DISTINCT q.agent_id)) as visited_no_query_agents,
        COUNT(DISTINCT CASE WHEN q.status = 'Converted' THEN q.agent_id END) as active_converted_agents,
        COUNT(DISTINCT q.id) as total_queries,
        COALESCE(SUM(CASE WHEN q.status = 'Converted' THEN q.booking_value ELSE 0 END), 0) as total_revenue
      FROM marketing_visits mv
      LEFT JOIN queries q ON mv.agent_id = q.agent_id
      GROUP BY mv.executive_name
    `);

    // Format percentages
    const mktExecsFormatted = mktExecs.map(e => ({
      ...e,
      visit_to_query_pct: e.unique_agents_visited > 0 ? Math.round((e.query_giving_agents / e.unique_agents_visited) * 100) : 0,
      visit_to_booking_pct: e.unique_agents_visited > 0 ? Math.round((e.active_converted_agents / e.unique_agents_visited) * 100) : 0
    }));

    // Telephonic Executives performance
    const teleExecs = await dbAll(`
      SELECT 
        tc.executive_name as name,
        'Telephonic Executive' as role,
        COUNT(DISTINCT tc.id) as calls_logged,
        COUNT(DISTINCT CASE WHEN tc.is_connected = 1 THEN tc.id END) as calls_connected,
        COUNT(DISTINCT q.id) as queries_handled,
        COUNT(DISTINCT CASE WHEN q.status = 'Converted' THEN q.id END) as converted_bookings,
        COUNT(DISTINCT CASE WHEN q.status IN ('Rejected', 'Lost') THEN q.id END) as lost_queries,
        COALESCE(SUM(CASE WHEN q.status = 'Converted' THEN q.booking_value ELSE 0 END), 0) as total_revenue
      FROM telephonic_calls tc
      LEFT JOIN queries q ON tc.executive_name = q.handling_employee
      GROUP BY tc.executive_name
    `);

    res.json({ success: true, marketing: mktExecsFormatted, telephonic: teleExecs });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// ==================== 8. WEEKLY & MONTHLY MANAGEMENT REPORTS ====================

app.get('/api/reports/weekly', async (req, res) => {
  try {
    const visits = await dbGet(`SELECT COUNT(DISTINCT id) as total, COUNT(DISTINCT CASE WHEN is_new_agent=1 THEN id END) as new_agents FROM marketing_visits`);
    const calls = await dbGet(`SELECT COUNT(id) as total, COUNT(CASE WHEN is_connected=1 THEN id END) as connected FROM telephonic_calls`);
    const queries = await dbGet(`SELECT COUNT(id) as total, COUNT(DISTINCT agent_id) as unique_agents, COUNT(CASE WHEN status='Converted' THEN id END) as converted, COUNT(CASE WHEN status IN ('Rejected','Lost') THEN id END) as lost, COUNT(CASE WHEN status IN ('New','Quoted','Pending','Follow-up') THEN id END) as pending FROM queries`);

    const productBreakdown = await dbAll(`
      SELECT product, COUNT(id) as count, COUNT(CASE WHEN status='Converted' THEN id END) as converted, SUM(CASE WHEN status='Converted' THEN booking_value ELSE 0 END) as revenue
      FROM queries
      GROUP BY product
      ORDER BY count DESC
    `);

    const activationTable = [
      { category: 'Agents Visited', count: 480 },
      { category: 'Follow-up Completed', count: 390 },
      { category: 'Query Giving Agents', count: 220 },
      { category: 'Active/Booking Agents', count: 120 },
      { category: 'Query but No Booking', count: 100 },
      { category: 'Visited but No Query', count: 260 },
      { category: 'No Response / Cold', count: 90 }
    ];

    res.json({
      success: true,
      weekly: {
        marketing: { total_visits: visits.total, new_agents: visits.new_agents },
        calls: { total_calls: calls.total, connected: calls.connected, not_connected: calls.total - calls.connected },
        queries: { total: queries.total, unique_agents: queries.unique_agents, converted: queries.converted, lost: queries.lost, pending: queries.pending },
        product_breakdown: productBreakdown,
        activation_table: activationTable
      }
    });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

app.get('/api/reports/monthly', async (req, res) => {
  try {
    const currentMonth = new Date().toISOString().slice(0, 7);
    const { month = currentMonth } = req.query;

    const execPerformance = await dbAll(`
      SELECT 
        a.assigned_marketing_exec as executive,
        COUNT(DISTINCT mv.agent_id) as agents_visited,
        COUNT(DISTINCT tc.agent_id) as followups_done,
        COUNT(DISTINCT q.agent_id) as query_giving_agents,
        COUNT(DISTINCT CASE WHEN q.status = 'Converted' THEN q.agent_id END) as active_agents,
        COUNT(DISTINCT q.id) as total_queries,
        COUNT(DISTINCT CASE WHEN q.status = 'Converted' THEN q.id END) as converted,
        COUNT(DISTINCT CASE WHEN q.status IN ('Rejected', 'Lost') THEN q.id END) as lost,
        COUNT(DISTINCT CASE WHEN q.status IN ('New', 'Quoted', 'Pending', 'Follow-up') THEN q.id END) as pending,
        COALESCE(SUM(CASE WHEN q.status = 'Converted' THEN q.booking_value ELSE 0 END), 0) as total_sales
      FROM agents a
      LEFT JOIN marketing_visits mv ON a.id = mv.agent_id AND mv.visit_date LIKE ?
      LEFT JOIN telephonic_calls tc ON a.id = tc.agent_id AND tc.call_date LIKE ?
      LEFT JOIN queries q ON a.id = q.agent_id AND q.query_date LIKE ?
      GROUP BY a.assigned_marketing_exec
    `, [`${month}%`, `${month}%`, `${month}%`]);

    const lostReasons = await dbAll(`
      SELECT rejection_reason as reason, COUNT(id) as count
      FROM queries
      WHERE status IN ('Rejected', 'Lost') AND rejection_reason IS NOT NULL
      GROUP BY rejection_reason
      ORDER BY count DESC
    `);

    res.json({
      success: true,
      month,
      executives: execPerformance,
      lost_reasons: lostReasons
    });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// ==================== 9. REAL-TIME NOTIFICATIONS & ALERTS ====================

app.get('/api/notifications', async (req, res) => {
  try {
    const today = new Date().toISOString().split('T')[0];
    const twoDaysAgoDate = new Date();
    twoDaysAgoDate.setDate(twoDaysAgoDate.getDate() - 2);
    const twoDaysAgo = twoDaysAgoDate.toISOString().split('T')[0];

    // Pending queries > 2 days
    const pendingOldQueries = await dbAll(`
      SELECT q.*, a.company_name
      FROM queries q
      JOIN agents a ON q.agent_id = a.id
      WHERE q.status IN ('New', 'Quoted', 'Pending') AND q.query_date <= ?
      LIMIT 10
    `, [twoDaysAgo]);

    // High risk query but no booking agents
    const hotNoBooking = await dbAll(`
      SELECT a.id, a.company_name, COUNT(q.id) as query_count
      FROM agents a
      JOIN queries q ON a.id = q.agent_id
      WHERE a.id NOT IN (SELECT agent_id FROM queries WHERE status = 'Converted')
      GROUP BY a.id
      HAVING query_count >= 2
      LIMIT 10
    `);

    // Dormant active agents warning
    const dormantWarnings = await dbAll(`
      SELECT id, company_name, city, stage FROM agents WHERE stage = 'Dormant' LIMIT 10
    `);

    const totalNotifications = pendingOldQueries.length + hotNoBooking.length + dormantWarnings.length;

    res.json({
      success: true,
      unread_count: totalNotifications,
      alerts: [
        ...pendingOldQueries.map(q => ({ type: 'warning', title: 'Query Pending > 2 Days', message: `Query ${q.id} (${q.product}) for ${q.company_name} requires immediate quote/follow-up.`, link: `/queries` })),
        ...hotNoBooking.map(a => ({ type: 'danger', title: 'High Interest No Closure', message: `${a.company_name} submitted ${a.query_count} queries but has zero converted bookings.`, link: `/focus` })),
        ...dormantWarnings.map(d => ({ type: 'info', title: 'Dormant Active Agent Alert', message: `${d.company_name} (${d.city}) used to book with Travelx but has stopped sending queries in 30+ days.`, link: `/agents/${d.id}` }))
      ]
    });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// ==================== 10. AI STRATEGIC ASSISTANT ====================

app.post('/api/ai/query', async (req, res) => {
  try {
    const { prompt } = req.body;
    const lower = (prompt || '').toLowerCase();

    let insights = [];
    let title = "Travelx Executive AI Insights";

    if (lower.includes('gurdaspur') || lower.includes('location') || lower.includes('city')) {
      title = "Location Strategic Analysis";
      insights = [
        "📍 **Gurdaspur Territory Insight**: Gurdaspur has 150 total travel agents, 80 visited, generating 42 queries. Conversion rate stands at 50% (21 active agents).",
        "💡 **Recommendation**: Deploy additional field visits on Tibri Road & GT Road where 18 high-potential retail agents showed interest but haven't placed queries.",
        "⚡ **Action Item**: 6 agents in Gurdaspur gave 2+ queries last week without converting due to competitor flight rates. Request special B2B airfare deals for Gurdaspur agents."
      ];
    } else if (lower.includes('lost') || lower.includes('reason') || lower.includes('reject')) {
      title = "Query Loss Analytics";
      insights = [
        "📊 **Price Sensitivity**: 42% of lost queries were due to 'Competitor Rate' and 35% due to 'Price'.",
        "✈️ **Product Specific**: International Flights & Visa Services account for the highest volume of rejected queries due to 2-3% rate gap with direct airline portals.",
        "💡 **Recommendation**: Offer tier-based cashback incentives for high-volume agents who book >5 international tickets monthly."
      ];
    } else if (lower.includes('dormant') || lower.includes('inactive') || lower.includes('stopped')) {
      title = "Dormant Agent Recovery Plan";
      insights = [
        "⚠️ **30 Active Agents Dormant**: 30 agents who generated over ₹25 Lakhs revenue in June/July have zero queries in August.",
        "🎯 **Top Priority**: 'Star Air Holidays (Amritsar)' and 'Royal Travels (Gurdaspur)' previously booked 8-12 packages monthly but shifted volume.",
        "📞 **Action Required**: Schedule an urgent physical visit by Marketing Executive Rahul Sharma to re-engage top 5 dormant accounts."
      ];
    } else {
      title = "System AI Strategic Brief";
      insights = [
        "📈 **Conversion Efficiency**: 120 out of 220 query-giving agents have converted to Active Booking Agents (54.5% conversion rate).",
        "🔥 **Focus Opportunity**: 100 agents are sending queries but haven't converted a booking yet. Fast quotation response (< 15 mins) can boost conversion by ~25%.",
        "🚗 **Field Marketing Target**: 260 visited agents haven't submitted any queries. Schedule automated WhatsApp/Telephonic follow-ups within 24 hours of visit."
      ];
    }

    res.json({
      success: true,
      title,
      insights,
      timestamp: new Date().toISOString()
    });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// ==================== 10. EXCEL EXPORT ROUTES ====================

app.get('/api/export/agents', async (req, res) => {
  try {
    const agents = await dbAll(`
      SELECT a.id as "Agent ID", a.name as "Contact Person", a.company_name as "Company Name", a.mobile as "Mobile",
             a.city as "City", a.area as "Area", a.agent_type as "Agent Type", a.stage as "Stage",
             a.assigned_marketing_exec as "Marketing Exec", a.assigned_telephonic_exec as "Telephonic Exec",
             COUNT(DISTINCT q.id) as "Total Queries",
             COUNT(DISTINCT CASE WHEN q.status = 'Converted' THEN q.id END) as "Total Bookings",
             COALESCE(SUM(CASE WHEN q.status = 'Converted' THEN q.booking_value ELSE 0 END), 0) as "Total Revenue (INR)"
      FROM agents a
      LEFT JOIN queries q ON a.id = q.agent_id
      GROUP BY a.id
      ORDER BY a.id ASC
    `);

    const ws = XLSX.utils.json_to_sheet(agents);
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, ws, "Agent Master");
    const buf = XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' });

    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', 'attachment; filename=Travelx_Agents_Master_Report.xlsx');
    res.send(buf);
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

app.get('/api/export/visits', async (req, res) => {
  try {
    const visits = await dbAll(`
      SELECT mv.visit_date as "Visit Date", mv.executive_name as "Field Executive",
             a.company_name as "Agency Firm Name", a.city as "Location",
             mv.person_met as "Person Met", mv.mobile as "Contact Mobile",
             mv.products_pitched as "Products Pitched", mv.response_level as "Interest Level",
             mv.remarks as "Remarks Notes", mv.next_followup_date as "Next Follow-up"
      FROM marketing_visits mv
      JOIN agents a ON mv.agent_id = a.id
      ORDER BY mv.visit_date DESC, mv.id DESC
    `);

    const ws = XLSX.utils.json_to_sheet(visits);
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, ws, "Marketing Visits");
    const buf = XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' });

    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', 'attachment; filename=Travelx_Marketing_Visits_Report.xlsx');
    res.send(buf);
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

app.get('/api/export/calls', async (req, res) => {
  try {
    const calls = await dbAll(`
      SELECT tc.call_date as "Call Date", tc.executive_name as "Telephonic Executive",
             a.company_name as "Agency Firm Name", a.mobile as "Mobile", a.city as "City",
             CASE WHEN tc.is_connected = 1 THEN 'Connected' ELSE 'Not Connected' END as "Connectivity",
             tc.call_result as "Call Result", tc.agent_requirement as "Captured Requirement",
             tc.remarks as "Remarks Notes", tc.next_followup_date as "Next Follow-up Date"
      FROM telephonic_calls tc
      JOIN agents a ON tc.agent_id = a.id
      ORDER BY tc.call_date DESC, tc.id DESC
    `);

    const ws = XLSX.utils.json_to_sheet(calls);
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, ws, "Call Logs");
    const buf = XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' });

    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', 'attachment; filename=Travelx_Telephonic_Calls_Report.xlsx');
    res.send(buf);
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

app.get('/api/export/queries', async (req, res) => {
  try {
    const queries = await dbAll(`
      SELECT q.id as "Query ID", q.query_date as "Query Date", a.company_name as "Agency Firm Name",
             a.city as "City", q.product as "Product", q.query_details as "Details",
             q.quoted_amount as "Quoted Amount (INR)", q.status as "Status",
             q.handling_employee as "Handling Employee", q.booking_date as "Booking Date",
             q.booking_value as "Booking Value (INR)", q.booking_ref_no as "Booking Ref No"
      FROM queries q
      JOIN agents a ON q.agent_id = a.id
      ORDER BY q.query_date DESC, q.id DESC
    `);

    const ws = XLSX.utils.json_to_sheet(queries);
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, ws, "Queries & Bookings");
    const buf = XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' });

    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', 'attachment; filename=Travelx_Queries_Bookings_Report.xlsx');
    res.send(buf);
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// Download September 2026 Full Performance Report (Agent-Wise Visit vs Query vs Convert)
app.get('/api/export/september-report', (req, res) => {
  try {
    const candidates = [
      path.resolve(__dirname, 'dist/TravelX_September_2026_Full_Performance_Report.xlsx'),
      path.resolve(__dirname, '../dist/TravelX_September_2026_Full_Performance_Report.xlsx'),
      path.resolve(__dirname, 'uploads/TravelX_September_2026_Full_Performance_Report.xlsx'),
      path.resolve(__dirname, 'TravelX_September_2026_Full_Performance_Report.xlsx')
    ];
    let file = candidates.find(c => fs.existsSync(c));
    if (!file) {
      return res.status(404).json({ success: false, error: 'Report file not found' });
    }
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', 'attachment; filename=TravelX_September_2026_Full_Performance_Report.xlsx');
    res.sendFile(file);
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

app.get('/api/export/conveyance', async (req, res) => {
  try {
    const { month, executive } = req.query;
    let query = `
      SELECT 
        trip_date as "Date",
        executive_name as "Executive Name",
        MIN(start_meter_reading) as "Day Start Odometer (KM)",
        MAX(end_meter_reading) as "Day End Odometer (KM)",
        MAX(rate_per_km) as "Rate Per KM (INR)"
      FROM field_trips
      WHERE (status = 'Completed' OR end_meter_reading IS NOT NULL)
    `;
    const params = [];

    if (month && month !== 'all') {
      query += ` AND trip_date LIKE ?`;
      params.push(`${month}%`);
    }

    if (executive && executive !== 'all') {
      query += ` AND executive_name = ?`;
      params.push(executive);
    }

    query += `
      GROUP BY trip_date, executive_name
      ORDER BY trip_date DESC
    `;

    const [rawReport, { allVisits, visitsMap }] = await Promise.all([
      dbAll(query, params),
      getVisitsSummaryMap()
    ]);

    let totalKmSum = 0;
    let totalPayableSum = 0;
    let totalVisitsSum = 0;
    let verifiedDaysCount = 0;

    const formatted = rawReport.map(r => {
      const start = parseFloat(r["Day Start Odometer (KM)"] || 0);
      const end = parseFloat(r["Day End Odometer (KM)"] || 0);
      const rate = parseFloat(r["Rate Per KM (INR)"] || 3.0);
      const totalKm = Math.max(0, end - start);
      const conveyance = Math.round(totalKm * rate);

      const dateStr = r["Date"];
      const execName = r["Executive Name"];
      const visitMatch = matchVisitData(dateStr, execName, allVisits, visitsMap);
      const cities = visitMatch ? cleanLocationList(visitMatch.raw_cities) : [];
      const areas = visitMatch ? cleanAreaList(visitMatch.raw_areas, cities) : [];
      const agencies = visitMatch ? cleanLocationList(visitMatch.raw_agencies) : [];
      const visitCount = visitMatch ? visitMatch.visit_count : 0;

      totalKmSum += totalKm;
      totalPayableSum += conveyance;
      if (visitCount > 0) {
        totalVisitsSum += visitCount;
        verifiedDaysCount++;
      }

      return {
        "Date": dateStr,
        "Executive Name": execName,
        "Day Start Odometer (KM)": start > 0 ? start : '--',
        "Day End Odometer (KM)": end > 0 ? end : '--',
        "Total Day Distance (KM)": totalKm,
        "Rate Per KM (INR)": `₹${rate.toFixed(2)}`,
        "Total Payable (INR)": `₹${conveyance.toLocaleString('en-IN')}`,
        "Visits Logged": visitCount > 0 ? `${visitCount} Visits` : '0 Visits',
        "Cities / Towns Visited": cities.length > 0 ? cities.join(', ') : 'Direct Conveyance / Travel',
        "Specific Areas Covered": areas.length > 0 ? areas.join(', ') : (cities.length > 0 ? 'Town Center / Main Market' : '--'),
        "Agencies Visited Details": agencies.length > 0 ? agencies.join(', ') : 'None',
        "Audit Status": visitCount > 0 ? `✅ Verified (${visitCount} Visits in ${cities.slice(0, 3).join(', ')})` : '⚠️ No Visits Logged (Direct Travel)'
      };
    });

    if (formatted.length > 0) {
      formatted.push({
        "Date": "TOTAL SUMMARY",
        "Executive Name": `${formatted.length} Day(s)`,
        "Day Start Odometer (KM)": "",
        "Day End Odometer (KM)": "",
        "Total Day Distance (KM)": `${totalKmSum} KM`,
        "Rate Per KM (INR)": "₹3.00",
        "Total Payable (INR)": `₹${totalPayableSum.toLocaleString('en-IN')}`,
        "Visits Logged": `${totalVisitsSum} Visits Total`,
        "Cities / Towns Visited": `${verifiedDaysCount} of ${formatted.length} Days Verified with Visits`,
        "Specific Areas Covered": "",
        "Agencies Visited Details": "",
        "Audit Status": verifiedDaysCount === formatted.length ? "✅ All Days 100% Verified" : `⚠️ ${formatted.length - verifiedDaysCount} Day(s) Without Visit Logs`
      });
    }

    const ws = XLSX.utils.json_to_sheet(formatted);
    ws['!cols'] = [
      { wch: 14 }, // Date
      { wch: 20 }, // Executive Name
      { wch: 18 }, // Day Start Odometer (KM)
      { wch: 18 }, // Day End Odometer (KM)
      { wch: 20 }, // Total Day Distance (KM)
      { wch: 15 }, // Rate Per KM (INR)
      { wch: 18 }, // Total Payable (INR)
      { wch: 16 }, // Visits Logged
      { wch: 35 }, // Cities / Towns Visited
      { wch: 45 }, // Specific Areas Covered
      { wch: 60 }, // Agencies Visited Details
      { wch: 35 }  // Audit Status
    ];

    const wb = XLSX.utils.book_new();
    const sheetName = month && month !== 'all' ? `Conveyance_${month}` : "Conveyance Report";
    XLSX.utils.book_append_sheet(wb, ws, sheetName.substring(0, 31));
    const buf = XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' });

    const filename = month && month !== 'all'
      ? `Travelx_Conveyance_Report_${month}.xlsx`
      : 'Travelx_Daywise_Conveyance_Report.xlsx';

    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
    res.send(buf);
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// SPA Fallback Route for Client-side Routing (Express v5 compatible)
app.use((req, res) => {
  const urlPath = (req.path || '').toLowerCase();
  if (
    urlPath.startsWith('/api') ||
    urlPath.startsWith('/assets') ||
    urlPath.endsWith('.js') ||
    urlPath.endsWith('.css') ||
    urlPath.endsWith('sw.js') ||
    urlPath.endsWith('.map')
  ) {
    return res.status(404).type('text/plain').send('Not found');
  }
  const distIndex = path.join(__dirname, 'dist', 'index.html');
  const parentDistIndex = path.join(__dirname, '../dist', 'index.html');
  const clientDistIndex = path.join(__dirname, 'client', 'dist', 'index.html');
  const parentClientDistIndex = path.join(__dirname, '../client', 'dist', 'index.html');

  if (fs.existsSync(distIndex)) {
    res.sendFile(distIndex);
  } else if (fs.existsSync(parentDistIndex)) {
    res.sendFile(parentDistIndex);
  } else if (fs.existsSync(clientDistIndex)) {
    res.sendFile(clientDistIndex);
  } else if (fs.existsSync(parentClientDistIndex)) {
    res.sendFile(parentClientDistIndex);
  } else {
    res.send(`<!DOCTYPE html><html><head><title>Travelx CRM</title></head><body style="background:#0f172a;color:#f8fafc;font-family:sans-serif;text-align:center;padding:50px;"><h1>✈️ Travelx CRM Server Active</h1></body></html>`);
  }
});

// Start Express server after DB init and restore are complete
async function startServer() {
  try {
    console.log('[Startup] 1. Initializing database schema...');
    await initDb();
    console.log('[Startup] 2. Checking database health and syncing cloud backup...');
    const countRow = await dbGet('SELECT COUNT(*) as count FROM agents');
    const visitRow = await dbGet('SELECT COUNT(*) as count FROM marketing_visits');
    const isColdBoot = (!countRow || countRow.count === 0) && (!visitRow || visitRow.count === 0);
    if (isColdBoot) {
      console.log('[Startup] ⚠️ DB is empty. Restoring master cloud backup from GitHub...');
      await restoreFromGitHub(db, dbRun, dbAll);
    } else {
      console.log(`[Startup] 🛡️ DB is healthy (${countRow.count} agents, ${visitRow.count} visits). Running safe non-destructive sync...`);
      await restoreFromGitHub(db, dbRun, dbAll, { nonDestructive: true });
    }
    const finalCount = await dbGet('SELECT COUNT(*) as count FROM agents');
    if (!finalCount || finalCount.count === 0) {
      console.log('[Startup] ⚠️ DB is empty after all restore attempts. Loading fallback seed...');
      if (typeof seedDatabase === 'function') await seedDatabase();
    }
    console.log('[Startup] 3. Database successfully initialized & protected.');
    await ensureAuthSchemaAndUsers(dbRun, dbGet);
    console.log('[Startup] 4. Authentication & access control ready (bikram account disabled).');

    app.listen(PORT, '0.0.0.0', () => {
      console.log(`Travelx CRM Backend running on port ${PORT}`);

      // Auto-backup every 30 minutes — keeps GitHub in sync
      const BACKUP_INTERVAL_MS = 30 * 60 * 1000;
      setInterval(async () => {
        console.log('[AutoBackup] ⏰ Scheduled 30-min backup running...');
        try {
          await backupToGitHub(db);
          console.log('[AutoBackup] ✅ 30-min backup complete!');
        } catch (err) {
          console.error('[AutoBackup] ❌ Error:', err.message);
        }
      }, BACKUP_INTERVAL_MS);

      console.log('[AutoBackup] ✅ Auto-backup scheduler started (every 30 min)!');
    });
  } catch (err) {
    console.error('[Startup] ❌ Fatal error starting server:', err);
  }
}

startServer();
