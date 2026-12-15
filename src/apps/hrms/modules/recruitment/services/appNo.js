import crypto from "crypto";
import { RECRUITMENT } from "../../../lib/config/recruitment.config.js";

/** Random public codes: JA-7K3M9Q (app) / JO-7K3M9Q (job). Change prefixes in recruitment.config.js. */
const CHARS = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";

function makeNo(prefix, fallback) {
  const p = String(prefix || "").toUpperCase().replace(/[^A-Z0-9]/g, "") || fallback;
  let code = "";
  for (let i = 0; i < 6; i += 1) code += CHARS[crypto.randomInt(CHARS.length)];
  return `${p}-${code}`;
}

export const newAppNo = () => makeNo(RECRUITMENT.APPNO_PREFIX, "JA");
export const newJobNo = () => makeNo(RECRUITMENT.JOBNO_PREFIX, "JO");
export const isJobNo = (s) => /^[A-Z0-9]+-[A-Z0-9]{6}$/i.test(String(s || "").trim());

async function withRetry(fn, index, make) {
  for (let i = 1; ; i += 1) {
    try {
      return await fn(make());
    } catch (err) {
      if (err?.code === "23505" && err?.constraint === index && i < 5) continue;
      throw err;
    }
  }
}

export const withNewAppNo = (fn) => withRetry(fn, "hrms_job_application_appno_uq", newAppNo);
export const withNewJobNo = (fn) => withRetry(fn, "hrms_job_slug_uq", newJobNo);
