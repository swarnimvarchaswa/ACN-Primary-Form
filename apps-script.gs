/**
 * ACN – Agent Business Profile → Google Sheet backend
 *
 * Paste this into Extensions → Apps Script of your Google Sheet, then
 * Deploy → New deployment → Web app (Execute as: Me, Who has access: Anyone).
 *
 * - "Responses" tab: one row per form session, updated after every step
 *   (so you also see people who dropped off midway — Status = in_progress).
 * - "Projects" tab: put project names in column A (row 1 = header "Project").
 *   The form loads this list for the project search.
 */

const RESPONSES = 'Responses';
const PROJECTS = 'Projects';

const COLUMNS = [
  ['startedAt', 'Started At'],
  ['sessionId', 'Session ID'],
  ['status', 'Status'],
  ['cpId', 'CP ID'],
  ['agentName', 'Agent Name'],
  ['lastStep', 'Last Step'],
  ['mobile', 'Mobile'],
  ['zones', 'Operating Zones'],
  ['segments', 'Business Segments'],
  ['projects', 'Active Projects'],
  ['channels', 'Marketing Channels'],
  ['management', 'Marketing Managed By'],
  ['spend', 'Monthly Marketing Spend'],
  ['crm', 'CRM'],
  ['skipped', 'Skipped Questions'],
  ['source', 'Source'],
  ['updatedAt', 'Updated At'],
  ['userAgent', 'Device'],
  ['acnPrimaryAware', 'Aware of ACN Primary'], // added later — kept last so existing columns don't shift
];

function doPost(e) {
  const lock = LockService.getScriptLock();
  lock.waitLock(15000);
  try {
    const data = JSON.parse(e.postData.contents);
    if (!data.sessionId) return json({ ok: false, error: 'missing sessionId' });

    const sh = sheet_(RESPONSES, COLUMNS.map(c => c[1]));
    const headers = COLUMNS.map(c => c[1]);
    const current = sh.getRange(1, 1, 1, headers.length).getValues()[0];
    if (current.join('|') !== headers.join('|')) sh.getRange(1, 1, 1, headers.length).setValues([headers]).setFontWeight('bold');
    const row = COLUMNS.map(([key]) => clean_(data[key]));

    const last = sh.getLastRow();
    let rowIndex = -1;
    if (last > 1) {
      const ids = sh.getRange(2, 2, last - 1, 1).getValues().flat();
      const i = ids.indexOf(data.sessionId);
      if (i > -1) rowIndex = i + 2;
    }
    if (rowIndex > -1) {
      row[0] = sh.getRange(rowIndex, 1).getValue(); // keep original Started At
      sh.getRange(rowIndex, 1, 1, row.length).setValues([row]);
    } else {
      sh.appendRow(row);
    }
    return json({ ok: true });
  } catch (err) {
    return json({ ok: false, error: String(err) });
  } finally {
    lock.releaseLock();
  }
}

function doGet(e) {
  if (e && e.parameter && e.parameter.action === 'projects') {
    const sh = sheet_(PROJECTS, ['Project']);
    const last = sh.getLastRow();
    const projects = last > 1
      ? sh.getRange(2, 1, last - 1, 1).getValues().flat().map(String).map(s => s.trim()).filter(Boolean)
      : [];
    return json({ projects });
  }
  return json({ ok: true });
}

function sheet_(name, headers) {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  let sh = ss.getSheetByName(name);
  if (!sh) {
    sh = ss.insertSheet(name);
    sh.appendRow(headers);
    sh.setFrozenRows(1);
    sh.getRange(1, 1, 1, headers.length).setFontWeight('bold');
  }
  return sh;
}

// Store everything as text and block spreadsheet formula injection ("=", "+91…", etc.)
function clean_(v) {
  if (v === undefined || v === null) return '';
  const s = String(v).slice(0, 2000);
  return /^[=+\-@]/.test(s) ? "'" + s : s;
}

function json(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj)).setMimeType(ContentService.MimeType.JSON);
}
