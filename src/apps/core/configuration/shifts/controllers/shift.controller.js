import { findShifts, findShift, insertShift, updateShift, deleteShift } from "../models/shift.model.js";
import { extractListParams } from "../../../lib/utils/query/queryHelper.js";
import { sanitizeSearch } from "../../../lib/utils/helper/helper.js";
import { isShiftLunch, netShiftHours, classifyShiftKind } from "../../../lib/utils/shift/shiftHours.util.js";
import { getCompanyDayStart } from "../../models/appConfig.model.js";
import { DEFAULT_DAY_START } from "../../app.config.js";

function parseTime(value) {
  if (value instanceof Date && !Number.isNaN(value.getTime())) {
    return `${String(value.getHours()).padStart(2, "0")}:${String(value.getMinutes()).padStart(2, "0")}:00`;
  }
  const s = String(value ?? "").trim();
  const iso = s.match(/T(\d{2}):(\d{2})/);
  const m = iso || s.match(/^(\d{1,2}):(\d{2})(?::\d{2})?$/);
  if (!m) return null;
  const h = Number(m[1]);
  const min = Number(m[2]);
  if (h > 23 || min > 59) return null;
  return `${String(h).padStart(2, "0")}:${String(min).padStart(2, "0")}:00`;
}

function isSettingAllow(raw) {
  return raw === true || raw === "true" || raw === 1 || raw === "1";
}

function enrichShift(row, dayStart = DEFAULT_DAY_START) {
  if (!row) return row;
  const { lunch, overnight, hours } = netShiftHours(row.start_time, row.end_time, row.lunch);
  return {
    ...row,
    lunch,
    overnight,
    hours,
    setting_allow: !!row.setting_allow,
    kind: classifyShiftKind(row.start_time, row.end_time, dayStart),
  };
}

function parseActiveDays(raw) {
  if (raw === undefined) return undefined;
  if (!Array.isArray(raw)) return null;
  const days = [];
  for (const d of raw) {
    const n = Number(d);
    if (!Number.isInteger(n) || n < 1 || n > 7) return null;
    if (!days.includes(n)) days.push(n);
  }
  days.sort((a, b) => a - b);
  return days.length ? days : null;
}

function normalizeCode(raw) {
  const code = String(raw ?? "").trim().toUpperCase();
  if (!code || code.length > 20) return null;
  if (!/^[A-Z0-9_-]+$/.test(code)) return null;
  return code;
}

export const getShifts = async (req, res) => {
  try {
    const { page, limit, filters, sortBy, order, search } = extractListParams(req.body, {
      sortBy: "code",
      order: "ASC",
    });

    const [result, dayStart] = await Promise.all([
      findShifts({
        filters,
        search: sanitizeSearch(search),
        sort: { by: sortBy, order },
        page,
        limit,
      }),
      getCompanyDayStart(),
    ]);

    return res.json({
      success: true,
      ...result,
      day_start: dayStart,
      data: (result.data || []).map((row) => enrichShift(row, dayStart)),
    });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
};

export const getShiftById = async (req, res) => {
  try {
    const { id } = req.body;
    if (!id) return res.status(400).json({ success: false, message: "ID required" });

    const [shift, dayStart] = await Promise.all([findShift({ id }), getCompanyDayStart()]);
    if (!shift) return res.status(404).json({ success: false, message: "Not found" });

    res.json({ success: true, data: enrichShift(shift, dayStart), day_start: dayStart });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
};

export const createShift = async (req, res) => {
  try {
    const code = normalizeCode(req.body.code);
    const start_time = parseTime(req.body.start_time);
    const end_time = parseTime(req.body.end_time);

    if (!code) return res.status(400).json({ success: false, message: "Code required" });
    if (!start_time) return res.status(400).json({ success: false, message: "Start time required" });
    if (!end_time) return res.status(400).json({ success: false, message: "End time required" });
    if (start_time === end_time) {
      return res.status(400).json({ success: false, message: "Times cannot be same" });
    }

    const active_days = parseActiveDays(req.body.active_days);
    if (req.body.active_days !== undefined && active_days === null) {
      return res.status(400).json({ success: false, message: "active_days must be 1–7" });
    }

    const [shift, dayStart] = await Promise.all([
      insertShift({
        code,
        start_time,
        end_time,
        lunch: isShiftLunch(req.body.lunch),
        setting_allow: isSettingAllow(req.body.setting_allow),
        is_active: req.body.is_active !== false && req.body.is_active !== "false",
        ...(active_days ? { active_days } : {}),
      }),
      getCompanyDayStart(),
    ]);

    res.status(201).json({
      success: true,
      data: enrichShift(shift, dayStart),
      day_start: dayStart,
      message: "Created",
    });
  } catch (err) {
    const message = err?.code === "23505" ? "Code already exists" : err.message;
    res.status(err?.code === "23505" ? 400 : 500).json({ success: false, message });
  }
};

export const updateShiftData = async (req, res) => {
  try {
    const {
      id,
      code: codeRaw,
      start_time: startRaw,
      end_time: endRaw,
      lunch: lunchRaw,
      setting_allow: settingAllowRaw,
      is_active,
      active_days: daysRaw,
    } = req.body;
    if (!id) return res.status(400).json({ success: false, message: "ID required" });

    const existing = await findShift({ id });
    if (!existing) return res.status(404).json({ success: false, message: "Not found" });

    const fields = { updated_at: new Date() };
    if (codeRaw !== undefined) {
      const code = normalizeCode(codeRaw);
      if (!code) return res.status(400).json({ success: false, message: "Code required" });
      fields.code = code;
    }
    if (startRaw !== undefined) {
      const start_time = parseTime(startRaw);
      if (!start_time) return res.status(400).json({ success: false, message: "Invalid start time" });
      fields.start_time = start_time;
    }
    if (endRaw !== undefined) {
      const end_time = parseTime(endRaw);
      if (!end_time) return res.status(400).json({ success: false, message: "Invalid end time" });
      fields.end_time = end_time;
    }
    if (lunchRaw !== undefined) fields.lunch = isShiftLunch(lunchRaw);
    if (settingAllowRaw !== undefined) fields.setting_allow = isSettingAllow(settingAllowRaw);
    if (daysRaw !== undefined) {
      const active_days = parseActiveDays(daysRaw);
      if (active_days === null) {
        return res.status(400).json({ success: false, message: "active_days must be 1–7" });
      }
      fields.active_days = active_days;
    }
    if (is_active !== undefined) {
      fields.is_active = is_active === true || is_active === "true" || is_active === 1;
    }

    const start = parseTime(fields.start_time ?? existing.start_time);
    const end = parseTime(fields.end_time ?? existing.end_time);
    if (start && end && start === end) {
      return res.status(400).json({ success: false, message: "Times cannot be same" });
    }

    const [rows, dayStart] = await Promise.all([updateShift(fields, { id }), getCompanyDayStart()]);
    if (!rows.length) return res.status(404).json({ success: false, message: "Not found" });

    res.json({
      success: true,
      data: enrichShift(rows[0], dayStart),
      day_start: dayStart,
      message: "Updated",
    });
  } catch (err) {
    const message = err?.code === "23505" ? "Code already exists" : err.message;
    res.status(err?.code === "23505" ? 400 : 500).json({ success: false, message });
  }
};

export const toggleShiftStatus = async (req, res) => {
  try {
    const { id } = req.body;
    if (!id) return res.status(400).json({ success: false, message: "ID required" });

    const existing = await findShift({ id });
    if (!existing) return res.status(404).json({ success: false, message: "Not found" });

    const [rows, dayStart] = await Promise.all([
      updateShift({ is_active: !existing.is_active, updated_at: new Date() }, { id }),
      getCompanyDayStart(),
    ]);

    res.json({ success: true, data: enrichShift(rows[0], dayStart), day_start: dayStart });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
};

export const deleteShiftData = async (req, res) => {
  try {
    const { id } = req.body;
    if (!id) return res.status(400).json({ success: false, message: "ID required" });

    const rows = await deleteShift({ id });
    if (!rows.length) return res.status(404).json({ success: false, message: "Not found" });

    res.json({ success: true, message: "Deleted" });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
};
