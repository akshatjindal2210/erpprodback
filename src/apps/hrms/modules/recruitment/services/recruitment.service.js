import fs from "fs";
import path from "path";
import * as Model from "../models/recruitment.model.js";
import { deactivateModuleDocuments, moduleDocuments, publicPathOf, unlinkDiskFiles } from "../../../../../lib/documents/index.js";
import { getStickerCompanyInfo } from "../../../../core/configuration/models/appConfig.model.js";
import { auditUserName } from "../../../../../platform/utils/auth/approval.js";
import { getEffectivePermissions } from "../../../../core/identity/attributes/models/attribute.model.js";
import { RECRUITMENT, RECRUITMENT_LABELS as LABELS } from "../../../lib/config/recruitment.config.js";
import { isJobNo, withNewAppNo, withNewJobNo } from "./appNo.js";

// Allowed values live in recruitment.config.js (DB has no CHECK lists).
const {
  EMPLOYMENT_TYPES, OPENING_TYPES, SALARY_PERIODS, FIELD_MODES, CANDIDATE_FIELDS, SOURCES, GENDERS, PRIORITIES,
  INTERVIEW_MODES: MODES, INTERVIEW_RESULTS: RESULTS, FORM_FIELD_TYPES: FIELD_TYPES, OPEN_STATUSES: OPEN_FOR_APPLICATIONS,
} = RECRUITMENT;

/** Files go through the common documents module: one `documents` row per file. */
const JOB_DOCS = moduleDocuments("hrms_job");
const CHAT_DOCS = moduleDocuments("hrms_job_comment");
const APP_DOCS = moduleDocuments("hrms_job_application");

/** "File upload" answers may also be images. */
const IMAGE_MAGIC = {
  ".jpg": Buffer.from([0xff, 0xd8, 0xff]),
  ".jpeg": Buffer.from([0xff, 0xd8, 0xff]),
  ".png": Buffer.from([0x89, 0x50, 0x4e, 0x47]),
};
const DOC_MAGIC = {
  ".pdf": Buffer.from("%PDF"),
  ".doc": Buffer.from([0xd0, 0xcf, 0x11, 0xe0]),
  ".docx": Buffer.from([0x50, 0x4b, 0x03, 0x04]),
};

/** `field` = form field the message belongs to (sent to the browser so the form can show it under that field). */
function fail(status, message, field = null) {
  const err = new Error(message);
  err.status = status;
  if (field) err.field = field;
  return err;
}

// ── Access ──────────────────────────────────────────────────────────────────
// `hrms_job_opening` permission (super admin = all):
// view: jobs + applications, own interview feedback · add: new / clone job, apply on behalf
// edit: job before approval, stages, interviews, close · authorize: approve (publishes) / reject
// delete: job before approval

/** Job can be edited / deleted only until it is approved. */
const BEFORE_APPROVAL = ["pending", "rejected"];

function roleOf(type, perm) {
  const superAdmin = type === "super_admin";
  return {
    add: superAdmin || Boolean(perm.can_add),
    edit: superAdmin || Boolean(perm.can_edit),
    authorize: superAdmin || Boolean(perm.can_authorize),
    remove: superAdmin || Boolean(perm.can_delete),
  };
}

export function accessOf(req) {
  const type = String(req.user?.type || "").toLowerCase();
  const role = roleOf(type, req.permission || {});
  return {
    /** Audit name for userc / usere / usera / userd. */
    username: auditUserName(req),
    /** Login id, matched against the interviewer column. */
    login: req.user.username,
    userId: req.user.id,
    superAdmin: type === "super_admin",
    hr: role.edit,
    admin: role.authorize,
    canAdd: role.add,
    canDelete: role.remove,
  };
}

function jobRights(access, job) {
  const beforeApproval = BEFORE_APPROVAL.includes(job.status) && !job.approved;
  const open = OPEN_FOR_APPLICATIONS.includes(job.status) && job.approved === true;
  return {
    // Before approval: edit permission. After approval: super admin only (job stays live).
    edit: (beforeApproval && access.hr) || access.superAdmin,
    approve: job.status === "pending" && !job.approved && access.admin,
    close: open && access.hr,
    // Closed → published again: super admin only.
    reopen: job.status === "closed" && job.approved === true && access.superAdmin,
    delete: beforeApproval && access.canDelete,
    clone: access.canAdd,
    addCandidate: open && access.canAdd,
    manage: access.hr,
  };
}

async function loadJob(access, docno) {
  const job = await Model.getJob(toDocno(docno));
  if (!job) throw fail(404, "Job not found.");
  return job;
}

async function loadApplication(access, docno) {
  const app = await Model.getApplication(toDocno(docno));
  if (!app) throw fail(404, "Application not found.");
  return app;
}

function toDocno(value) {
  const docno = Number(value);
  if (!Number.isInteger(docno) || docno <= 0) throw fail(400, "Invalid docno.");
  return docno;
}

function readText(body, key, label, max, required) {
  const value = String(body?.[key] ?? "").trim();
  if (required && !value) throw fail(400, `${label} is required.`, key);
  if (value.length > max) throw fail(400, `${label} is too long (max ${max} characters).`, key);
  return value || null;
}

function todayIst() {
  return new Date().toLocaleDateString("en-CA", { timeZone: "Asia/Kolkata" });
}

function parseJson(raw, fallback) {
  if (raw == null || raw === "") return fallback;
  if (typeof raw !== "string") return raw;
  if (raw.length > 100000) throw fail(400, "Form data is too large.");
  try {
    return JSON.parse(raw);
  } catch {
    throw fail(400, "Invalid form data.");
  }
}

function readForm(raw) {
  const list = parseJson(raw, []);
  if (!Array.isArray(list)) throw fail(400, "Form must be a list of fields.");
  if (list.length > 30) throw fail(400, "Form can have at most 30 fields.");
  if (list.filter((f) => f?.type === "file").length > RECRUITMENT.MAX_FILE_QUESTIONS) {
    throw fail(400, `Form can have at most ${RECRUITMENT.MAX_FILE_QUESTIONS} file upload questions.`);
  }

  const keys = new Set();
  return list.map((field, i) => {
    const label = String(field?.label ?? "").trim();
    const type = String(field?.type ?? "").trim();
    if (!label || label.length > 100) throw fail(400, `Form field ${i + 1}: label is required (max 100).`);
    if (!FIELD_TYPES.includes(type)) throw fail(400, `Form field "${label}": invalid type.`);

    let key = String(field?.key ?? "").trim();
    if (!/^[a-z0-9_]{1,50}$/.test(key)) {
      key = label.toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "").slice(0, 50) || `field_${i + 1}`;
    }
    if (keys.has(key)) throw fail(400, `Form field "${label}" is repeated.`);
    keys.add(key);

    let options = [];
    if (type === "select") {
      options = (Array.isArray(field.options) ? field.options : []).map((o) => String(o).trim()).filter(Boolean);
      if (!options.length) throw fail(400, `Form field "${label}": add at least one option.`);
    }
    const width = field.width === "full" || field.width === "half" ? field.width : type === "textarea" ? "full" : "half";
    return { key, label, type, required: field.required === true, options, width };
  });
}

/** Answers keep a label snapshot so later form edits do not break old applications. */
function readAnswers(form, raw, files) {
  const input = parseJson(raw, {});
  if (typeof input !== "object" || Array.isArray(input)) throw fail(400, "Invalid answers.");

  return form.map((field) => {
    if (field.type === "file") {
      const file = files[field.key];
      if (field.required && !file) throw fail(400, `${field.label} is required.`);
      if (file) checkFileBytes(file, field.label, true);
      return { key: field.key, label: field.label, type: "file", value: "", file };
    }
    const value = String(input[field.key] ?? "").trim();
    if (field.required && !value) throw fail(400, `${field.label} is required.`);
    if (value.length > 1000) throw fail(400, `${field.label} is too long.`);
    if (value && field.type === "number" && !Number.isFinite(Number(value))) throw fail(400, `${field.label} must be a number.`);
    if (value && field.type === "date" && !/^\d{4}-\d{2}-\d{2}$/.test(value)) throw fail(400, `${field.label} must be a date.`);
    if (value && field.type === "select" && !field.options.includes(value)) throw fail(400, `${field.label}: invalid option.`);
    return { key: field.key, label: field.label, type: field.type, value };
  });
}

function readInt(body, key, label, min, max, required) {
  const raw = String(body?.[key] ?? "").trim();
  if (!raw) {
    if (required) throw fail(400, `${label} is required.`, key);
    return null;
  }
  const value = Number(raw);
  if (!Number.isInteger(value) || value < min || value > max) throw fail(400, `${label} must be between ${min} and ${max}.`, key);
  return value;
}

async function readJob(body, existing = null) {
  const job = {
    title: readText(body, "title", "Job title", 200, true),
    description: readText(body, "description", "Description", 20000, false),
    department: readText(body, "department", "Department", 100, true),
    location: readText(body, "location", "Location", 100, false),
    jobtype: String(body.jobtype ?? ""),
    opening: String(body.opening ?? ""),
    positions: readInt(body, "positions", "Positions", 1, LIMITS.maxPositions, true),
    qualification: readText(body, "qualification", "Qualification", 200, false),
    expmin: readInt(body, "expmin", "Min experience (months)", 0, LIMITS.maxExp * 12, true),
    expmax: readInt(body, "expmax", "Max experience (months)", 0, LIMITS.maxExp * 12, false),
    salper: String(body.salper || "month"),
    salmin: readInt(body, "salmin", "Min salary", 0, Number.MAX_SAFE_INTEGER, false),
    salmax: readInt(body, "salmax", "Max salary", 0, Number.MAX_SAFE_INTEGER, false),
    skills: readText(body, "skills", "Skills", 1000, false),
    reason: readText(body, "reason", "Remarks", 1000, false),
    priority: String(body.priority ?? "medium"),
    targetdt: String(body.targetdt ?? "").slice(0, 10),
    form: readForm(body.form),
    fields: readFieldModes(body.fields),
  };

  if (!EMPLOYMENT_TYPES.includes(job.jobtype)) throw fail(400, "Select employment type.");
  if (!OPENING_TYPES.includes(job.opening)) throw fail(400, "Select opening type.");
  if (!PRIORITIES.includes(job.priority)) throw fail(400, "Invalid priority.");
  if (!SALARY_PERIODS.includes(job.salper)) throw fail(400, "Select monthly or yearly salary.");
  // Range is per year; a monthly amount is checked × 12.
  const perYear = job.salper === "month" ? 12 : 1;
  for (const [key, label] of [["salmin", "Min salary"], ["salmax", "Max salary"]]) {
    const yearly = job[key] == null ? null : job[key] * perYear;
    if (yearly != null && (yearly < LIMITS.minSalary || yearly > LIMITS.maxSalary)) {
      const lo = Math.ceil(LIMITS.minSalary / perYear);
      const hi = Math.floor(LIMITS.maxSalary / perYear);
      throw fail(400, `${label} must be between ${rupees(lo)} and ${rupees(hi)} per ${job.salper}.`);
    }
  }
  if (job.expmax != null && job.expmax < job.expmin) {
    throw fail(400, "Max experience cannot be less than min experience.");
  }
  if (job.salmin != null && job.salmax != null && job.salmax < job.salmin) {
    throw fail(400, "Max salary cannot be less than min salary.");
  }
  if (!(await Model.departmentExists(job.department))) throw fail(400, "Select a department from the list.");

  if (existing && job.positions < existing.filled) {
    throw fail(400, `Positions cannot be less than already filled (${existing.filled}).`);
  }
  if (!/^\d{4}-\d{2}-\d{2}$/.test(job.targetdt)) throw fail(400, "Target date is required.");
  if (job.targetdt < todayIst() && job.targetdt !== existing?.targetdt) {
    throw fail(400, "Target date cannot be in the past.");
  }
  return job;
}

const LIMITS = RECRUITMENT.LIMITS;

/** Candidate salary per month in ₹ (optional). */
function readSalary(body, key, label) {
  const raw = String(body?.[key] ?? "").replace(/[,\s₹]/g, "");
  const value = readInt({ [key]: raw }, key, label, 0, Number.MAX_SAFE_INTEGER, false);
  if (value != null && (value < LIMITS.minMonthSalary || value > LIMITS.maxMonthSalary)) {
    throw fail(400, `${label} must be between ${rupees(LIMITS.minMonthSalary)} and ${rupees(LIMITS.maxMonthSalary)} per month.`, key);
  }
  return value;
}

/** Apply-form mode (required / optional / hidden) of every candidate field. */
function fieldsOf(job) {
  const saved = job?.fields || {};
  return Object.fromEntries(CANDIDATE_FIELDS.map((f) => [f.key, f.locked ? "required" : FIELD_MODES.includes(saved[f.key]) ? saved[f.key] : f.mode]));
}

/** Only non-default modes are stored; locked fields cannot change. */
function readFieldModes(raw) {
  const input = parseJson(raw, {}) || {};
  if (typeof input !== "object" || Array.isArray(input)) throw fail(400, "Invalid apply form fields.");
  const out = {};
  for (const f of CANDIDATE_FIELDS) {
    if (f.locked || input[f.key] == null || input[f.key] === f.mode) continue;
    if (!FIELD_MODES.includes(input[f.key])) throw fail(400, `Invalid setting for ${f.label}.`);
    out[f.key] = input[f.key];
  }
  return out;
}

function readCandidate(body, fields) {
  const shown = (k) => fields[k] !== "hidden";
  const need = (k) => fields[k] === "required";
  const name = readText(body, "name", "Name", 150, true);
  if (!/^[\p{L}][\p{L} .'-]*[\p{L}.]$/u.test(name)) throw fail(400, "Name can contain letters, spaces and dots only.", "name");
  const email = readText(body, "email", "Email", 150, true).toLowerCase();
  let mobile = String(body?.mobile ?? "").replace(/\D/g, "");
  if (mobile.length === 12 && mobile.startsWith("91")) mobile = mobile.slice(2);
  if (mobile.length === 11 && mobile.startsWith("0")) mobile = mobile.slice(1);

  if (!/^[6-9]\d{9}$/.test(mobile)) throw fail(400, "Enter a valid 10 digit mobile number (starts with 6, 7, 8 or 9).", "mobile");
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw fail(400, "Enter a valid email.", "email");

  const dob = shown("dob") ? String(body?.dob ?? "").slice(0, 10) || null : null;
  const age = dob ? ageOn(dob, todayIst()) : null;
  if (need("dob") && !dob) throw fail(400, "Date of birth is required.", "dob");
  if (dob && (age == null || age < LIMITS.minAge || age > LIMITS.maxAge)) {
    throw fail(400, `Age must be between ${LIMITS.minAge} and ${LIMITS.maxAge} years.`, "dob");
  }

  const gender = shown("gender") ? String(body?.gender ?? "") || null : null;
  if (need("gender") && !gender) throw fail(400, "Select gender.", "gender");
  if (gender && !GENDERS.includes(gender)) throw fail(400, "Select gender.", "gender");

  // Experience in months (years × 12 + months).
  const exp = shown("exp") ? readInt(body, "exp", "Total experience", 0, LIMITS.maxExp * 12, need("exp")) : null;
  if (exp != null && age != null && exp > Math.max(age - LIMITS.workStartAge, 0) * 12) {
    throw fail(400, `Total experience cannot be more than ${Math.max(age - LIMITS.workStartAge, 0)} years at age ${age}.`, "exp");
  }
  const qualification = shown("qualification") ? readText(body, "qualification", "Qualification", 150, need("qualification")) : null;
  if (qualification && qualification.length < 2) throw fail(400, "Enter the qualification.", "qualification");
  const text = (k, label, max) => (shown(k) ? readText(body, k, label, max, need(k)) : null);
  const salary = (k, label) => {
    if (!shown(k)) return null;
    const value = readSalary(body, k, label);
    if (value == null && need(k)) throw fail(400, `${label} is required.`, k);
    return value;
  };
  const notice = shown("notice") ? readInt(body, "notice", "Notice period (days)", 0, LIMITS.maxNotice, need("notice")) : null;

  return {
    name,
    mobile,
    email,
    dob,
    gender,
    address: text("address", "Address", 500),
    city: text("city", "City", 100),
    qualification,
    exp,
    company: text("company", "Current company", 150),
    cursal: salary("cursal", "Current salary"),
    expsal: salary("expsal", "Expected salary"),
    notice,
    skills: text("skills", "Skills", 1000),
    letter: text("letter", "Cover letter", 3000),
  };
}

/** Full years on `today`; null when `dob` is not a real past date. */
function ageOn(dob, today) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(dob) || dob >= today) return null;
  const date = new Date(`${dob}T00:00:00Z`);
  if (Number.isNaN(date.getTime()) || date.toISOString().slice(0, 10) !== dob) return null;
  const [y, m, d] = dob.split("-").map(Number);
  const [ty, tm, td] = today.split("-").map(Number);
  return ty - y - (tm < m || (tm === m && td < d) ? 1 : 0);
}

/** DOCX must really be Word; PDF must not carry scripts / embedded files. */
function checkFileContent(file, label) {
  const ext = path.extname(file.originalname || "").toLowerCase();
  if (ext !== ".pdf" && ext !== ".docx") return;
  const text = fs.readFileSync(file.path).toString("latin1");
  if (ext === ".docx" && !text.includes("word/")) throw fail(400, `${label} is not a valid DOCX file.`);
  if (ext === ".pdf" && /\/(JavaScript|JS|Launch|EmbeddedFile|OpenAction\s*<<[^>]*\/JS)\b/.test(text)) {
    throw fail(400, `${label}: PDF files with scripts or embedded files are not accepted.`);
  }
}

/** First bytes must match the extension (PDF / DOC / DOCX, plus JPG / PNG for answers). */
function checkFileBytes(file, label, allowImages) {
  const ext = path.extname(file.originalname || "").toLowerCase();
  const magic = DOC_MAGIC[ext] || (allowImages ? IMAGE_MAGIC[ext] : null);
  const head = Buffer.alloc(8);
  const fd = fs.openSync(file.path, "r");
  fs.readSync(fd, head, 0, 8, 0);
  fs.closeSync(fd);
  if (!magic || !head.subarray(0, magic.length).equals(magic)) {
    throw fail(400, allowImages ? `${label} must be a PDF, DOC, DOCX, JPG or PNG file.` : `${label} must be a PDF, DOC or DOCX file.`);
  }
  checkFileContent(file, label);
}

const uploader = (username) => ({ userName: username });

/** `remark` keeps the original file name. */
const docEntries = (files, prefix = "") =>
  files.map((f) => ({ file: f, docPath: publicPathOf(f), remark: `${prefix}${f.originalname || ""}`.slice(0, 500) }));

/** Multer saves files before any check — remove them from disk if the request fails. */
async function withUploads(files, fn) {
  try {
    return await fn();
  } catch (err) {
    unlinkDiskFiles(files.map(publicPathOf));
    throw err;
  }
}

function fileRow(d) {
  if (!d) return null;
  return { uuid: d.uuid, path: d.doc_path, name: d.remark || d.uuid, by: d.created_by_name, at: d.created_at };
}


function istDateTime(value) {
  return new Date(value).toLocaleString("en-IN", { timeZone: "Asia/Kolkata", dateStyle: "medium", timeStyle: "short" });
}

function log(jobDocno, appDocno, message, username) {
  return Model.insertComment(jobDocno, appDocno, "log", message, username);
}

const rupees = (n) => `₹${Number(n).toLocaleString("en-IN")}`;

function monthsText(months) {
  if (months == null || months === "") return "";
  const m = Number(months);
  if (m === 0) return "Fresher";
  const y = Math.floor(m / 12);
  const r = m % 12;
  if (!y) return `${r} month${r === 1 ? "" : "s"}`;
  if (!r) return `${y} year${y === 1 ? "" : "s"}`;
  return `${y} yr ${r} month${r === 1 ? "" : "s"}`;
}

function experienceText(job) {
  if (job.expmax == null) return job.expmin === 0 ? "Fresher" : `${monthsText(job.expmin)}+`;
  if (job.expmax === 0) return "Fresher";
  if (job.expmin === job.expmax) return monthsText(job.expmin);
  return `${job.expmin === 0 ? "Fresher" : monthsText(job.expmin)} – ${monthsText(job.expmax)}`;
}

const withExp = (app, access) => ({
  ...app,
  expdisplay: app.exp == null ? "" : monthsText(app.exp),
  rights: access ? { edit: access.hr, delete: access.canDelete && app.stage !== "selected" } : undefined,
});

/** Experience options; value = months. */
function experienceOptions() {
  const months = [0, 3, 6, 9, 12, 18];
  for (let y = 2; y <= LIMITS.maxExp; y += 1) months.push(y * 12);
  return months.map((m) => ({ value: m, label: monthsText(m) }));
}

function salaryText(job) {
  if (job.salmin == null && job.salmax == null) return "";
  const per = job.salper === "year" ? "year" : "month";
  if (job.salmax == null) return `From ${rupees(job.salmin)} / ${per}`;
  if (job.salmin == null) return `Up to ${rupees(job.salmax)} / ${per}`;
  return `${rupees(job.salmin)} – ${rupees(job.salmax)} / ${per}`;
}

/** Days left / overdue, only while the job is open. */
function dueOf(job) {
  if (job.status === "closed" || job.status === "rejected") return { duestate: "", duedisplay: "" };
  const days = Number(job.daysleft);
  if (days < 0) return { duestate: "overdue", duedisplay: `Overdue ${-days}d` };
  if (days === 0) return { duestate: "on_track", duedisplay: "Due today" };
  return { duestate: "on_track", duedisplay: `${days}d left` };
}

function formatJob(access, job) {
  return {
    ...job,
    statusdisplay: LABELS.status[job.status] || job.status,
    prioritydisplay: LABELS.priority[job.priority] || job.priority,
    jobtypedisplay: LABELS.jobtype[job.jobtype] || job.jobtype,
    openingdisplay: LABELS.opening[job.opening] || job.opening,
    experiencedisplay: experienceText(job),
    salarydisplay: salaryText(job),
    fields: fieldsOf(job),
    ...dueOf(job),
    rights: jobRights(access, job),
  };
}

const optionsOf = (map) => Object.entries(map).map(([value, label]) => ({ value, label }));

// ── Jobs ────────────────────────────────────────────────────────────────────

/** Server filters by created date only; the other filters run in the browser. */
export async function listJobs(access, filters = {}) {
  const rows = await Model.listJobs({ fromDate: filters.from_date || null, toDate: filters.to_date || null });
  return rows.map((job) => formatJob(access, job));
}

/** `canapply` = published, approved, a position open and the user may add an application. */
export async function listJobsForApplications(access) {
  const rows = await Model.listJobs({ fromDate: null, toDate: null });
  return rows.map((job) => {
    const j = formatJob(access, job);
    return {
      docno: j.docno, title: j.title, department: j.department, status: j.status, statusdisplay: j.statusdisplay,
      positions: j.positions, filled: j.filled, experiencedisplay: j.experiencedisplay, salarydisplay: j.salarydisplay,
      form: j.form, fields: j.fields, canapply: j.rights.addCandidate && j.filled < j.positions,
    };
  });
}

/** Candidate data on the job page needs Job Applications permission (direct or via attribute). */
async function canSeeApplications(access) {
  if (access.superAdmin) return true;
  const perm = (await getEffectivePermissions(access.userId)).find((p) => p.module_name === "hrms_job_application");
  return Boolean(perm?.can_view);
}

export async function getJobDetail(access, docno) {
  const job = await loadJob(access, docno);
  const files = await JOB_DOCS.listActive(job.docno, { metadata: true });
  const appsallowed = await canSeeApplications(access);
  return {
    job: formatJob(access, job),
    files: files.map(fileRow),
    chat: await jobChat(access, job.docno),
    appsallowed,
    applications: appsallowed ? (await Model.listJobApplications(job.docno)).map((a) => withExp(a, access)) : [],
    history: await Model.listComments(job.docno, null),
  };
}

// ── Discussion ──────────────────────────────────────────────────────────────

async function jobChat(access, jobDocno, appDocno = null) {
  const rows = await Model.listChat(jobDocno, appDocno);
  const docs = await CHAT_DOCS.listActiveMany(rows.map((r) => r.docno), { metadata: true });
  return rows.map((r) => ({
    chat_id: r.docno,
    message: r.message,
    sender_name: r.userc,
    created_at: r.datec,
    is_own: r.userid === access.userId,
    can_delete: r.userid === access.userId || access.superAdmin,
    reply: r.replyto && r.replymessage != null ? { sender_name: r.replyuser, message: r.replymessage } : null,
    attachments: (docs.get(String(r.docno)) || []).map((d) => ({ file_name: d.remark || d.uuid, file_path: d.doc_path })),
  }));
}

/**
 * Which discussion: the job's (no `appdocno`) or one application's of that job.
 * Application discussion needs Job Applications view (same rule as the applications tab).
 */
async function chatScope(access, body) {
  const job = await loadJob(access, body.jobdocno);
  if (!body.appdocno) return { job, appDocno: null };
  if (!(await canSeeApplications(access))) throw fail(403, "You do not have access to applications.");
  const app = await loadApplication(access, body.appdocno);
  if (app.jobdocno !== job.docno) throw fail(400, "Application is not of this job.");
  return { job, appDocno: app.docno };
}

/** One application's discussion + its history (stage changes, interviews). */
export async function getAppThread(access, body) {
  const { job, appDocno } = await chatScope(access, body);
  if (!appDocno) throw fail(400, "Select an application.");
  return {
    chat: await jobChat(access, job.docno, appDocno),
    history: await Model.listComments(job.docno, appDocno),
  };
}

/** `replyto` must be a message of the same discussion (same job, same application). */
export async function addChat(access, body, files = []) {
  return withUploads(files, async () => {
    const { job, appDocno } = await chatScope(access, body);
    const message = readText(body, "message", "Message", 4000, false) || "";
    if (!message && !files.length) throw fail(400, "Write a message or attach a file.");
    files.forEach((f) => checkFileBytes(f, "File", true));
    let replyto = null;
    if (body.replyto) {
      const parent = await Model.getChat(toDocno(body.replyto));
      if (!parent || parent.jobdocno !== job.docno || (parent.appdocno || null) !== appDocno) throw fail(400, "Replied message not found.");
      replyto = parent.docno;
    }
    const docno = await Model.insertComment(job.docno, appDocno, "chat", message, access.username, replyto, access.userId);
    await CHAT_DOCS.saveFiles(docno, docEntries(files), uploader(access.username));
    return jobChat(access, job.docno, appDocno);
  });
}

/** Own message only (super admin: any); soft delete. */
export async function deleteChat(access, body) {
  const chat = await Model.getChat(toDocno(body.docno));
  if (!chat) throw fail(404, "Message not found.");
  if (chat.userid !== access.userId && !access.superAdmin) throw fail(403, "You can delete only your own message.");
  await deactivateModuleDocuments("hrms_job_comment", chat.docno);
  await Model.softDeleteChat(chat.docno, access.username);
  return jobChat(access, chat.jobdocno, chat.appdocno || null);
}

const plural = (n, word) => `${n} ${word}${n === 1 ? "" : "s"}`;
const filesText = (label, files) => (files.length ? `, ${label}: ${files.map((f) => f.originalname).join(", ")}` : "");

const JOB_LOG_FIELDS = [
  ["title", "Title"], ["department", "Department"], ["location", "Location"],
  ["jobtype", "Employment type", (v) => LABELS.jobtype[v] || v], ["opening", "Opening", (v) => LABELS.opening[v] || v],
  ["positions", "Positions"], ["qualification", "Qualification"], ["expmin", "Min experience", monthsText], ["expmax", "Max experience", monthsText],
  ["salmin", "Min salary"], ["salmax", "Max salary"], ["salper", "Salary per", (v) => LABELS.salper[v] || v], ["priority", "Priority", (v) => LABELS.priority[v] || v],
  ["targetdt", "Target date"], ["skills", "Skills"], ["reason", "Remarks"],
];

function* jobChanges(before, after) {
  const show = (v, fmt) => (v == null || v === "" ? "—" : fmt ? fmt(v) : String(v));
  for (const [key, label, fmt] of JOB_LOG_FIELDS) {
    if (String(before[key] ?? "") !== String(after[key] ?? "")) yield `${label}: ${show(before[key], fmt)} → ${show(after[key], fmt)}`;
  }
  if (String(before.description ?? "") !== String(after.description ?? "")) yield "Job description updated";
  // jsonb reorders object keys — compare the question fields in a fixed order.
  const questions = (form) => JSON.stringify((form || []).map((q) => [q.key, q.label, q.type, Boolean(q.required), q.options || [], q.width || ""]));
  if (questions(before.form) !== questions(after.form)) yield `Apply questions updated (${after.form.length})`;
  const modes = (job) => fieldsOf(job);
  const changed = CANDIDATE_FIELDS.filter((f) => modes(before)[f.key] !== modes(after)[f.key]);
  if (changed.length) yield `Apply form fields: ${changed.map((f) => `${f.label} ${LABELS.fieldmode[modes(before)[f.key]]} → ${LABELS.fieldmode[modes(after)[f.key]]}`).join(", ")}`;
}

export async function createJob(access, body, files = []) {
  return withUploads(files, async () => {
    if (!access.canAdd) throw fail(403, "You cannot raise a job requirement.");
    const job = await readJob(body);
    files.forEach((f) => checkFileBytes(f, "Attachment", true));
    // Clone (from the drawer): `clonefrom` = source job, `keepfiles` = its attachment ids to copy (new file ids; source keeps its own).
    const source = body.clonefrom ? await loadJob(access, body.clonefrom) : null;
    const keepList = parseJson(body.keepfiles, []);
    const keep = new Set(Array.isArray(keepList) ? keepList.map(String) : []);
    const copied = source ? (await JOB_DOCS.listActive(source.docno, { metadata: true })).filter((d) => keep.has(String(d.uuid))) : [];
    const docno = await Model.insertJob(job, "pending", access.username);
    if (copied.length) await JOB_DOCS.saveFiles(docno, copied.map((d) => ({ docPath: d.doc_path, remark: d.remark })), uploader(access.username));
    await JOB_DOCS.saveFiles(docno, docEntries(files), uploader(access.username));
    const head = source ? `Cloned from job #${source.docno}` : "Job created";
    const copiedText = copied.length ? `, ${plural(copied.length, "file")} copied` : "";
    await log(docno, null, `${head}: ${job.title} (${job.department}, ${plural(job.positions, "position")})${filesText("files", files)}${copiedText} — sent for approval`, access.username);
    return docno;
  });
}

/** `removefiles` = JSON list of file ids to deactivate. */
export async function updateJob(access, docno, body, files = []) {
  return withUploads(files, async () => {
    const job = await loadJob(access, docno);
    if (!jobRights(access, job).edit) {
      throw fail(403, access.hr ? `Job is ${job.status}. Only super admin can edit it after approval.` : "You do not have edit permission.");
    }
    const next = await readJob(body, job);
    files.forEach((f) => checkFileBytes(f, "Attachment", true));
    const afterApproval = job.approved === true;
    const saved = afterApproval
      ? await Model.updateApprovedJob(job.docno, next, access.username) // status + approval audit unchanged
      : await Model.updateJob(job.docno, BEFORE_APPROVAL, "pending", next, access.username);
    if (!saved) throw fail(409, "Job status changed meanwhile. Please refresh.");
    const remove = new Set(parseJson(body.removefiles, []));
    const removed = [];
    for (const d of await JOB_DOCS.listActive(job.docno, { metadata: true })) {
      if (!remove.has(d.uuid)) continue;
      await JOB_DOCS.removeFile(d.uuid);
      removed.push(d.remark || d.uuid);
    }
    await JOB_DOCS.saveFiles(job.docno, docEntries(files), uploader(access.username));
    const changes = [...jobChanges(job, next)];
    if (files.length) changes.push(`Files added: ${files.map((f) => f.originalname).join(", ")}`);
    if (removed.length) changes.push(`Files removed: ${removed.join(", ")}`);
    const head = afterApproval
      ? `Job updated after approval by super admin (stays ${LABELS.status[job.status]})`
      : job.status === "rejected" ? "Job updated and sent for approval again" : "Job updated";
    await log(job.docno, null, changes.length ? `${head} — ${changes.join("; ")}` : `${head} (no changes)`, access.username);
    if (afterApproval && next.positions <= job.filled && (await Model.setJobStatus(job.docno, OPEN_FOR_APPLICATIONS, "closed", access.username))) {
      await log(job.docno, null, "Closed: all positions filled", access.username);
    }
  });
}

export async function approveJob(access, docno, body) {
  const job = await loadJob(access, docno);
  if (!jobRights(access, job).approve) {
    throw fail(403, access.admin ? `Job is ${job.status}. Only a pending job can be approved.` : "You do not have approve permission.");
  }

  const action = String(body.action || "");
  const remark = readText(body, "remark", "Remark", 1000, action === "reject");
  if (action !== "approve" && action !== "reject") throw fail(400, "Invalid action.");

  const approve = action === "approve";
  const status = approve ? "published" : "rejected";
  let slug = approve ? job.slug || null : null;
  const save = async (jobno) => {
    if (!(await Model.decideJob(job.docno, "pending", status, approve, remark, jobno, access.username))) {
      throw fail(409, "Job status changed. Please refresh.");
    }
    slug = jobno || slug;
  };
  if (approve && !slug) await withNewJobNo(save);
  else await save(slug);
  const message = approve ? `Approved and published (Job No. ${slug})` : "Rejected";
  await log(job.docno, null, remark ? `${message}: ${remark}` : message, access.username);
}

export async function closeJob(access, docno, body) {
  const job = await loadJob(access, docno);
  if (!jobRights(access, job).close) {
    throw fail(403, access.hr ? "Only a published job can be closed." : "You do not have edit permission.");
  }
  const remark = readText(body, "remark", "Remark", 1000, false);
  if (!(await Model.setJobStatus(job.docno, OPEN_FOR_APPLICATIONS, "closed", access.username))) {
    throw fail(409, "Job status changed. Please refresh.");
  }
  await log(job.docno, null, remark ? `Closed: ${remark}` : "Closed", access.username);
}

/** Super admin only: closed job back to published. Needs an open position. */
export async function reopenJob(access, docno, body) {
  const job = await loadJob(access, docno);
  if (!jobRights(access, job).reopen) {
    throw fail(403, access.superAdmin ? "Only a closed job can be reopened." : "Only super admin can reopen a job.");
  }
  if (job.filled >= job.positions) {
    throw fail(400, `All ${job.positions} positions are filled — edit the job to add positions first.`);
  }
  const remark = readText(body, "remark", "Remark", 1000, false);
  if (!(await Model.setJobStatus(job.docno, ["closed"], "published", access.username))) {
    throw fail(409, "Job status changed. Please refresh.");
  }
  await log(job.docno, null, `Reopened by super admin (${job.filled}/${job.positions} filled)${remark ? `: ${remark}` : ""}`, access.username);
}

/** Copy into a new job sent for approval; the source job is only read. */
export async function cloneJob(access, docno) {
  const source = await loadJob(access, docno);
  if (!access.canAdd) throw fail(403, "You cannot raise a job requirement.");
  const targetdt = source.targetdt < todayIst() ? todayIst() : source.targetdt;
  const newDocno = await Model.insertJob({ ...source, targetdt }, "pending", access.username);
  // Attachments get new file ids; the source job keeps its own.
  const sourceFiles = await JOB_DOCS.listActive(source.docno, { metadata: true });
  await JOB_DOCS.saveFiles(newDocno, sourceFiles.map((d) => ({ docPath: d.doc_path, remark: d.remark })), uploader(access.username));
  await log(newDocno, null, `Cloned from job #${source.docno} and sent for approval`, access.username);
  return newDocno;
}

export async function deleteJob(access, docno) {
  const job = await loadJob(access, docno);
  if (!jobRights(access, job).delete) {
    throw fail(403, access.canDelete ? `Job is ${job.status}. It can be deleted only before approval.` : "You do not have delete permission.");
  }
  if (!(await Model.softDeleteJob(job.docno, BEFORE_APPROVAL, access.username))) {
    throw fail(409, "Job was approved meanwhile. Please refresh.");
  }
  await deactivateModuleDocuments("hrms_job", job.docno);
}

// ── Applications ────────────────────────────────────────────────────────────

/** Server filters by applied date only; the other filters run in the browser. */
export async function listApplications(access, filters = {}) {
  return (await Model.listApplications({ fromDate: filters.from_date || null, toDate: filters.to_date || null })).map((a) => withExp(a, access));
}

export async function getApplicationDetail(access, docno) {
  const app = await loadApplication(access, docno);
  const interviews = await Model.listInterviews(app.docno);
  const byId = new Map((await APP_DOCS.listActive(app.docno, { metadata: true })).map((d) => [d.uuid, d]));
  return {
    application: {
      ...withExp(app, access),
      resumefile: fileRow(byId.get(app.resume)),
      answers: app.answers.map((a) => (a.type === "file" ? { ...a, file: fileRow(byId.get(a.value)) } : a)),
    },
    interviews,
    history: await Model.listComments(app.jobdocno, app.docno),
    rights: { manage: access.hr },
    next: nextSteps(access, app, interviews),
    me: access.login,
  };
}

// Stage flow: applied → shortlist | reject · shortlisted → schedule round 1 | reject
 // interview → feedback; pass → next round | select | reject; fail → reject · selected / rejected = final
function nextSteps(access, app, interviews) {
  const last = interviews.at(-1);
  const steps = { accept: false, schedule: false, select: false, reject: false, hint: "" };
  if (app.stage === "applied") Object.assign(steps, { accept: true, reject: true, hint: "New application — review the details, then Accept (shortlist) or Reject." });
  else if (app.stage === "shortlisted") Object.assign(steps, { schedule: true, reject: true, hint: "Shortlisted — schedule interview round 1, or Reject." });
  else if (app.stage === "interview" && !last?.result) Object.assign(steps, { reject: true, hint: `Round ${last?.round ?? 1} feedback pending — the interviewer or HR gives feedback first.` });
  else if (app.stage === "interview" && last.result === "pass") Object.assign(steps, { schedule: true, select: true, reject: true, hint: `Round ${last.round} passed — schedule the next round, Select or Reject.` });
  else if (app.stage === "interview") Object.assign(steps, { reject: true, hint: `Round ${last.round} failed — Reject the application.` });
  else if (app.stage === "selected") steps.hint = "Selected — final.";
  else if (app.stage === "rejected") steps.hint = `Rejected — final.${app.rejreason ? ` Reason: ${app.rejreason}` : ""}`;
  // Job closed / all filled: only Reject.
  if (!["selected", "rejected"].includes(app.stage) && app.jobstatus && !OPEN_FOR_APPLICATIONS.includes(app.jobstatus)) {
    Object.assign(steps, { accept: false, schedule: false, select: false, reject: true, hint: `Job is ${LABELS.status[app.jobstatus] || app.jobstatus} — candidate cannot move ahead. Reject if not needed.` });
  }
  if (!access.hr) Object.assign(steps, { accept: false, schedule: false, select: false, reject: false });
  return steps;
}

/** `files`: `resume` + `file_<key>` per "File upload" question. */
function splitFiles(files) {
  const answerFiles = {};
  for (const f of files) {
    if (f.fieldname.startsWith("file_")) answerFiles[f.fieldname.slice(5)] = f;
  }
  return { resumeFile: files.find((f) => f.fieldname === "resume") || null, answerFiles };
}

async function saveApplication(job, body, files, source, username) {
  return withUploads(files, async () => {
    let { resumeFile, answerFiles } = splitFiles(files);
    const fields = fieldsOf(job);
    if (fields.resume === "hidden") resumeFile = null;
    if (fields.resume === "required" && !resumeFile) throw fail(400, "Resume is required.", "resume");
    const candidate = readCandidate(body, fields);
    const answers = readAnswers(job.form || [], body.answers, answerFiles);
    if (resumeFile) {
      if (resumeFile.size > LIMITS.resumeMaxMb * 1024 * 1024) throw fail(400, `Resume must be ${LIMITS.resumeMaxMb} MB or less.`, "resume");
      try {
        checkFileBytes(resumeFile, "Resume", false);
      } catch (err) {
        err.field = "resume";
        throw err;
      }
    }

    const dup = await Model.findDuplicateApplication(job.docno, candidate.mobile, candidate.email);
    if (dup) throw duplicateError(dup, candidate);

    let docno;
    let appno;
    try {
      const plain = answers.map(({ key, label, type, value }) => ({ key, label, type, value }));
      const row = { jobdocno: job.docno, ...candidate, resume: null, source, stage: "applied", answers: plain };
      // Random unique application number; a clash with another appno just retries.
      await withNewAppNo(async (no) => {
        docno = await Model.insertApplication({ ...row, appno: no }, username);
        appno = no;
      });
    } catch (err) {
      if (err.code === "23505") throw fail(409, "You have already applied for this job with this mobile number or email.", "mobile");
      throw err;
    }

    const fileAnswers = answers.filter((a) => a.type === "file" && a.file);
    const entries = [
      ...(resumeFile ? docEntries([resumeFile], "Resume: ") : []),
      ...fileAnswers.map((a) => docEntries([a.file], `${a.label}: `)[0]),
    ];
    const rows = await APP_DOCS.saveFiles(docno, entries, uploader(username));
    const ids = rows.map((r) => r.uuid);
    const resume = resumeFile ? ids.shift() ?? null : null;
    const saved = answers.map(({ key, label, type, value, file }) => ({ key, label, type, value: file ? ids.shift() ?? "" : value }));
    await Model.setApplicationFiles(docno, resume, saved);

    const from = LABELS.source[source] || source;
    await log(job.docno, docno, `Application ${appno} received from ${candidate.name} (${from})${filesText("files", [resumeFile, ...fileAnswers.map((a) => a.file)].filter(Boolean))}`, username);
    await log(job.docno, null, `Application #${docno} (${appno}) received: ${candidate.name} (${from})`, username);
    // Drop any upload that is not the resume or a file question of this job.
    const kept = new Set([resumeFile, ...fileAnswers.map((a) => a.file)]);
    unlinkDiskFiles(files.filter((f) => !kept.has(f)).map(publicPathOf));
    return { docno, appno };
  });
}

/** Says which field (mobile or email) already applied, so the form can show it there. */
function duplicateError(dup, candidate) {
  if (dup.mobile === candidate.mobile) return fail(409, "This mobile number has already applied for this job.", "mobile");
  return fail(409, "This email has already applied for this job.", "email");
}

const APP_LOG_FIELDS = [
  ["name", "Name"], ["mobile", "Mobile"], ["email", "Email"], ["dob", "Date of birth"], ["gender", "Gender"],
  ["address", "Address"], ["city", "City"], ["qualification", "Qualification"], ["exp", "Experience", monthsText],
  ["company", "Company"], ["notice", "Notice (days)"], ["cursal", "Current salary"], ["expsal", "Expected salary"],
  ["skills", "Skills"], ["letter", "Cover letter"], ["source", "Source", (v) => LABELS.source[v] || v],
];

/** Same checks as a new application; stage, files and file answers stay. */
export async function updateApplication(access, docno, body) {
  if (!access.hr) throw fail(403, "You do not have edit permission.");
  const app = await loadApplication(access, docno);
  const job = await Model.getJob(app.jobdocno);
  const candidate = readCandidate(body, fieldsOf(job));
  let source = app.source;
  if (app.source !== "public" && body.source != null) {
    source = String(body.source);
    if (!SOURCES.includes(source) || source === "public") throw fail(400, "Select source.");
  }
  // File answers keep the uploaded file.
  const text = readAnswers((job.form || []).filter((f) => f.type !== "file"), body.answers, {});
  const answers = (job.form || []).map((f) => {
    if (f.type !== "file") return text.find((a) => a.key === f.key);
    const old = (app.answers || []).find((a) => a.key === f.key);
    return { key: f.key, label: f.label, type: "file", value: old?.value || "" };
  });
  if (await Model.findDuplicateApplication(job.docno, candidate.mobile, candidate.email, app.docno)) {
    throw fail(409, "Another application with this mobile or email already exists for this job.");
  }
  // Fields hidden on the job's form now keep the value saved earlier.
  const fields = fieldsOf(job);
  for (const k of Object.keys(candidate)) if (fields[k] === "hidden") candidate[k] = app[k];
  const next = { ...candidate, source, answers };
  const show = (v, fmt) => (v == null || v === "" ? "—" : fmt ? fmt(v) : String(v));
  const changes = APP_LOG_FIELDS.filter(([k]) => String(app[k] ?? "") !== String(next[k] ?? "")).map(
    ([k, label, fmt]) => (k === "letter" || k === "address" || k === "skills" ? `${label} updated` : `${label}: ${show(app[k], fmt)} → ${show(next[k], fmt)}`)
  );
  const plainOld = JSON.stringify((app.answers || []).filter((a) => a.type !== "file").map((a) => [a.key, a.value]));
  const plainNew = JSON.stringify(answers.filter((a) => a.type !== "file").map((a) => [a.key, a.value]));
  if (plainOld !== plainNew) changes.push("Answers updated");
  if (!changes.length) throw fail(400, "Nothing changed.");
  try {
    if (!(await Model.updateApplication(app.docno, next, access.username))) throw fail(409, "Application was deleted meanwhile. Please refresh.");
  } catch (err) {
    if (err.code === "23505") throw fail(409, "Another application with this mobile or email already exists for this job.");
    throw err;
  }
  await log(app.jobdocno, app.docno, `Application edited — ${changes.join("; ")}`, access.username);
}

/** Soft delete with a reason; a selected candidate cannot be deleted. */
export async function deleteApplication(access, docno, body) {
  if (!access.canDelete) throw fail(403, "You do not have delete permission.");
  const app = await loadApplication(access, docno);
  if (app.stage === "selected") throw fail(400, "A selected candidate cannot be deleted.");
  const reason = readText(body, "reason", "Delete reason", 1000, true);
  if (!(await Model.softDeleteApplication(app.docno, access.username))) throw fail(409, "Application changed meanwhile. Please refresh.");
  await deactivateModuleDocuments("hrms_job_application", app.docno);
  await Model.refreshFilled(app.jobdocno);
  await log(app.jobdocno, app.docno, `Application deleted: ${reason}`, access.username);
  await log(app.jobdocno, null, `Application #${app.docno} deleted: ${app.name} — ${reason}`, access.username);
}

export async function createApplication(access, body, files = []) {
  return withUploads(files, async () => {
    if (!access.canAdd) throw fail(403, "You do not have add permission.");
    const job = await loadJob(access, body.jobdocno);
    if (!jobRights(access, job).addCandidate) throw fail(400, "Applications can be added only to a published job.");
    if (job.filled >= job.positions) throw fail(400, "All positions are already filled.");
    const source = String(body.source || "");
    if (!SOURCES.includes(source) || source === "public") throw fail(400, "Select source.");
    if (files.length > RECRUITMENT.MAX_FILE_QUESTIONS + 1) throw fail(400, "Too many files.");
    return saveApplication(job, body, files, source, access.username);
  });
}

function publicDisplay(job) {
  return {
    jobtypedisplay: LABELS.jobtype[job.jobtype] || job.jobtype,
    experiencedisplay: experienceText(job),
    salarydisplay: salaryText(job),
  };
}

/** Old title slugs → JO-XXXXXX once (list + open both call this). */
async function ensureJobNo(job) {
  if (!job?.docno || isJobNo(job.slug)) return job;
  await withNewJobNo(async (no) => {
    await Model.setJobSlug(job.docno, no);
    job.slug = no;
  });
  return job;
}

export async function listPublicJobs() {
  const rows = await Model.listPublishedJobs();
  const out = [];
  for (const row of rows || []) {
    const job = await ensureJobNo(row);
    out.push({
      slug: job.slug,
      title: job.title,
      department: job.department,
      location: job.location,
      jobtype: job.jobtype,
      qualification: job.qualification,
      ...publicDisplay(job),
    });
  }
  return out;
}

export async function getPublicJob(slug) {
  const job = await Model.getPublishedJobBySlug(String(slug || "").trim().slice(0, 120));
  if (!isOpenPublic(job)) throw fail(404, "This job is not open for applications.");
  await ensureJobNo(job);
  const companyInfo = await getStickerCompanyInfo();
  return {
    company: companyInfo.name,
    slug: job.slug,
    title: job.title,
    description: job.description,
    department: job.department,
    location: job.location,
    jobtype: job.jobtype,
    qualification: job.qualification,
    expmin: job.expmin,
    expmax: job.expmax,
    salmin: job.salmin,
    salmax: job.salmax,
    skills: job.skills,
    form: job.form,
    fields: fieldsOf(job),
    limits: LIMITS,
    files: (await JOB_DOCS.listActive(job.docno, { metadata: true })).map((d) => ({ name: d.remark || d.uuid, path: d.doc_path })),
    ...publicDisplay(job),
  };
}

function isOpenPublic(job) {
  return Boolean(job) && job.status === "published" && job.approved === true && job.filled < job.positions;
}

export async function applyPublic(slug, body, files = []) {
  // Honeypot: bots fill the hidden "website" field — pretend OK, save nothing.
  if (String(body?.website ?? "").trim()) {
    unlinkDiskFiles(files.map(publicPathOf));
    return;
  }
  return withUploads(files, async () => {
    const job = await Model.getPublishedJobBySlug(String(slug || "").slice(0, 120));
    if (!isOpenPublic(job)) throw fail(404, "This job is not open for applications.");
    if (files.length > RECRUITMENT.MAX_FILE_QUESTIONS + 1) throw fail(400, "Too many files.");
    if (fieldsOf(job).resume === "required" && !files.some((f) => f.fieldname === "resume")) throw fail(400, "Resume is required.");
    // No logged-in user: audit columns stay empty (source = public shows "Careers page").
    // Returns the application number (docno) the candidate quotes to HR.
    return saveApplication(job, body, files, "public", null);
  });
}

/** Interview is reached by scheduling a round, not here. */
export async function changeStage(access, docno, body) {
  if (!access.hr) throw fail(403, "You do not have edit permission.");
  const app = await loadApplication(access, docno);
  const stage = String(body.stage || "");
  const steps = nextSteps(access, app, await Model.listInterviews(app.docno));
  const allowed = { shortlisted: steps.accept, selected: steps.select, rejected: steps.reject }[stage];
  if (!allowed) throw fail(400, steps.hint || "This step is not allowed now.");
  const reason = readText(body, "reason", "Reject reason", 1000, stage === "rejected");

  if (stage === "selected") {
    const job = await Model.getJob(app.jobdocno);
    if (!OPEN_FOR_APPLICATIONS.includes(job.status)) throw fail(400, "Job is not open. Candidate cannot be selected.");
    // Guarded +1 on the job row: two HR users cannot both take the last position.
    if (!(await Model.claimPosition(app.jobdocno, OPEN_FOR_APPLICATIONS))) throw fail(400, "All positions are already filled.");
  }

  await Model.updateApplicationStage(app.docno, stage, stage === "rejected" ? reason : null, access.username);
  const move = `${LABELS.stage[app.stage]} → ${LABELS.stage[stage]}`;
  const text = { shortlisted: "Accepted (shortlisted)", selected: "Selected", rejected: `Rejected: ${reason}` }[stage];
  await log(app.jobdocno, app.docno, `${text} — ${move}`, access.username);

  const job = await Model.refreshFilled(app.jobdocno);
  if (stage === "selected") {
    await log(app.jobdocno, null, `Candidate selected: ${app.name} (#${app.docno}) — ${job.filled}/${job.positions} filled`, access.username);
  }
  if (job.filled >= job.positions && OPEN_FOR_APPLICATIONS.includes(job.status)) {
    await Model.setJobStatus(app.jobdocno, OPEN_FOR_APPLICATIONS, "closed", access.username);
    await log(app.jobdocno, null, "Closed: all positions filled", access.username);
  }
}

// ── Interviews ──────────────────────────────────────────────────────────────

export async function scheduleInterview(access, body) {
  if (!access.hr) throw fail(403, "You do not have edit permission.");
  const app = await loadApplication(access, body.appdocno);
  const steps = nextSteps(access, app, await Model.listInterviews(app.docno));
  if (!steps.schedule) throw fail(400, steps.hint || "An interview cannot be scheduled now.");
  const last = await Model.getLastInterview(app.docno);

  const when = new Date(String(body.intdt || ""));
  if (Number.isNaN(when.getTime())) throw fail(400, "Interview date and time are required.");
  const mode = String(body.mode || "");
  if (!MODES.includes(mode)) throw fail(400, "Invalid interview mode.");
  const interviewer = readText(body, "interviewer", "Interviewer", 100, true);
  const interviewerUser = (await interviewerUsers()).find((u) => u.username === interviewer);
  if (!interviewerUser) {
    throw fail(400, "Select an active user as interviewer.");
  }

  const roundNo = (last?.round || 0) + 1;
  try {
    await Model.insertInterview(
      { appdocno: app.docno, round: roundNo, intdt: when.toISOString(), mode, interviewer },
      access.username
    );
  } catch (err) {
    if (err.code === "23505") throw fail(409, `Round ${roundNo} was just scheduled by someone else. Please refresh.`);
    throw err;
  }
  await log(app.jobdocno, app.docno, `Round ${roundNo} scheduled: ${istDateTime(when)}, ${LABELS.mode[mode] || mode}, interviewer ${interviewerUser.name || interviewer}`, access.username);

  if (app.stage !== "interview") {
    await Model.updateApplicationStage(app.docno, "interview", null, access.username);
    await log(app.jobdocno, app.docno, `Interview started — ${LABELS.stage[app.stage]} → ${LABELS.stage.interview}`, access.username);
  }
}

export async function submitFeedback(access, body) {
  const interview = await Model.getInterview(toDocno(body.docno));
  if (!interview) throw fail(404, "Interview not found.");
  const isInterviewer = interview.interviewer === access.login;
  const editing = Boolean(interview.result);
  // First feedback: interviewer or edit permission; changing saved feedback: edit permission only.
  if (!access.hr && !isInterviewer) throw fail(403, "Only the interviewer or a user with edit permission can give feedback.");
  if (editing && !access.hr) throw fail(403, "Feedback is already submitted. Only a user with edit permission can change it.");
  const app = await loadApplication(access, interview.appdocno);
  if (app.stage !== "interview") throw fail(400, `Candidate is ${LABELS.stage[app.stage]} — feedback is closed.`);
  if (editing && (await Model.getLastInterview(app.docno)).round !== interview.round) {
    throw fail(400, `Round ${interview.round + 1} is already scheduled — round ${interview.round} feedback cannot change.`);
  }

  const rating = Number(body.rating);
  if (!Number.isInteger(rating) || rating < 1 || rating > 5) throw fail(400, "Rating must be 1 to 5.");
  const result = String(body.result || "");
  if (!RESULTS.includes(result)) throw fail(400, "Invalid result.");
  const feedback = readText(body, "feedback", "Feedback", 2000, true);

  const short = (text) => (text.length > 120 ? `${text.slice(0, 120)}…` : text);
  if (editing) {
    const changes = [];
    if (interview.result !== result) changes.push(`Result: ${LABELS.result[interview.result]} → ${LABELS.result[result]}`);
    if (interview.rating !== rating) changes.push(`Rating: ${interview.rating}/5 → ${rating}/5`);
    if (interview.feedback !== feedback) changes.push(`Feedback: ${short(feedback)}`);
    if (!changes.length) throw fail(400, "Nothing changed.");
    if (!(await Model.updateInterviewFeedback(interview.docno, { rating, feedback, result }, access.username, interview.datee))) {
      throw fail(409, "Feedback was changed meanwhile. Please refresh.");
    }
    await log(interview.jobdocno, interview.appdocno, `Round ${interview.round} feedback changed — ${changes.join("; ")}`, access.username);
    return;
  }
  // Guarded update: a double click / second user gets 409, not a second log line.
  if (!(await Model.updateInterviewFeedback(interview.docno, { rating, feedback, result }, access.username, null))) {
    throw fail(409, "Feedback is already submitted. Please refresh.");
  }
  await log(interview.jobdocno, interview.appdocno, `Round ${interview.round} feedback: ${LABELS.result[result]}, rating ${rating}/5 — ${short(feedback)}`, access.username);
}

async function interviewerUsers() {
  return Model.listActiveUsers();
}

/** Recently used values first, then the config list; no case-insensitive duplicates. */
async function jobSuggestions() {
  const used = await Model.listJobSuggestions();
  const merge = (...lists) => {
    const seen = new Map();
    lists.flat().forEach((v) => {
      const text = String(v || "").trim();
      if (text && !seen.has(text.toLowerCase())) seen.set(text.toLowerCase(), text);
    });
    return [...seen.values()];
  };
  return {
    titles: merge(used.titles),
    locations: merge(used.locations, RECRUITMENT.SUGGEST.locations),
    qualifications: merge(used.qualifications, RECRUITMENT.SUGGEST.qualifications),
  };
}

export async function getMasters() {
  const departments = await Model.listDepartments();
  return {
    departments: departments.map((d) => ({ value: d.name, label: d.name })),
    users: await interviewerUsers(),
    limits: LIMITS,
    candidatefields: CANDIDATE_FIELDS,
    suggest: await jobSuggestions(),
    options: {
      status: optionsOf(LABELS.status),
      priority: optionsOf(LABELS.priority),
      jobtype: optionsOf(LABELS.jobtype),
      opening: optionsOf(LABELS.opening),
      fieldmode: optionsOf(LABELS.fieldmode),
      salper: optionsOf(LABELS.salper),
      fieldtype: optionsOf(LABELS.fieldtype),
      fieldwidth: optionsOf(LABELS.fieldwidth),
      experience: experienceOptions(),
      due: [{ value: "overdue", label: "Overdue" }, { value: "on_track", label: "On track" }],
    },
  };
}
