// ============================================================
//  UCET Backend — server.js
//  Stack: Node.js + Express + Turso (libsql) + pdfkit + archiver
//  Run:   npm install && node server.js
// ============================================================

require('dotenv').config();
const express      = require('express');
const cors         = require('cors');
const jwt          = require('jsonwebtoken');
const { createClient } = require('@libsql/client');
const PDFDocument  = require('pdfkit');
const archiver     = require('archiver');
const path         = require('path');
const fs           = require('fs');

const app  = express();
const PORT = process.env.PORT || 3001;
const JWT_SECRET     = process.env.JWT_SECRET || 'ucet_secret';
const ADMIN_EMAIL    = process.env.ADMIN_EMAIL;
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD;

// ── Middleware ──────────────────────────────────────────────
app.use(cors({ origin: '*', credentials: true }));
app.use(express.json({ limit: '10mb' }));
app.use(express.static(path.join(__dirname, 'public')));

// ── Turso Database Setup ────────────────────────────────────
const db = createClient({
  url:       process.env.TURSO_URL,
  authToken: process.env.TURSO_TOKEN,
});

async function initDb() {
  await db.executeMultiple(`
    CREATE TABLE IF NOT EXISTS submissions (
      id          INTEGER PRIMARY KEY AUTOINCREMENT,
      name        TEXT    NOT NULL,
      dept        TEXT    NOT NULL,
      college     TEXT    NOT NULL,
      regno       TEXT    NOT NULL,
      college_name TEXT   DEFAULT '',
      answers     TEXT    NOT NULL,
      questions   TEXT    NOT NULL,
      score       INTEGER NOT NULL,
      total       INTEGER NOT NULL,
      time_taken  INTEGER NOT NULL,
      tab_switches INTEGER DEFAULT 0,
      copy_attempts INTEGER DEFAULT 0,
      blocked     INTEGER DEFAULT 0,
      test_date   TEXT    NOT NULL,
      submitted_at TEXT   NOT NULL,
      status      TEXT    DEFAULT 'completed',
      is_malpractice INTEGER DEFAULT 0
    );
    CREATE TABLE IF NOT EXISTS malpractice_events (
      id            INTEGER PRIMARY KEY AUTOINCREMENT,
      submission_id INTEGER,
      event_type    TEXT NOT NULL,
      question_no   INTEGER,
      occurred_at   TEXT NOT NULL,
      FOREIGN KEY(submission_id) REFERENCES submissions(id)
    );
    CREATE TABLE IF NOT EXISTS registered_candidates (
      id      INTEGER PRIMARY KEY AUTOINCREMENT,
      name    TEXT NOT NULL,
      regno   TEXT NOT NULL,
      UNIQUE(name, regno)
    );
    CREATE TABLE IF NOT EXISTS active_sessions (
      session_id  TEXT PRIMARY KEY,
      name        TEXT NOT NULL,
      dept        TEXT NOT NULL,
      college     TEXT NOT NULL,
      regno       TEXT NOT NULL,
      college_name TEXT DEFAULT '',
      started_at  TEXT NOT NULL,
      heartbeat   TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS settings (
      key   TEXT PRIMARY KEY,
      value TEXT
    );
  `);

  // ── Migrate existing DB: add new columns if missing ─────────
  try { await db.execute({ sql: "ALTER TABLE submissions ADD COLUMN status TEXT DEFAULT 'completed'", args: [] }); } catch (_) {}
  try { await db.execute({ sql: "ALTER TABLE submissions ADD COLUMN is_malpractice INTEGER DEFAULT 0", args: [] }); } catch (_) {}
  // Backfill: any blocked=1 record that has no status yet → mark restricted
  await db.execute({ sql: "UPDATE submissions SET status='restricted', is_malpractice=1 WHERE blocked=1 AND (status IS NULL OR status='')", args: [] });
}

// ── Auth Middleware ─────────────────────────────────────────
function requireAuth(req, res, next) {
  const auth = req.headers.authorization;
  if (!auth || !auth.startsWith('Bearer ')) return res.status(401).json({ error: 'Unauthorized' });
  try {
    const payload = jwt.verify(auth.slice(7), JWT_SECRET);
    req.admin = payload;
    next();
  } catch {
    res.status(401).json({ error: 'Token invalid or expired' });
  }
}

// ── Helpers ─────────────────────────────────────────────────
function fmtTime(secs) {
  const m = Math.floor(secs / 60), s = secs % 60;
  return `${String(m).padStart(2,'0')}:${String(s).padStart(2,'0')}`;
}

function gradeLabel(pct) {
  if (pct >= 85) return 'Outstanding';
  if (pct >= 70) return 'Excellent';
  if (pct >= 55) return 'Good';
  if (pct >= 40) return 'Average';
  return 'Needs Improvement';
}

function rowsToObjects(result) {
  if (!result.rows || result.rows.length === 0) return [];
  return result.rows.map(row => {
    const obj = {};
    result.columns.forEach((col, i) => { obj[col] = row[i]; });
    return obj;
  });
}

// ============================================================
//  ROUTES
// ============================================================

app.get('/api/health', (req, res) => {
  res.json({ status: 'ok', timestamp: new Date().toISOString() });
});

app.post('/api/auth/login', (req, res) => {
  const { email, password } = req.body;
  if (email !== ADMIN_EMAIL || password !== ADMIN_PASSWORD) {
    return res.status(401).json({ error: 'Invalid email or password' });
  }
  const token = jwt.sign({ email, role: 'admin' }, JWT_SECRET, { expiresIn: '12h' });
  res.json({ token, expiresIn: 43200 });
});

app.get('/api/auth/verify', requireAuth, (req, res) => {
  res.json({ valid: true, admin: req.admin });
});

app.get('/api/settings/college', async (req, res) => {
  const result = await db.execute({ sql: 'SELECT value FROM settings WHERE key = ?', args: ['college_name'] });
  const rows = rowsToObjects(result);
  res.json({ collegeName: rows[0] ? rows[0].value : '' });
});

app.post('/api/settings/college', requireAuth, async (req, res) => {
  const { collegeName } = req.body;
  if (!collegeName) return res.status(400).json({ error: 'College name required' });
  await db.execute({ sql: 'INSERT OR REPLACE INTO settings(key,value) VALUES(?,?)', args: ['college_name', collegeName] });
  res.json({ success: true, collegeName });
});

app.post('/api/candidates/check', async (req, res) => {
  const { name, regno } = req.body;
  const result = await db.execute({
    sql: 'SELECT id FROM registered_candidates WHERE LOWER(name)=LOWER(?) AND LOWER(regno)=LOWER(?)',
    args: [name?.trim(), regno?.trim()]
  });
  res.json({ registered: result.rows.length > 0 });
});

app.post('/api/candidates/register', async (req, res) => {
  const { name, regno } = req.body;
  try {
    await db.execute({
      sql: 'INSERT INTO registered_candidates(name,regno) VALUES(?,?)',
      args: [name.trim().toLowerCase(), regno.trim().toLowerCase()]
    });
    res.json({ success: true });
  } catch (e) {
    res.status(409).json({ error: 'Already registered' });
  }
});

app.delete('/api/candidates/register', requireAuth, async (req, res) => {
  const { name, regno } = req.body;
  await db.execute({
    sql: 'DELETE FROM registered_candidates WHERE LOWER(name)=LOWER(?) AND LOWER(regno)=LOWER(?)',
    args: [name?.trim(), regno?.trim()]
  });
  res.json({ success: true });
});

// ── Clear submissions by date ───────────────────────────────
app.delete('/api/submissions/clear', requireAuth, async (req, res) => {
  const { date } = req.body;
  if (!date) return res.status(400).json({ error: 'date required' });
  await db.execute({
    sql: 'DELETE FROM malpractice_events WHERE submission_id IN (SELECT id FROM submissions WHERE test_date=?)',
    args: [date]
  });
  await db.execute({ sql: 'DELETE FROM submissions WHERE test_date=?', args: [date] });
  res.json({ success: true });
});

// ── Clear ALL submissions ───────────────────────────────────
app.delete('/api/submissions/clear-all', requireAuth, async (req, res) => {
  await db.execute({ sql: 'DELETE FROM malpractice_events', args: [] });
  await db.execute({ sql: 'DELETE FROM submissions', args: [] });
  await db.execute({ sql: 'DELETE FROM registered_candidates', args: [] });
  res.json({ success: true });
});

app.post('/api/sessions/start', async (req, res) => {
  const { sessionId, name, dept, college, regno, collegeName } = req.body;
  const now = new Date().toISOString();
  await db.execute({
    sql: `INSERT OR REPLACE INTO active_sessions(session_id,name,dept,college,regno,college_name,started_at,heartbeat) VALUES(?,?,?,?,?,?,?,?)`,
    args: [sessionId, name, dept, college, regno, collegeName || '', now, now]
  });
  res.json({ success: true });
});

app.post('/api/sessions/heartbeat', async (req, res) => {
  const { sessionId } = req.body;
  await db.execute({ sql: 'UPDATE active_sessions SET heartbeat=? WHERE session_id=?', args: [new Date().toISOString(), sessionId] });
  res.json({ success: true });
});

app.delete('/api/sessions/:sessionId', async (req, res) => {
  await db.execute({ sql: 'DELETE FROM active_sessions WHERE session_id=?', args: [req.params.sessionId] });
  res.json({ success: true });
});

app.get('/api/sessions/active', requireAuth, async (req, res) => {
  const cutoff = new Date(Date.now() - 20000).toISOString();
  const result = await db.execute({ sql: 'SELECT * FROM active_sessions WHERE heartbeat > ? ORDER BY started_at ASC', args: [cutoff] });
  res.json({ sessions: rowsToObjects(result) });
});

app.post('/api/submissions', async (req, res) => {
  const { name, dept, college, regno, collegeName, answers, questions, score, total, timeTaken, tabSwitches, copyAttempts, blocked, testDate, malpracticeEvents, sessionId } = req.body;
  const now = new Date().toISOString();
  const isMalpractice = blocked ? 1 : 0;
  const status = blocked ? 'restricted' : 'completed';
  const result = await db.execute({
    sql: `INSERT INTO submissions (name,dept,college,regno,college_name,answers,questions,score,total,time_taken,tab_switches,copy_attempts,blocked,test_date,submitted_at,status,is_malpractice) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    args: [name, dept, college, regno, collegeName||'', JSON.stringify(answers), JSON.stringify(questions), score, total, timeTaken, tabSwitches||0, copyAttempts||0, blocked?1:0, testDate||now.split('T')[0], now, status, isMalpractice]
  });
  const submissionId = result.lastInsertRowid;
  if (Array.isArray(malpracticeEvents) && malpracticeEvents.length > 0) {
    for (const ev of malpracticeEvents) {
      await db.execute({ sql: `INSERT INTO malpractice_events(submission_id,event_type,question_no,occurred_at) VALUES(?,?,?,?)`, args: [submissionId, ev.type, ev.questionNo, ev.occurredAt] });
    }
  }
  if (sessionId) await db.execute({ sql: 'DELETE FROM active_sessions WHERE session_id=?', args: [sessionId] });
  res.json({ success: true, submissionId });
});

app.get('/api/submissions', requireAuth, async (req, res) => {
  const { date } = req.query;
  const result = date
    ? await db.execute({ sql: 'SELECT * FROM submissions WHERE test_date=? ORDER BY score DESC, time_taken ASC', args: [date] })
    : await db.execute({ sql: 'SELECT * FROM submissions ORDER BY test_date DESC, score DESC', args: [] });
  const subs = rowsToObjects(result);
  const final = [];
  for (const s of subs) {
    const evResult = await db.execute({ sql: 'SELECT * FROM malpractice_events WHERE submission_id=? ORDER BY occurred_at ASC', args: [s.id] });
    final.push({
      ...s,
      answers: JSON.parse(s.answers||'{}'),
      questions: JSON.parse(s.questions||'[]'),
      malpracticeEvents: rowsToObjects(evResult),
      blocked: s.blocked===1,
      status: s.status || (s.blocked===1 ? 'restricted' : 'completed'),
      isMalpractice: s.is_malpractice===1 || s.blocked===1
    });
  }
  res.json({ submissions: final });
});

// ── Mark submission as restricted (malpractice) — NO DATA DELETED ──
app.delete('/api/submissions/:id', requireAuth, async (req, res) => {
  const id = parseInt(req.params.id);
  await db.execute({
    sql: "UPDATE submissions SET status='restricted', is_malpractice=1, blocked=1 WHERE id=?",
    args: [id]
  });
  res.json({ success: true, message: 'User marked as restricted. Data preserved.' });
});

// ── Explicitly mark/unmark malpractice status ───────────────
app.patch('/api/submissions/:id/malpractice', requireAuth, async (req, res) => {
  const id = parseInt(req.params.id);
  const { isMalpractice } = req.body;
  const status = isMalpractice ? 'restricted' : 'completed';
  await db.execute({
    sql: "UPDATE submissions SET status=?, is_malpractice=?, blocked=? WHERE id=?",
    args: [status, isMalpractice ? 1 : 0, isMalpractice ? 1 : 0, id]
  });
  res.json({ success: true, status });
});

app.get('/api/submissions/stats', requireAuth, async (req, res) => {
  const { date } = req.query;
  const where = date ? `WHERE test_date='${date}'` : '';
  const totalRes   = await db.execute({ sql: `SELECT COUNT(*) as c FROM submissions ${where}`, args: [] });
  const blockedRes = await db.execute({ sql: `SELECT COUNT(*) as c FROM submissions ${where} ${date?'AND':'WHERE'} blocked=1`, args: [] });
  const avgRes     = await db.execute({ sql: `SELECT AVG(CAST(score AS REAL)/total*100) as a FROM submissions ${where}`, args: [] });
  res.json({ total: rowsToObjects(totalRes)[0]?.c||0, blocked: rowsToObjects(blockedRes)[0]?.c||0, avgPercent: Math.round(rowsToObjects(avgRes)[0]?.a||0) });
});

app.get('/api/report/download', requireAuth, async (req, res) => {
  const { date } = req.query;
  if (!date) return res.status(400).json({ error: 'date param required (YYYY-MM-DD)' });
  const result = await db.execute({ sql: 'SELECT * FROM submissions WHERE test_date=? ORDER BY name ASC', args: [date] });
  const subs = rowsToObjects(result);
  if (subs.length === 0) return res.status(404).json({ error: `No submissions found for ${date}` });
  const settingRes = await db.execute({ sql: "SELECT value FROM settings WHERE key='college_name'", args: [] });
  const collegeName = rowsToObjects(settingRes)[0]?.value || 'UCET';
  res.setHeader('Content-Type', 'application/zip');
  res.setHeader('Content-Disposition', `attachment; filename="UCET_Report_${date}.zip"`);
  const archive = archiver('zip', { zlib: { level: 9 } });
  archive.on('error', err => { throw err; });
  archive.pipe(res);
  for (const sub of subs) {
    const answers = JSON.parse(sub.answers||'{}');
    const questions = JSON.parse(sub.questions||'[]');
    const evRes = await db.execute({ sql: 'SELECT * FROM malpractice_events WHERE submission_id=? ORDER BY occurred_at ASC', args: [sub.id] });
    const pdfBuffer = await buildStudentPDF(sub, answers, questions, rowsToObjects(evRes), collegeName, date);
    const safeName = sub.name.replace(/[^a-zA-Z0-9 _-]/g,'').trim().replace(/\s+/g,'_');
    archive.append(pdfBuffer, { name: `${safeName}_${sub.regno}.pdf` });
  }
  await archive.finalize();
});

function buildStudentPDF(sub, answers, questions, malpracticeEvents, collegeName, date) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    const doc = new PDFDocument({ size: 'A4', margin: 50, bufferPages: true });
    doc.on('data', c => chunks.push(c));
    doc.on('end', () => resolve(Buffer.concat(chunks)));
    doc.on('error', reject);
    const score = sub.score, total = sub.total||20;
    const pct = Math.round((score/total)*100), grade = gradeLabel(pct);
    const isFlag = sub.blocked===1||sub.tab_switches>0||sub.copy_attempts>0;
    const submissionStatus = isFlag ? 'Restricted' : 'Completed';
    const scoreColor = pct>=70?[0,180,100]:pct>=40?[220,150,0]:[220,50,50];
    const W = 495;
    doc.rect(0,0,595,110).fill([10,15,30]);
    doc.fillColor([0,194,255]).font('Helvetica-Bold').fontSize(9).text('UCET · TECHNICAL APTITUDE TEST',50,22,{characterSpacing:1.5});
    doc.fillColor('white').fontSize(20).font('Helvetica-Bold').text(sub.name,50,38);
    doc.fillColor([180,190,210]).fontSize(10).font('Helvetica').text(`${sub.dept}  ·  ${sub.college}  ·  Reg: ${sub.regno}`,50,62);
    doc.text(`Date: ${date}  ·  College: ${collegeName}`,50,78);
    doc.fillColor(scoreColor).font('Helvetica-Bold').fontSize(36).text(`${score}/${total}`,420,28,{width:125,align:'right'});
    doc.fillColor([180,190,210]).fontSize(11).font('Helvetica').text(`${pct}%  —  ${grade}`,370,72,{width:175,align:'right'});
    doc.moveDown(4);
    const stats=[{label:'Score',value:`${score}/${total}`},{label:'Percentage',value:`${pct}%`},{label:'Time Taken',value:fmtTime(sub.time_taken)},{label:'Grade',value:grade},{label:'Status',value:submissionStatus}];
    const cellW=W/stats.length, rowY=doc.y;
    stats.forEach((st,i)=>{
      const x=50+i*cellW;
      doc.rect(x,rowY,cellW,52).fill(i%2===0?[245,247,252]:[238,242,250]);
      doc.fillColor([120,140,170]).fontSize(8).font('Helvetica-Bold').text(st.label.toUpperCase(),x+6,rowY+8,{width:cellW-12,align:'center',characterSpacing:0.8});
      const valColor=st.label==='Status'?(isFlag?[180,40,40]:[0,130,80]):[20,30,50];
      doc.fillColor(valColor).fontSize(13).font('Helvetica-Bold').text(st.value,x+6,rowY+24,{width:cellW-12,align:'center'});
    });
    doc.y=rowY+60;
    if(isFlag){
      doc.moveDown(0.5);
      doc.rect(50,doc.y,W,18).fill([200,30,30]);
      doc.fillColor('white').fontSize(9).font('Helvetica-Bold').text('MALPRACTICE REPORT',56,doc.y+4,{characterSpacing:1});
      doc.y+=22;
      [['Tab Switches',sub.tab_switches],['Copy Attempts',sub.copy_attempts],['Disqualified',sub.blocked?'Yes':'No']].forEach(([lbl,val],i)=>{
        const y=doc.y;
        doc.rect(50,y,W,22).fill(i%2===0?[255,245,245]:[255,238,238]);
        doc.fillColor([100,40,40]).fontSize(10).font('Helvetica').text(lbl,60,y+5);
        doc.fillColor([180,30,30]).font('Helvetica-Bold').text(String(val),300,y+5,{width:240,align:'right'});
        doc.y=y+22;
      });
      if(malpracticeEvents&&malpracticeEvents.length>0){
        doc.moveDown(0.5);
        doc.fillColor([140,30,30]).fontSize(9).font('Helvetica-Bold').text('INCIDENT LOG',50,doc.y,{characterSpacing:1});
        doc.moveDown(0.3);
        malpracticeEvents.forEach((ev,i)=>{
          const y=doc.y;
          const evTime=new Date(ev.occurred_at).toLocaleTimeString('en-IN',{hour12:true});
          const evDate=new Date(ev.occurred_at).toLocaleDateString('en-IN');
          const reason=ev.event_type==='tab_switch'?'Tab Switch / Window Change':ev.event_type==='copy_attempt'?'Copy / Cut Attempt':ev.event_type==='screenshot_attempt'?'Screenshot Attempt':ev.event_type;
          doc.rect(50,y,W,28).fill(i%2===0?[255,240,240]:[255,232,232]);
          doc.fillColor([160,30,30]).fontSize(9).font('Helvetica-Bold').text(`#${i+1}`,58,y+9);
          doc.fillColor([80,20,20]).font('Helvetica').fontSize(9).text(reason,80,y+4);
          doc.fillColor([120,40,40]).fontSize(8).text(`Q.No: ${ev.question_no!=null?ev.question_no:'N/A'}   |   Time: ${evTime}, ${evDate}`,80,y+16);
          doc.y=y+30;
        });
      }
    } else {
      doc.moveDown(0.5);
      doc.rect(50,doc.y,W,22).fill([230,250,240]);
      doc.fillColor([0,110,60]).fontSize(10).font('Helvetica-Bold').text('No malpractice detected — Clean submission',56,doc.y+6);
      doc.y+=26;
    }
    if(questions.length>0){
      doc.moveDown(0.6);
      if(doc.y>650)doc.addPage();
      doc.rect(50,doc.y,W,18).fill([20,30,55]);
      doc.fillColor('white').fontSize(9).font('Helvetica-Bold').text('QUESTION-BY-QUESTION ANALYSIS',56,doc.y+4,{characterSpacing:1});
      doc.y+=22;
      const cols={no:25,question:160,level:45,topic:60,selected:80,correct:80,result:45};
      const thY=doc.y;
      doc.rect(50,thY,W,20).fill([240,243,250]);
      let cx=50;
      [['#',cols.no],['Question',cols.question],['Level',cols.level],['Topic',cols.topic],['Your Answer',cols.selected],['Correct Answer',cols.correct],['Result',cols.result]].forEach(([label,w])=>{
        doc.fillColor([80,100,130]).fontSize(7.5).font('Helvetica-Bold').text(label,cx+3,thY+5,{width:w-6,align:'center',characterSpacing:0.5});
        cx+=w;
      });
      doc.y=thY+22;
      questions.forEach((q,qi)=>{
        if(doc.y>750)doc.addPage();
        const sel=answers[qi],isCorrect=sel===q.ans,isSkipped=sel===undefined||sel===null;
        const selText=isSkipped?'—':(q.opts&&q.opts[sel])||'?';
        const corrText=(q.opts&&q.opts[q.ans])||'?';
        const resultLbl=isSkipped?'Skip':isCorrect?'Correct':'Wrong';
        const rowBg=qi%2===0?[252,253,255]:[245,247,252];
        const resultCol=isSkipped?[150,150,150]:isCorrect?[0,130,80]:[180,30,30];
        const levelCol=q.level==='easy'?[0,130,80]:q.level==='medium'?[160,110,0]:[180,30,30];
        const rowH=26,rowY2=doc.y;
        doc.rect(50,rowY2,W,rowH).fill(rowBg);
        doc.rect(50,rowY2,3,rowH).fill(resultCol);
        cx=50;
        doc.fillColor([100,110,130]).fontSize(7.5).font('Helvetica-Bold').text(String(qi+1),cx+3,rowY2+9,{width:cols.no-6,align:'center'});cx+=cols.no;
        doc.fillColor([20,30,50]).fontSize(7).font('Helvetica').text(q.q||'',cx+3,rowY2+4,{width:cols.question-6,height:rowH-6,ellipsis:true});cx+=cols.question;
        doc.fillColor(levelCol).fontSize(7.5).font('Helvetica-Bold').text((q.level||'').toUpperCase(),cx+3,rowY2+9,{width:cols.level-6,align:'center'});cx+=cols.level;
        doc.fillColor([80,100,140]).fontSize(7).font('Helvetica').text(q.topic||'',cx+3,rowY2+9,{width:cols.topic-6,align:'center',ellipsis:true});cx+=cols.topic;
        doc.fillColor(isSkipped?[150,150,150]:isCorrect?[0,130,80]:[180,30,30]).fontSize(7).font(isCorrect?'Helvetica-Bold':'Helvetica').text(selText,cx+3,rowY2+4,{width:cols.selected-6,height:rowH-6,ellipsis:true});cx+=cols.selected;
        doc.fillColor([0,110,60]).fontSize(7).font('Helvetica-Bold').text(corrText,cx+3,rowY2+4,{width:cols.correct-6,height:rowH-6,ellipsis:true});cx+=cols.correct;
        doc.fillColor(resultCol).fontSize(7.5).font('Helvetica-Bold').text(resultLbl,cx+3,rowY2+9,{width:cols.result-6,align:'center'});
        doc.y=rowY2+rowH;
        doc.moveTo(50,doc.y).lineTo(545,doc.y).strokeColor([220,225,235]).lineWidth(0.5).stroke();
      });
    }
    const range=doc.bufferedPageRange();
    for(let i=range.start;i<range.start+range.count;i++){
      doc.switchToPage(i);
      doc.rect(0,805,595,37).fill([10,15,30]);
      doc.fillColor([100,120,160]).fontSize(8).font('Helvetica').text(`UCET  ·  Generated: ${new Date().toLocaleString('en-IN')}  ·  ${sub.name}  ·  Page ${i+1} of ${range.count}`,50,817,{width:W,align:'center'});
    }
    doc.end();
  });
}

// ============================================================
//  START SERVER
// ============================================================
initDb().then(() => {
  app.listen(PORT, () => {
    console.log(`\n✅ UCET Backend running on http://localhost:${PORT}`);
    console.log(`   Admin: ${ADMIN_EMAIL}`);
    console.log(`   DB:    Turso Cloud\n`);
  });
}).catch(err => {
  console.error('Failed to init DB:', err);
  process.exit(1);
});