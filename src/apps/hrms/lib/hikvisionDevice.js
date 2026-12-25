import { createHash, randomBytes } from "node:crypto";
import fetch from "node-fetch";
import config from "../../../config/app/config.js";

const DEVICE = config.hrmsErpApi.hikDevice;

function md5(value) {
  return createHash("md5").update(value).digest("hex");
}

function digestHeader({ www, method, url, user, pass }) {
  const pick = (k) => (www.match(new RegExp(`${k}="?([^",]+)`, "i")) || [])[1] || "";
  const realm = pick("realm");
  const nonce = pick("nonce");
  const qop = pick("qop") || "auth";
  const { pathname, search } = new URL(url);
  const uri = pathname + search;
  const nc = "00000001";
  const cnonce = randomBytes(8).toString("hex");
  const response = md5(`${md5(`${user}:${realm}:${pass}`)}:${nonce}:${nc}:${cnonce}:${qop}:${md5(`${method}:${uri}`)}`);
  return `Digest username="${user}", realm="${realm}", nonce="${nonce}", uri="${uri}", algorithm=MD5, qop=${qop}, nc=${nc}, cnonce="${cnonce}", response="${response}"`;
}

async function parseDeviceResponse(res) {
  const text = await res.text();
  let json = {};
  try {
    json = text?.trim() ? JSON.parse(text) : {};
  } catch {
    json = { success: false, message: "Non-JSON machine response" };
  }
  const statusCode = json?.statusCode ?? json?.data?.statusCode;
  const deviceOk = statusCode == null || Number(statusCode) === 1;
  const success = res.ok && json?.success !== false && deviceOk;
  return {
    ok: success,
    json: {
      ...json,
      success,
      message: json?.message || json?.errorMsg || json?.statusString || json?.subStatusCode || "",
      data: json?.data ?? json,
    },
  };
}

/** Digest-auth call to the Hikvision device. Used when the hikconnect proxy has no modify/blacklist action. */
export async function hikvisionDeviceRequest(method, path, payload) {
  if (!DEVICE?.url || !DEVICE?.user || !DEVICE?.password) {
    return { ok: false, json: { success: false, message: "Machine device login is not configured." } };
  }

  const url = `${String(DEVICE.url).replace(/\/$/, "")}${path}`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), DEVICE.timeoutMs);
  const headers = { "Content-Type": "application/json" };
  const body = payload == null ? undefined : JSON.stringify(payload);

  try {
    const first = await fetch(url, { method, headers, body, signal: controller.signal });
    if (first.status !== 401) return parseDeviceResponse(first);

    const www = first.headers.get("www-authenticate") || "";
    await first.arrayBuffer();
    const Authorization = digestHeader({ www, method, url, user: DEVICE.user, pass: DEVICE.password });
    const second = await fetch(url, { method, headers: { ...headers, Authorization }, body, signal: controller.signal });
    return parseDeviceResponse(second);
  } catch (err) {
    const reason = err?.name === "AbortError" ? "timeout" : err?.message || "fetch failed";
    return { ok: false, json: { success: false, message: `Cannot reach machine (${url}): ${reason}` } };
  } finally {
    clearTimeout(timer);
  }
}

export async function hikvisionModifyUser(userInfo) {
  return hikvisionDeviceRequest("PUT", "/ISAPI/AccessControl/UserInfo/Modify?format=json", { UserInfo: userInfo });
}
