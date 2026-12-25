import dbQuery from "../../../../../config/db/db.js";
import { HRMS_TABLES as T, MST_TABLES as M } from "../../../../../config/db/dbTables.js";

const TODAY_IST = `(NOW() AT TIME ZONE 'Asia/Kolkata')::date`;


const JOB_COLS = `
  j.docno, j.title, j.description, j.department, j.location, j.jobtype, j.opening,
  j.positions, j.filled, j.qualification, j.expmin, j.expmax, j.salmin, j.salmax, j.salper,
  j.skills, j.reason, j.priority,
  to_char(j.targetdt, 'YYYY-MM-DD') AS targetdt,
  (j.targetdt - ${TODAY_IST}) AS daysleft,
  j.status, j.slug, j.form, j.fields, j.userc, j.datec, j.usere, j.datee, j.approved, j.usera, j.datea, j.remark,
  (SELECT COUNT(*)::int FROM ${T.JOB_APPLICATION} WHERE jobdocno = j.docno AND isdel = FALSE) AS applied,
  (SELECT COALESCE(jsonb_object_agg(s.stage, s.total), '{}'::jsonb)
     FROM (SELECT stage, COUNT(*)::int AS total FROM ${T.JOB_APPLICATION}
           WHERE jobdocno = j.docno AND isdel = FALSE GROUP BY stage) s) AS stagecount
`;

const APP_COLS = `
  a.docno, a.appno, a.jobdocno, j.title AS jobtitle, j.status AS jobstatus,
  a.name, a.mobile, a.email, to_char(a.dob, 'YYYY-MM-DD') AS dob,
  date_part('year', age(a.dob))::int AS age, a.gender, a.address, a.city, a.qualification,
  a.exp, a.company, a.cursal, a.expsal, a.notice, a.skills,
  a.letter, a.resume, a.source, a.stage, a.answers, a.rejreason,
  a.userc, a.datec, a.usere, a.datee
`;

const JOB_FROM = `${T.JOB} j`;

// ── Jobs ────────────────────────────────────────────────────────────────────

export async function listJobs({ fromDate, toDate }) {
  const parts = ["j.isdel = FALSE"];
  const params = [];
  if (fromDate) {
    params.push(fromDate);
    parts.push(`(j.datec AT TIME ZONE 'Asia/Kolkata')::date >= $${params.length}::date`);
  }
  if (toDate) {
    params.push(toDate);
    parts.push(`(j.datec AT TIME ZONE 'Asia/Kolkata')::date <= $${params.length}::date`);
  }

  return dbQuery(
    `SELECT ${JOB_COLS}
     FROM ${JOB_FROM}
     WHERE ${parts.join(" AND ")}
     ORDER BY j.docno DESC`,
    params
  );
}

export async function getJob(docno) {
  const rows = await dbQuery(
    `SELECT ${JOB_COLS}
     FROM ${JOB_FROM}
     WHERE j.docno = $1 AND j.isdel = FALSE`,
    [docno]
  );
  return rows[0] || null;
}

export async function listPublishedJobs() {
  return dbQuery(
    `SELECT docno, slug, title, department, location, jobtype, qualification, expmin, expmax, salmin, salmax, salper, skills,
            positions - filled AS openings
     FROM ${T.JOB}
     WHERE isdel = FALSE AND status = 'published' AND approved = TRUE AND filled < positions
     ORDER BY datea DESC`
  );
}

export async function setJobSlug(docno, slug) {
  await dbQuery(`UPDATE ${T.JOB} SET slug = $2 WHERE docno = $1 AND isdel = FALSE`, [docno, slug]);
}

export async function getPublishedJobBySlug(slug) {
  const rows = await dbQuery(
    `SELECT docno, slug, title, description, department, location, jobtype, qualification,
            expmin, expmax, salmin, salmax, salper, skills, form, fields, status, approved, positions, filled
     FROM ${T.JOB}
     WHERE UPPER(TRIM(slug)) = UPPER(TRIM($1)) AND isdel = FALSE`,
    [slug]
  );
  return rows[0] || null;
}

/** Column order shared by insertJob / updateJob. */
function jobValues(job) {
  return [
    job.title, job.description, job.department, job.location, job.jobtype, job.opening,
    job.positions, job.qualification, job.expmin, job.expmax, job.salmin, job.salmax,
    job.skills, job.reason, job.priority, job.targetdt, JSON.stringify(job.form), job.salper, JSON.stringify(job.fields || {}),
  ];
}

export async function insertJob(job, status, username) {
  const rows = await dbQuery(
    `INSERT INTO ${T.JOB}
       (title, description, department, location, jobtype, opening, positions, qualification,
        expmin, expmax, salmin, salmax, skills, reason, priority, targetdt,
        form, salper, fields, status, approved, userc)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22)
     RETURNING docno`,
    [...jobValues(job), status, false, username]
  );
  return rows[0].docno;
}

/** Guarded: only while status is in `statuses`; resends for approval and clears an earlier reject. */
export async function updateJob(docno, statuses, status, job, username) {
  const rows = await dbQuery(
    `UPDATE ${T.JOB} SET
       title = $1, description = $2, department = $3, location = $4, jobtype = $5, opening = $6,
       positions = $7, qualification = $8, expmin = $9, expmax = $10, salmin = $11,
       salmax = $12, skills = $13, reason = $14, priority = $15, targetdt = $16,
       form = $17, salper = $18, fields = $19, usere = $20, datee = NOW(), status = $23, usera = NULL, datea = NULL, remark = NULL
     WHERE docno = $21 AND isdel = FALSE AND approved = FALSE AND status = ANY($22::text[])
     RETURNING docno`,
    [...jobValues(job), username, docno, statuses, status]
  );
  return rows.length > 0;
}

/** Super admin edit of an approved job: status, slug and approval audit stay. */
export async function updateApprovedJob(docno, job, username) {
  const rows = await dbQuery(
    `UPDATE ${T.JOB} SET
       title = $1, description = $2, department = $3, location = $4, jobtype = $5, opening = $6,
       positions = $7, qualification = $8, expmin = $9, expmax = $10, salmin = $11,
       salmax = $12, skills = $13, reason = $14, priority = $15, targetdt = $16,
       form = $17, salper = $18, fields = $19, usere = $20, datee = NOW()
     WHERE docno = $21 AND isdel = FALSE AND approved = TRUE
     RETURNING docno`,
    [...jobValues(job), username, docno]
  );
  return rows.length > 0;
}

/** Approve / reject a pending job once; approve also publishes (sets `slug`). */
export async function decideJob(docno, fromStatus, status, approved, remark, slug, username) {
  const rows = await dbQuery(
    `UPDATE ${T.JOB}
     SET status = $2, approved = $3, remark = $4, usera = $5, datea = NOW(), slug = COALESCE($7, slug)
     WHERE docno = $1 AND isdel = FALSE AND approved = FALSE AND status = $6
     RETURNING docno`,
    [docno, status, approved, remark, username, fromStatus, slug]
  );
  return rows.length > 0;
}

/** Guarded by `fromStatuses` so two users cannot change it twice. */
export async function setJobStatus(docno, fromStatuses, status, username) {
  const rows = await dbQuery(
    `UPDATE ${T.JOB}
     SET status = $3, usere = $4, datee = NOW()
     WHERE docno = $1 AND isdel = FALSE AND status = ANY($2::text[])
     RETURNING docno`,
    [docno, fromStatuses, status, username]
  );
  return rows.length > 0;
}

export async function softDeleteJob(docno, statuses, username) {
  const rows = await dbQuery(
    `UPDATE ${T.JOB} SET isdel = TRUE, userd = $2, dated = NOW()
     WHERE docno = $1 AND isdel = FALSE AND approved = FALSE AND status = ANY($3::text[])
     RETURNING docno`,
    [docno, username, statuses]
  );
  return rows.length > 0;
}

/** +1 filled only while a position is open; the row lock keeps parallel selects safe. */
export async function claimPosition(jobDocno, openStatuses) {
  const rows = await dbQuery(
    `UPDATE ${T.JOB} SET filled = filled + 1
     WHERE docno = $1 AND isdel = FALSE AND status = ANY($2::text[]) AND filled < positions
     RETURNING docno`,
    [jobDocno, openStatuses]
  );
  return rows.length > 0;
}

export async function refreshFilled(jobDocno) {
  const rows = await dbQuery(
    `UPDATE ${T.JOB} j SET filled = (
       SELECT COUNT(*) FROM ${T.JOB_APPLICATION}
       WHERE jobdocno = j.docno AND stage = 'selected' AND isdel = FALSE)
     WHERE j.docno = $1
     RETURNING j.filled, j.positions, j.status`,
    [jobDocno]
  );
  return rows[0];
}

// ── Applications ────────────────────────────────────────────────────────────

export async function listApplications({ fromDate, toDate }) {
  const parts = ["a.isdel = FALSE", "j.isdel = FALSE"];
  const params = [];
  if (fromDate) {
    params.push(fromDate);
    parts.push(`(a.datec AT TIME ZONE 'Asia/Kolkata')::date >= $${params.length}::date`);
  }
  if (toDate) {
    params.push(toDate);
    parts.push(`(a.datec AT TIME ZONE 'Asia/Kolkata')::date <= $${params.length}::date`);
  }

  return dbQuery(
    `SELECT ${APP_COLS},
       (SELECT COUNT(*)::int FROM ${T.JOB_INTERVIEW} i WHERE i.appdocno = a.docno) AS rounds
     FROM ${T.JOB_APPLICATION} a JOIN ${T.JOB} j ON j.docno = a.jobdocno
     WHERE ${parts.join(" AND ")}
     ORDER BY a.docno DESC`,
    params
  );
}

export async function getApplication(docno) {
  const rows = await dbQuery(
    `SELECT ${APP_COLS}, j.form AS jobform
     FROM ${T.JOB_APPLICATION} a JOIN ${T.JOB} j ON j.docno = a.jobdocno
     WHERE a.docno = $1 AND a.isdel = FALSE AND j.isdel = FALSE`,
    [docno]
  );
  return rows[0] || null;
}

/** Live application with this mobile / email on the job (`exceptDocno` = the one being edited). */
export async function findDuplicateApplication(jobDocno, mobile, email, exceptDocno = 0) {
  const rows = await dbQuery(
    `SELECT docno, mobile, email FROM ${T.JOB_APPLICATION}
     WHERE jobdocno = $1 AND isdel = FALSE AND docno <> $4 AND (mobile = $2 OR email = $3)
     LIMIT 1`,
    [jobDocno, mobile, email, exceptDocno]
  );
  return rows[0] || null;
}

export async function insertApplication(app, username) {
  const rows = await dbQuery(
    `INSERT INTO ${T.JOB_APPLICATION}
       (jobdocno, name, mobile, email, dob, gender, address, city, qualification, exp,
        company, cursal, expsal, notice, skills, letter,
        resume, source, stage, answers, userc, appno, salper)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,'month')
     RETURNING docno`,
    [
      app.jobdocno, app.name, app.mobile, app.email, app.dob, app.gender, app.address, app.city,
      app.qualification, app.exp, app.company, app.cursal, app.expsal,
      app.notice, app.skills, app.letter, app.resume, app.source, app.stage, JSON.stringify(app.answers), username, app.appno,
    ]
  );
  return rows[0].docno;
}

export async function setApplicationFiles(docno, resume, answers) {
  await dbQuery(
    `UPDATE ${T.JOB_APPLICATION} SET resume = $2, answers = $3 WHERE docno = $1 RETURNING docno`,
    [docno, resume, JSON.stringify(answers)]
  );
}

export async function updateApplication(docno, app, username) {
  const rows = await dbQuery(
    `UPDATE ${T.JOB_APPLICATION} SET
       name = $2, mobile = $3, email = $4, dob = $5, gender = $6, address = $7, city = $8, qualification = $9,
       exp = $10, company = $11, cursal = $12, expsal = $13, salper = 'month', notice = $14, skills = $15, letter = $16,
       source = $17, answers = $18, usere = $19, datee = NOW()
     WHERE docno = $1 AND isdel = FALSE
     RETURNING docno`,
    [
      docno, app.name, app.mobile, app.email, app.dob, app.gender, app.address, app.city, app.qualification,
      app.exp, app.company, app.cursal, app.expsal, app.notice, app.skills, app.letter,
      app.source, JSON.stringify(app.answers), username,
    ]
  );
  return rows.length > 0;
}

/** Soft delete; never a selected candidate (counts toward positions). */
export async function softDeleteApplication(docno, username) {
  const rows = await dbQuery(
    `UPDATE ${T.JOB_APPLICATION} SET isdel = TRUE, userd = $2, dated = NOW()
     WHERE docno = $1 AND isdel = FALSE AND stage <> 'selected'
     RETURNING docno`,
    [docno, username]
  );
  return rows.length > 0;
}

export async function updateApplicationStage(docno, stage, rejectReason, username) {
  await dbQuery(
    `UPDATE ${T.JOB_APPLICATION}
     SET stage = $2, rejreason = $3, usere = $4, datee = NOW()
     WHERE docno = $1 AND isdel = FALSE
     RETURNING docno`,
    [docno, stage, rejectReason, username]
  );
}

// ── Interviews ──────────────────────────────────────────────────────────────

export async function listInterviews(appDocno) {
  return dbQuery(
    `SELECT i.docno, i.appdocno, i.round, i.intdt, i.mode, i.interviewer,
            COALESCE(u.name, i.interviewer) AS interviewername, i.rating, i.feedback, i.result, i.userc, i.datec, i.usere, i.datee
     FROM ${T.JOB_INTERVIEW} i LEFT JOIN ${M.USERS} u ON u.username = i.interviewer AND u.is_deleted = FALSE
     WHERE i.appdocno = $1
     ORDER BY i.round`,
    [appDocno]
  );
}

export async function getInterview(docno) {
  const rows = await dbQuery(
    `SELECT i.*, a.jobdocno FROM ${T.JOB_INTERVIEW} i
     JOIN ${T.JOB_APPLICATION} a ON a.docno = i.appdocno
     WHERE i.docno = $1`,
    [docno]
  );
  return rows[0] || null;
}

export async function getLastInterview(appDocno) {
  const rows = await dbQuery(
    `SELECT docno, round, result FROM ${T.JOB_INTERVIEW}
     WHERE appdocno = $1
     ORDER BY round DESC LIMIT 1`,
    [appDocno]
  );
  return rows[0] || null;
}

export async function insertInterview(interview, username) {
  const rows = await dbQuery(
    `INSERT INTO ${T.JOB_INTERVIEW} (appdocno, round, intdt, mode, interviewer, userc)
     VALUES ($1,$2,$3,$4,$5,$6)
     RETURNING docno`,
    [interview.appdocno, interview.round, interview.intdt, interview.mode, interview.interviewer, username]
  );
  return rows[0].docno;
}

/** `lastEdit` = datee the caller saw (null = first feedback); compared to the ms so no lost / double saves. */
export async function updateInterviewFeedback(docno, feedback, username, lastEdit) {
  const rows = await dbQuery(
    `UPDATE ${T.JOB_INTERVIEW}
     SET rating = $2, feedback = $3, result = $4, usere = $5, datee = NOW()
     WHERE docno = $1 AND (CASE WHEN $6::timestamptz IS NULL THEN result IS NULL ELSE date_trunc('milliseconds', datee) = $6::timestamptz END)
     RETURNING docno`,
    [docno, feedback.rating, feedback.feedback, feedback.result, username, lastEdit]
  );
  return rows.length > 0;
}

// ── Discussion + history ────────────────────────────────────────────────────

export async function listComments(jobDocno, appDocno) {
  const params = [jobDocno];
  let appFilter = "c.appdocno IS NULL";
  if (appDocno) {
    params.push(appDocno);
    appFilter = `c.appdocno = $2`;
  }
  return dbQuery(
    `SELECT c.docno, c.jobdocno, c.appdocno, c.type, c.message, c.userc, c.datec
     FROM ${T.JOB_COMMENT} c
     WHERE c.jobdocno = $1 AND ${appFilter} AND c.type = 'log' AND c.isdel = FALSE
     ORDER BY c.datec, c.docno`,
    params
  );
}

/** Job discussion (appDocno null) or one application's discussion. */
export async function listChat(jobDocno, appDocno = null) {
  const params = [jobDocno];
  let appFilter = "c.appdocno IS NULL";
  if (appDocno) {
    params.push(appDocno);
    appFilter = "c.appdocno = $2";
  }
  return dbQuery(
    `SELECT c.docno, c.message, c.userc, c.userid, c.datec, c.replyto, r.message AS replymessage, r.userc AS replyuser
     FROM ${T.JOB_COMMENT} c
     LEFT JOIN ${T.JOB_COMMENT} r ON r.docno = c.replyto AND r.isdel = FALSE
     WHERE c.jobdocno = $1 AND ${appFilter} AND c.type = 'chat' AND c.isdel = FALSE
     ORDER BY c.datec, c.docno`,
    params
  );
}

export async function getChat(docno) {
  const rows = await dbQuery(
    `SELECT docno, jobdocno, appdocno, userid FROM ${T.JOB_COMMENT} WHERE docno = $1 AND type = 'chat' AND isdel = FALSE`,
    [docno]
  );
  return rows[0] || null;
}

export async function insertComment(jobDocno, appDocno, type, message, username, replyto = null, userId = null) {
  const rows = await dbQuery(
    `INSERT INTO ${T.JOB_COMMENT} (jobdocno, appdocno, type, message, userc, replyto, userid)
     VALUES ($1,$2,$3,$4,$5,$6,$7)
     RETURNING docno`,
    [jobDocno, appDocno || null, type, message, username, replyto, userId]
  );
  return rows[0].docno;
}

export async function softDeleteChat(docno, username) {
  await dbQuery(
    `UPDATE ${T.JOB_COMMENT} SET isdel = TRUE, userd = $2, dated = NOW()
     WHERE docno = $1 AND type = 'chat' AND isdel = FALSE
     RETURNING docno`,
    [docno, username]
  );
}

export async function listJobApplications(jobDocno) {
  return dbQuery(
    `SELECT ${APP_COLS},
       (SELECT COUNT(*)::int FROM ${T.JOB_INTERVIEW} i WHERE i.appdocno = a.docno) AS rounds
     FROM ${T.JOB_APPLICATION} a JOIN ${T.JOB} j ON j.docno = a.jobdocno
     WHERE a.jobdocno = $1 AND a.isdel = FALSE
     ORDER BY a.docno DESC`,
    [jobDocno]
  );
}

// ── Masters ─────────────────────────────────────────────────────────────────

export async function listDepartments() {
  return dbQuery(`SELECT name FROM ${M.DEPARTMENTS} ORDER BY name`);
}

export async function departmentExists(name) {
  const rows = await dbQuery(`SELECT 1 FROM ${M.DEPARTMENTS} WHERE name = $1`, [name]);
  return rows.length > 0;
}

/** Values already used on jobs, most recent first. */
export async function listJobSuggestions() {
  const recent = (col) =>
    `ARRAY(SELECT ${col} FROM ${T.JOB} WHERE isdel = FALSE AND COALESCE(${col}, '') <> '' GROUP BY ${col} ORDER BY MAX(COALESCE(datee, datec)) DESC)`;
  const rows = await dbQuery(
    `SELECT ${recent("title")} AS titles, ${recent("location")} AS locations, ${recent("qualification")} AS qualifications`
  );
  return rows[0];
}

export async function listActiveUsers() {
  return dbQuery(
    `SELECT u.username, u.name, d.name AS department, g.name AS designation
     FROM ${M.USERS} u
     LEFT JOIN ${M.DEPARTMENTS} d ON d.id = u.department_id
     LEFT JOIN ${M.DESIGNATIONS} g ON g.id = u.designation_id
     WHERE u.is_deleted = FALSE AND u.status = 'active'
     ORDER BY u.name`
  );
}
