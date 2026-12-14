/**
 * Google Sheets <-> Progress Tracker API.
 * Bind this script to your spreadsheet (Extensions > Apps Script).
 * Script property required: PASSWORD  (Project Settings > Script properties)
 */
const SHEETS = {
  Titles:   ["id","name","codename","total","translated","published","ourStatus","origStatus","origUrl","siteUrl","collab","started","updated"],
  Chapters: ["id","titleId","number","clean","translate","type","beta"], // stage values: 0 = not started, 1 = in progress, 2 = done
  Tasks:    ["id","text","done","t"],
  Log:      ["id","t","text"]
};
const TEXT_COLS = { Titles: [12, 13], Tasks: [4], Log: [2] }; // keep timestamps as plain text

// Run once manually: creates sheets and headers.
function setup() {
  const ss = SpreadsheetApp.getActive();
  Object.keys(SHEETS).forEach(name => {
    const cols = SHEETS[name];
    const sh = ss.getSheetByName(name) || ss.insertSheet(name);
    sh.getRange(1, 1, 1, cols.length).setValues([cols]).setFontWeight("bold");
    sh.setFrozenRows(1);
    (TEXT_COLS[name] || []).forEach(c => sh.getRange(1, c, sh.getMaxRows(), 1).setNumberFormat("@"));
  });
}

// Returns the tab, creating it (with headers) if it is missing.
function ensureSheet(name) {
  const cols = SHEETS[name], ss = SpreadsheetApp.getActive();
  let sh = ss.getSheetByName(name), fresh = false;
  if (!sh) { sh = ss.insertSheet(name); sh.setFrozenRows(1); fresh = true; }
  if (sh.getMaxColumns() < cols.length) sh.insertColumnsAfter(sh.getMaxColumns(), cols.length - sh.getMaxColumns());
  const head = sh.getRange(1, 1, 1, cols.length);           // keep the header row in step with the script
  const changed = head.getValues()[0].join("|") !== cols.join("|");
  if (changed) head.setValues([cols]).setFontWeight("bold");
  if (fresh || changed)                                      // dates and timestamps stay plain text
    (TEXT_COLS[name] || []).forEach(c => sh.getRange(1, c, sh.getMaxRows(), 1).setNumberFormat("@"));
  return sh;
}

// Auto-fill an id when you add a row by hand in the sheet.
function onEdit(e) {
  const sh = e.range.getSheet();
  if (!SHEETS[sh.getName()]) return;
  for (let r = Math.max(2, e.range.getRow()); r <= e.range.getLastRow(); r++) {
    const idCell = sh.getRange(r, 1);
    if (idCell.getValue() !== "") continue;
    const row = sh.getRange(r, 1, 1, SHEETS[sh.getName()].length).getValues()[0];
    if (row.some(v => v !== "")) idCell.setValue(Utilities.getUuid());
  }
}

const VERSION = "2026-12-13-v4";

// Open the web app URL in a browser: if you see this JSON, the NEW code is deployed.
function doGet() {
  return ContentService.createTextOutput(JSON.stringify({ app: "progress-tracker", version: VERSION, chapterColumns: SHEETS.Chapters }))
    .setMimeType(ContentService.MimeType.JSON);
}

function doPost(e) {
  let out;
  try {
    const req = JSON.parse(e.postData.contents);
    const pw = PropertiesService.getScriptProperties().getProperty("PASSWORD");
    if (!pw || req.pw !== pw) throw new Error("auth");
    out = handle(req);
  } catch (err) {
    out = { error: err.message };
  }
  return ContentService.createTextOutput(JSON.stringify(out)).setMimeType(ContentService.MimeType.JSON);
}

function handle(req) {
  if (req.action === "read") return readAll();
  if (!SHEETS[req.sheet]) throw new Error("bad sheet");
  const lock = LockService.getScriptLock();
  lock.waitLock(10000);
  try {
    const sh = ensureSheet(req.sheet);
    const cols = SHEETS[req.sheet];
    const last = sh.getLastRow();
    const ids = last < 2 ? [] : sh.getRange(2, 1, last - 1, 1).getValues().flat().map(String);
    if (req.action === "upsert") {
      if (!req.row || !req.row.id) throw new Error("no id");
      if (req.sheet === "Chapters" && last >= 2 && !ids.includes(String(req.row.id))) {   // only for NEW chapters   // never allow two chapters with the same number in one title
        const rows = sh.getRange(2, 1, last - 1, 3).getValues();
        if (rows.some(r => String(r[0]) !== String(req.row.id) && String(r[1]) === String(req.row.titleId) && Number(r[2]) === Number(req.row.number)))
          throw new Error("duplicate chapter");
      }
      const values = cols.map(c => req.row[c] === undefined ? "" : req.row[c]);
      const i = ids.indexOf(String(req.row.id));
      if (i >= 0) sh.getRange(i + 2, 1, 1, cols.length).setValues([values]);
      else sh.appendRow(values);
      return { ok: true };
    }
    if (req.action === "delete") {
      for (let i = ids.length - 1; i >= 0; i--) if (ids[i] === String(req.id)) sh.deleteRow(i + 2);  // all rows with this id
      return { ok: true };
    }
    throw new Error("bad action");
  } finally {
    lock.releaseLock();
  }
}

function readAll() {
  const ss = SpreadsheetApp.getActive();
  const out = {};
  Object.keys(SHEETS).forEach(name => {
    const sh = ss.getSheetByName(name);
    const cols = SHEETS[name];
    out[name] = [];
    if (!sh || sh.getLastRow() < 2) return;
    sh.getRange(2, 1, sh.getLastRow() - 1, cols.length).getValues().forEach(row => {
      if (row[0] === "") return;
      const o = {};
      cols.forEach((c, i) => { o[c] = row[i] instanceof Date ? row[i].toISOString() : row[i]; });
      out[name].push(o);
    });
  });
  out._schema = SHEETS; out._version = VERSION;   // lets the site detect an outdated deployment
  return out;
}
