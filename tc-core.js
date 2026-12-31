// Shared code for the E&C time clock (employee page and admin panel).
//
// Database layout (Firebase Realtime Database, project eandccourier-36fcc):
//   timeclock/settings                 { reminderMinutes, weekStart, longShiftHours, ... }  reminderMinutes: someone not
//                                        punched in by then (minutes after their scheduled start) shows as Late on the
//                                        admin live board. longShiftHours: a shift this long asks "Did you forget to punch
//                                        out?" at punch out, and shows under Long shifts in the admin Inbox
//   timeclock/employees/{ek}           { email, name, active, removed, spot, schedule: { sun..sat: { start, end } } }
//       spot                             the id of their punch spot (timeclock/spots), when it isn't the shop
//       removed                          true once the admin removes them: they can't punch in and are hidden from the
//                                        live board, but their punches still show on timesheets and exports
//   timeclock/shifts/{ek}/{shiftId}    { in, out, vehicleId, vehicleName, nickname, shop, src, edited,
//                                        inLoc, inAddr, outLoc, outAddr, vans, swapHint, oil }
//       vehicleId/vehicleName/nickname   the van the driver has now
//       shop                             true while they're working in the shop instead of driving
//       src / edited                     src "admin": added by the office. edited { by, at, note, req }: last office change;
//                                        req is the driver's "Fix a punch" request it was for. The driver sees the change
//                                        only when they asked for it (fixAskedFor()); otherwise it shows as a normal punch
//       inLoc / outLoc                   where the phone was at the punch: { lat, lng, acc, at } or { err }
//       inAddr / outAddr                 the street address for it, added by the admin panel (Google geocoder)
//       vans/{id}                        every van change in the shift: { at, vehicleId, vehicleName, how, by, loc, addr }
//                                        how: "pick" | "swap" | "shop" (moved to the shop, no vehicle)
//                                           | "taken" (another driver took it; written by the server)
//                                           | "admin" (changed by an admin: the van, or none when vehicleId is missing)
//       tap / outTap                     the phone's time when the punch button was pressed (server-corrected). The
//                                        punch itself is the server's time when it arrived, so a punch sent late
//                                        (no signal) shows both; see sentLate(). A late punch out counts from outTap
//                                        (countedOut()); a late punch in waits for the office (lateSeen, or "Use the phone's time")
//       lateSeen                         the office kept the server's time for a late punch in: { by, at }
//       longSeen                         the office said a long shift is right (Inbox → Long shifts): { by, at }
//       swapHint                         set by the server when another driver takes this driver's van:
//                                        { at, by, vehicleId, vehicleName, suggestId, suggestName }
//       oil                              the oil check: { done, at, how, seenBy, seenAt } or { due: false, at } when
//                                        the vehicle's oil check wasn't due that shift (see oilState(), oilDue())
//   timeclock/vehicle_claims/{gpsId}   { ek, email, name, nickname, shiftId, vehicleName, at, fromId, fromName }
//   timeclock/audit/{id}               admin edit history
//   timeclock/open/{ek}                the id of the employee's newest shift, written with each punch in, so the
//                                        database rules can refuse a second open shift
//   timeclock/requests/{ek}/{id}       "Fix my punch" requests: { at, kind, day, inTime, outTime, shiftId, note,
//                                        status: "open" | "done" | "declined", reply, by, doneAt }
//   timeclock/van_reports/{id}         problems drivers report with a van: { at, ek, name, vehicleId, vehicleName, shiftId,
//                                        text, status: "open" | "fixed", fixNote, by, doneAt }
//   timeclock/vans/{van_id}            vans with no GPS unit, added by an admin: { name, at, by }
//   timeclock/spots/{id}               punch spots other than the shop: { name, lat, lng, radius, addr, at, by }
// {ek} is the employee's email in lower case with "." replaced by "," (keys can't contain ".").
//
// GPS units and their nicknames are the ones RouteWatcher uses:
//   developer/dispatch_dashboard/drivers/{gpsId}            { name, deviceId, color, ... }
//   developer/dispatch_dashboard/driver_nicknames/{gpsId}   "Matt"
import { initializeApp } from "https://www.gstatic.com/firebasejs/12.19.0/firebase-app.js";
import { initializeAuth, indexedDBLocalPersistence, browserLocalPersistence, browserSessionPersistence } from "https://www.gstatic.com/firebasejs/12.19.0/firebase-auth.js";
import { getDatabase } from "https://www.gstatic.com/firebasejs/12.19.0/firebase-database.js";
import { firebaseConfig } from "./firebase-config.js";

// The Firebase code the imports above load. Garage (the garage repo) loads the rest of the Firebase SDK from here, so
// it always uses the same version as this file; keep it the same as the three imports above.
export const FIREBASE_SDK = "https://www.gstatic.com/firebasejs/12.19.0/";

export const app = initializeApp(firebaseConfig);
// Sign-in kept on the phone the same way getAuth() keeps it (so nobody is signed out by this), but without Google's
// pop-up/redirect sign-in helper: on phones getAuth() downloads it (apis.google.com and an iframe from firebaseapp.com)
// before it even says who is signed in, which held up the driver's data and the sending of punches on every open.
// The time clock, the admin panel and Garage only sign in with an email and password, which doesn't need it.
export const auth = initializeAuth(app, { persistence: [indexedDBLocalPersistence, browserLocalPersistence, browserSessionPersistence] });
export const db = getDatabase(app);

// Accounts that can open the admin panel. The database rules (Firebase console) list the same emails, so change both together.
export const ADMIN_EMAILS = ["justin@ec.com", "desirae@ec.com", "celeste@ec.com"];
export const EMAIL_DOMAIN = "@ec.com";
export const TZ = "America/Winnipeg"; // Brandon, MB runs on Central Time

export const P = {
    settings: "timeclock/settings",
    employees: "timeclock/employees",
    shifts: "timeclock/shifts",
    claims: "timeclock/vehicle_claims",
    audit: "timeclock/audit",
    open: "timeclock/open",
    requests: "timeclock/requests",
    vanReports: "timeclock/van_reports",
    vans: "timeclock/vans",
    spots: "timeclock/spots",
    oilPlan: "timeclock/oil_plan",
    oilLast: "timeclock/oil_last",
    noticeAcks: "timeclock/notice_acks",
    gps: "developer/dispatch_dashboard/drivers",
    nicknames: "developer/dispatch_dashboard/driver_nicknames"
};

// One-time reminders for the drivers an admin picks in Staff (employees/{ek}/notices/{id} = true):
// the punch time reminder, the vehicle pick reminder, the change vehicle reminder and the oil check reminder. The driver's tap on its button is saved at
// notice_acks/{ek}/{id} (server time) and it doesn't show again. Turning it off and on again in Staff clears that,
// so it shows once more. The rules allow any id here, so a new reminder needs no rules change.
export const PUNCH_NOTICE = "punch";
export const PICK_NOTICE = "pick";
export const VEHICLE_NOTICE = "vehicle";
export const OIL_NOTICE = "oil";
export function noticeDue(emp, acks, id) {
    return !!(emp && emp.notices && emp.notices[id] === true) && !(acks && typeof acks[id] === "number");
}

// A driver's usual vehicle (Staff → Edit employee): picked for them every time they punch in while its switch is on.
// employees/{ek}/usualVehicle = { on, id, name }. Turned off, the vehicle is kept, so turning it on again remembers it.
export function usualVehicle(emp) {
    const u = emp && emp.usualVehicle;
    return u && u.on === true && typeof u.id === "string" && u.id ? { id: u.id, name: String(u.name || "").trim() || u.id } : null;
}

export const PAY_WEEK_START = 5; // pay weeks always run Friday to Thursday (payday is Friday)
export const DEFAULT_SETTINGS = { reminderMinutes: 10, weekStart: PAY_WEEK_START, shopRadius: 500, longShiftHours: 14 };
export const LONG_SHIFT_MIN_HOURS = 4, LONG_SHIFT_MAX_HOURS = 24;
export const DOW_KEYS = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];
export const DOW_SHORT = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
export const DOW_LONG = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
export const NICKNAME_MAX = 24; // RouteWatcher's nickname input allows 24 characters

export function settingsWithDefaults(v) {
    const s = Object.assign({}, DEFAULT_SETTINGS, v || {});
    s.reminderMinutes = clampInt(s.reminderMinutes, 0, 240, DEFAULT_SETTINGS.reminderMinutes);
    s.weekStart = PAY_WEEK_START; // fixed, whatever an older saved setting says
    s.shopRadius = clampInt(s.shopRadius, 50, 50000, DEFAULT_SETTINGS.shopRadius);
    s.longShiftHours = clampInt(s.longShiftHours, LONG_SHIFT_MIN_HOURS, LONG_SHIFT_MAX_HOURS, DEFAULT_SETTINGS.longShiftHours);
    // Where the shop is, for flagging punches made far from it (Settings → Shop location). Both or neither.
    const lat = Number(s.shopLat), lng = Number(s.shopLng);
    if (s.shopLat === undefined || s.shopLat === null || s.shopLat === "" || !isFinite(lat) || Math.abs(lat) > 90 ||
        s.shopLng === undefined || s.shopLng === null || s.shopLng === "" || !isFinite(lng) || Math.abs(lng) > 180) {
        delete s.shopLat; delete s.shopLng;
    } else { s.shopLat = lat; s.shopLng = lng; }
    return s;
}

function clampInt(v, min, max, fallback) {
    const n = parseInt(v, 10);
    return isFinite(n) ? Math.min(max, Math.max(min, n)) : fallback;
}

// ---------- People ----------
export function normEmail(email) { return String(email || "").trim().toLowerCase(); }
export function emailKey(email) { return normEmail(email).replace(/\./g, ","); }
export function isAdminEmail(email) { return ADMIN_EMAILS.includes(normEmail(email)); }

function capitalize(word) { return word ? word.charAt(0).toUpperCase() + word.slice(1) : ""; }

export function displayName(emp, email) {
    const name = emp && typeof emp.name === "string" ? emp.name.trim() : "";
    if (name) return name;
    const local = normEmail(email || (emp && emp.email)).split("@")[0];
    return local.split(/[._-]+/).filter(Boolean).map(capitalize).join(" ") || "Employee";
}

export function firstName(emp, email) { return displayName(emp, email).split(/\s+/)[0]; }

// The name a GPS gets in RouteWatcher: Matt@ec.com -> "Matt" (or the first name the admin entered)
export function nicknameFor(emp, email) { return firstName(emp, email).slice(0, NICKNAME_MAX); }

export function initials(name) {
    return String(name || "?").split(/\s+/).filter(Boolean).slice(0, 2).map(w => w.charAt(0).toUpperCase()).join("") || "?";
}

// ---------- Time (always in Brandon, MB time, whatever the device is set to) ----------
// Manitoba stopped changing its clocks: it stays on UTC-5 all year, starting when it would have fallen back
// (2026-11-01, 2:00 AM; the change took effect 2026-10-31). A phone or computer only knows that once its own software
// has the update, so from then on the time clock works out Brandon time itself instead of asking the device.
// Times before then use the device's time zone rules, which are right for the past.
export const FIXED_OFFSET_FROM = Date.UTC(2026, 10, 1, 7); // 2026-11-01 2:00 AM CDT, already UTC-5 on both sides
const FIXED_OFFSET_MS = -5 * 3600000;
// The instant to format and the time zone to format it in, so the formatted wall time is Brandon's
function wall(ts) {
    return ts >= FIXED_OFFSET_FROM ? { date: new Date(ts + FIXED_OFFSET_MS), zone: "UTC" } : { date: new Date(ts), zone: TZ };
}
const fmtCache = {};
function formatter(name, zone, opts) {
    const key = name + "|" + zone;
    return fmtCache[key] || (fmtCache[key] = new Intl.DateTimeFormat(name === "parts" ? "en-US" : "en-CA", Object.assign({ timeZone: zone }, opts)));
}
const PARTS = { hourCycle: "h23", weekday: "short", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit" };

export function zoned(ts) {
    const out = {}, w = wall(ts);
    for (const p of formatter("parts", w.zone, PARTS).formatToParts(w.date)) out[p.type] = p.value;
    const hh = parseInt(out.hour, 10) % 24;
    return {
        y: +out.year, m: +out.month, d: +out.day, hh: hh, mm: +out.minute, ss: +out.second,
        dow: DOW_SHORT.indexOf(out.weekday)
    };
}

function tzOffset(ts) {
    const z = zoned(ts);
    return Date.UTC(z.y, z.m - 1, z.d, z.hh, z.mm, z.ss) - Math.floor(ts / 1000) * 1000;
}

// Brandon wall-clock time -> epoch ms (handles daylight saving changes)
export function epochFromZoned(y, m, d, hh, mm) {
    const guess = Date.UTC(y, m - 1, d, hh || 0, mm || 0);
    const first = guess - tzOffset(guess);
    return guess - tzOffset(first);
}

const pad2 = n => String(n).padStart(2, "0");

export function dayKey(ts) { const z = zoned(ts); return z.y + "-" + pad2(z.m) + "-" + pad2(z.d); }
export function parseDayKey(key) { const [y, m, d] = key.split("-").map(Number); return { y, m, d }; }
export function addDaysKey(key, n) {
    const { y, m, d } = parseDayKey(key);
    return new Date(Date.UTC(y, m - 1, d + n)).toISOString().slice(0, 10);
}
export function dowOfKey(key) { const { y, m, d } = parseDayKey(key); return new Date(Date.UTC(y, m - 1, d)).getUTCDay(); }
export function keyToEpoch(key, hhmm) {
    const { y, m, d } = parseDayKey(key);
    const [hh, mm] = (hhmm || "00:00").split(":").map(Number);
    return epochFromZoned(y, m, d, hh, mm);
}
export function weekStartKey(key, weekStart) { return addDaysKey(key, -((dowOfKey(key) - weekStart + 7) % 7)); }
export function weekDays(startKey) { return Array.from({ length: 7 }, (_, i) => addDaysKey(startKey, i)); }
export function hhmmOf(ts) { const z = zoned(ts); return pad2(z.hh) + ":" + pad2(z.mm); }

const TIME = { hour: "numeric", minute: "2-digit", hour12: true };
const DATE = { weekday: "short", month: "short", day: "numeric" };
const LONG_DATE = { weekday: "long", month: "long", day: "numeric" };
const fmtWall = (name, opts, ts) => { const w = wall(ts); return formatter(name, w.zone, opts).format(w.date); };

const tidy = s => s.replace(/\./g, "").replace(/\s+/g, " ").replace(/am|pm/i, m => m.toUpperCase());
export function fmtTime(ts) { return ts ? tidy(fmtWall("time", TIME, ts)) : "—"; }
export function fmtDate(ts) { return tidy(fmtWall("date", DATE, ts)); }
export function fmtLongDate(ts) { return fmtWall("long", LONG_DATE, ts); }
export function fmtKey(key, long) {
    const ts = keyToEpoch(key, "12:00");
    return long ? fmtLongDate(ts) : fmtDate(ts);
}
export function fmtHHMM(hhmm) {
    if (!hhmm) return "";
    const [h, m] = hhmm.split(":").map(Number);
    return (h % 12 || 12) + ":" + pad2(m) + " " + (h < 12 ? "AM" : "PM");
}

export function fmtDur(ms) {
    const mins = Math.max(0, Math.floor(ms / 60000));
    const h = Math.floor(mins / 60), m = mins % 60;
    return h ? h + "h " + pad2(m) + "m" : m + "m";
}
export function fmtClockDur(ms) {
    const s = Math.max(0, Math.floor(ms / 1000));
    return Math.floor(s / 3600) + ":" + pad2(Math.floor(s / 60) % 60) + ":" + pad2(s % 60);
}
export function fmtHours(ms) { return (Math.max(0, ms) / 3600000).toFixed(2); }

// ---------- Shifts ----------
export function shiftList(obj) {
    return Object.entries(obj || {})
        .filter(([, s]) => s && typeof s.in === "number")
        .map(([id, s]) => Object.assign({ id: id }, s))
        .sort((a, b) => a.in - b.in);
}

// Hours are counted to the minute: each punch counts as the minute on the clock, and seconds are ignored
// (5:52:59 counts as 5:52). The saved punch times are not changed.
export function punchMinute(ts) {
    return Math.floor(ts / 60000) * 60000;
}

export function shiftMs(s, now) {
    const end = typeof s.out === "number" ? countedOut(s) : now;
    return Math.max(0, punchMinute(end) - punchMinute(s.in));
}

export function openShift(list) {
    for (let i = list.length - 1; i >= 0; i--) if (typeof list[i].out !== "number") return list[i];
    return null;
}

// The punch a "Fix a punch" request is about (list sorted by punch in). A driver who punched out after midnight may pick
// the day they punched out, so with no punch starting that day, one from the day before that ran into it counts too
// (not for a missed punch in). A missed punch out takes the one still on the clock; the others take the first of the day.
export function punchForFix(list, day, kind) {
    let onDay = list.filter(s => dayKey(s.in) === day);
    if (!onDay.length && kind !== "in") {
        const prev = addDaysKey(day, -1);
        onDay = list.filter(s => dayKey(s.in) === prev && (typeof s.out !== "number" || dayKey(s.out) === day));
    }
    if (!onDay.length) return null;
    return kind === "out" ? (onDay.filter(s => typeof s.out !== "number").pop() || onDay[onDay.length - 1]) : onDay[0];
}

// Whether the driver asked for this punch to be fixed ("Fix a punch"). The driver only sees "Changed by the office" or
// "Added by the office" on a punch they asked about; any other office change shows as a normal punch. Returns the request's
// id (or "asked" for a fix made before edited.req was saved) or null. reqs: that driver's timeclock/requests/{ek}.
//   edited.req                 saved since 2026-11 when the office saves a punch from the driver's request (kept on later edits)
//   a done request for it      the request names the punch (shiftId)
//   "Driver asked: …" note     the note the admin panel fills in from a request (older fixes, or a request with no punch)
export function fixAskedFor(s, reqs) {
    if (!s) return null;
    const e = s.edited && typeof s.edited === "object" ? s.edited : null;
    if (e && typeof e.req === "string" && e.req) return e.req;
    for (const [id, r] of Object.entries(reqs || {})) if (r && r.status === "done" && s.id && r.shiftId === s.id) return id;
    if (e && typeof e.note === "string" && /^Driver asked:/.test(e.note)) return "asked";
    return null;
}

// The note under a punch on the driver's My week: only for an office change the driver asked for
export function officeNote(s, reqs) {
    if (!s || (s.src !== "admin" && !s.edited) || !fixAskedFor(s, reqs)) return "";
    return s.src === "admin" ? "Added by the office." : "Changed by the office.";
}

// The other punches that share time with a punch from inTs to outTs (null: still on the clock), so hours aren't counted twice
export function overlapping(list, inTs, outTs, exceptId, now) {
    const end = typeof outTs === "number" ? outTs : now;
    return list.filter(s => s.id !== exceptId && s.in < end && (typeof s.out === "number" ? s.out : now) > inTs);
}

// Overtime: hours past 8 in a day. There is no weekly overtime.
export const DAILY_OT_MS = 8 * 3600000;

// Hours per day for one week, split into regular and overtime; a shift counts on the day it started.
// Shifts are taken in time order: within a day the first 8 hours worked are regular and the rest
// is overtime. Weekly totals are just the days added up; there is no weekly overtime threshold.
export function weekTotals(list, days, now) {
    const byDay = {}, byShift = {};
    days.forEach(k => { byDay[k] = { ms: 0, regular: 0, overtime: 0, shifts: [] }; });
    let total = 0, regular = 0, overtime = 0;
    const ordered = list.slice().sort((a, b) => a.in - b.in);
    for (const s of ordered) {
        const k = dayKey(s.in);
        const day = byDay[k];
        if (!day) continue;
        const ms = shiftMs(s, now);
        const reg = Math.min(ms, Math.max(0, DAILY_OT_MS - day.ms)); // part inside the day's first 8 h
        const ot = ms - reg;
        byShift[s.id] = { regular: reg, overtime: ot };
        day.ms += ms; day.regular += reg; day.overtime += ot;
        day.shifts.push(s);
        total += ms; regular += reg; overtime += ot;
    }
    days.forEach(k => byDay[k].shifts.sort((a, b) => a.in - b.in));
    return { byDay, byShift, total, regular, overtime };
}

export function scheduleFor(emp, key) {
    const day = emp && emp.schedule ? emp.schedule[DOW_KEYS[dowOfKey(key)]] : null;
    return day && day.start ? day : null;
}

// ---------- Oil check ----------
// shifts/{ek}/{id}/oil = { done, at, how, seenBy, seenAt }: whether the driver checked the oil on a shift with a
// vehicle. how: "box" (they ticked the glowing box) or "out" (asked at punch out). seenBy/seenAt: an admin dealt with
// a "not checked" in the Inbox. Shop and "Not driving today" shifts have no oil check.
export function hadVehicle(shift) {
    return !!shift && (!!shift.vehicleId || Object.values(shift.vans || {}).some(v => v && v.vehicleId));
}
// "none" (no vehicle), "checked", "notdue" (the vehicle's oil check wasn't due), "waiting" (on the clock, not checked
// yet) or "missed" (said no, or never answered)
export function oilState(shift) {
    if (!hadVehicle(shift)) return "none";
    if (shift.oil && shift.oil.done === true) return "checked";
    if (shift.oil && shift.oil.due === false && shift.oil.done === undefined) return "notdue";
    return typeof shift.out === "number" ? "missed" : "waiting";
}
// Vehicle swaps: the driver handing a vehicle to another driver is the one asked about its oil, right then
// (oil.how "swap", with oil.vehicle the vehicle they handed off). After that answer, yes or no, the shift's oil is
// settled: no more oil questions that shift, not for the vehicle they get either.
export function oilSettled(shift) {
    return !!(shift && shift.oil && (shift.oil.done === true || (shift.oil.how === "swap" && typeof shift.oil.done === "boolean")));
}
// The vehicle the oil answer was about: the handed-off one for a swap answer, else "" (the shift's vehicle)
export function oilHandoffVehicle(shift) {
    return shift && shift.oil && shift.oil.how === "swap" && typeof shift.oil.vehicle === "string" ? shift.oil.vehicle : "";
}
// The office moved an on-the-clock driver from one vehicle to another (Edit punch, Vehicles → Choose driver or
// RouteWatcher's "Who's driving this?"): the vehicle they gave up, which is theirs to answer for (vehicle swap rule),
// as { entryId, vehicleName }. The gave-up vehicle is the one in the history entry just before the office's change, or
// the one another driver took from them. Null when the latest change isn't the office giving them their vehicle now, or
// the shift's oil is already answered. Whether that vehicle's oil was due is up to the caller.
export function officeHandoff(shift) {
    if (!shift || typeof shift.out === "number" || !shift.vehicleId) return null;
    if (shift.oil && typeof shift.oil.done === "boolean") return null; // answered (or said no) already
    const list = vanHistory(shift), last = list[list.length - 1], prev = list[list.length - 2];
    if (!last || !prev || last.how !== "admin" || last.vehicleId !== shift.vehicleId) return null;
    const name = prev.vehicleId ? (prev.vehicleId !== last.vehicleId ? prev.vehicleName || prev.vehicleId : "")
        : prev.how === "taken" ? prev.takenName || prev.takenId || "" : "";
    return name ? { entryId: last.id, vehicleName: String(name) } : null;
}

// ---------- Oil check schedule ----------
// oil_plan = { def: plan, vehicles: { [vanKey]: plan }, ask: { [vanKey]: time } }: how often each vehicle's oil is
// checked (Admin → Vehicles). A vehicle with no plan of its own uses def; with no def it's every shift.
// plan = { mode, every, days }, plus askFrom from ask (the office's "Ask at next shift")
//   mode "shift"  every shift (how it worked before there was a schedule)
//        "every"  once every `every` days (1 = once a day), counted from the last check
//        "days"   on the chosen days of the week (days = { mon: true, thu: true }); if nobody checks it on one of those
//                 days, the next driver to take it is asked
//        "never"  no oil check for this vehicle
//   askFrom   the office asked for a check: it's due until a driver checks it after that time
// oil_last/{vanKey} = { at, ek, by, shiftId, vehicleName }: the last time any driver said they checked that vehicle.
export const OIL_MODES = ["shift", "every", "days", "never"];
export const OIL_EVERY_MAX = 60;
export function cleanOilPlan(p) {
    const mode = p && OIL_MODES.includes(p.mode) ? p.mode : "shift";
    const out = { mode: mode };
    if (mode === "every") out.every = Math.min(OIL_EVERY_MAX, Math.max(1, Math.round(Number(p.every)) || 1));
    if (mode === "days") {
        const days = {};
        for (const d of DOW_KEYS) if (p.days && p.days[d] === true) days[d] = true;
        if (!Object.keys(days).length) return { mode: "shift" }; // no day picked: treated as every shift
        out.days = days;
    }
    if (p && typeof p.askFrom === "number" && mode !== "never" && mode !== "shift") out.askFrom = p.askFrom;
    return out;
}
// The plan for a vehicle (by its name), and whether it's the vehicle's own or the default
export function oilPlanFor(plans, vehicleName) {
    const key = vanKey(vehicleName);
    const own = key && plans && plans.vehicles ? plans.vehicles[key] : null;
    const ask = key && plans && plans.ask ? plans.ask[key] : null;
    const plan = cleanOilPlan(Object.assign({}, own || (plans && plans.def), typeof ask === "number" ? { askFrom: ask } : {}));
    return own ? Object.assign(plan, { own: true }) : plan;
}
// The day the next oil check is due: a day key (today or earlier means due now), "shift" (every shift) or null (never)
export function oilNextDue(plan, last, t) {
    plan = cleanOilPlan(plan);
    if (plan.mode === "never") return null;
    if (plan.mode === "shift") return "shift";
    const today = dayKey(t);
    const lastAt = last && typeof last.at === "number" ? last.at : null;
    if (lastAt === null || (plan.askFrom && lastAt < plan.askFrom)) return today;
    const lastDay = dayKey(lastAt);
    if (plan.mode === "every") return addDaysKey(lastDay, plan.every);
    for (let i = 1; i <= 7; i++) {                  // the first chosen day after the last check
        const k = addDaysKey(lastDay, i);
        if (plan.days[DOW_KEYS[dowOfKey(k)]]) return k;
    }
    return today;
}
export function oilDue(plan, last, t) {
    const next = oilNextDue(plan, last, t);
    return next === "shift" || (next !== null && next <= dayKey(t));
}

// ---------- Long shifts (a forgotten punch out) ----------
// How long the shift has been, when it's at least the office's limit (Settings → Long shifts); null otherwise.
// Measured from punch in to punch out (or now, still on the clock), to the second.
export function longShift(s, settings, now) {
    if (!s || typeof s.in !== "number") return null;
    const ms = (typeof s.out === "number" ? countedOut(s) : now) - s.in;
    return ms >= settingsWithDefaults(settings).longShiftHours * 3600000 ? ms : null;
}

// ---------- Punches sent late ----------
// A punch made with no signal reaches the server later; the shift then also has the time the button was pressed.
export const SENT_LATE_MS = 2 * 60000;
// { in, out }: the pressed time of each punch that arrived more than 2 minutes late (or null)
export function sentLate(s) {
    const late = (at, tap) => typeof at === "number" && typeof tap === "number" && at - tap > SENT_LATE_MS ? tap : null;
    return { in: late(s && s.in, s && s.tap), out: late(s && s.out, s && s.outTap) };
}
// The punch out the hours count from: a punch out that arrived late counts from when it was pressed (never before the
// punch in). That can only lower the hours, so it can't be used to gain time. A late punch in counts from when it
// arrived until the office says otherwise (Admin → Inbox → Late punches), because a phone's time could be changed.
export function countedOut(s) {
    const tap = sentLate(s).out;
    return tap === null ? s.out : Math.max(s.in, tap);
}

// ---------- Distances ----------
// Metres between two { lat, lng } points (haversine)
export function distanceM(a, b) {
    const R = 6371000, rad = Math.PI / 180;
    const dLat = (b.lat - a.lat) * rad, dLng = (b.lng - a.lng) * rad;
    const h = Math.sin(dLat / 2) ** 2 + Math.cos(a.lat * rad) * Math.cos(b.lat * rad) * Math.sin(dLng / 2) ** 2;
    return 2 * R * Math.asin(Math.min(1, Math.sqrt(h)));
}
export function fmtDistance(m) { return m < 1000 ? Math.round(m) + " m" : (m / 1000).toFixed(m < 10000 ? 1 : 0) + " km"; }
// How far a punch location is from the shop, when it's past the allowed radius; null otherwise (or no shop set)
export function farFromShop(loc, settings) {
    return farFromPlace(loc, shopPlace(settings));
}
// How far a punch location is from a place { lat, lng, radius }, when it's past the place's radius; null otherwise
export function farFromPlace(loc, place) {
    if (!hasCoords(loc) || !place || typeof place.lat !== "number" || typeof place.lng !== "number") return null;
    const d = distanceM(loc, place);
    return d > place.radius ? d : null;
}

// ---------- Punch spots ----------
// timeclock/spots/{id} = { name, lat, lng, radius, addr, at, by }: places other than the shop where drivers start and
// end their day (Admin → Settings → Punch spots). An employee's punch spot is employees/{ek}/spot = the spot's id.
// Their punches in and out are flagged when far from that spot instead of the shop; with no spot it's the shop.
export const SPOT_NAME_MAX = 40;
export const SPOT_RADIUS_MIN = 50, SPOT_RADIUS_MAX = 50000;
// The shop as a place, or null when no shop location is set
export function shopPlace(settings) {
    if (!settings || typeof settings.shopLat !== "number" || typeof settings.shopLng !== "number") return null;
    return { id: "", name: "shop", lat: settings.shopLat, lng: settings.shopLng, radius: settings.shopRadius };
}
// Only the spots that have a name and a usable location, with the radius kept in range
export function cleanSpots(raw) {
    const out = {};
    for (const [id, s] of Object.entries(raw || {})) {
        if (!s || typeof s !== "object") continue;
        const name = String(s.name || "").trim().slice(0, SPOT_NAME_MAX);
        const lat = Number(s.lat), lng = Number(s.lng);
        if (!name || s.lat === null || s.lat === "" || s.lng === null || s.lng === "" || !isFinite(lat) || !isFinite(lng) ||
            Math.abs(lat) > 90 || Math.abs(lng) > 180) continue;
        out[id] = Object.assign({}, s, { id: id, name: name, lat: lat, lng: lng, radius: clampInt(s.radius, SPOT_RADIUS_MIN, SPOT_RADIUS_MAX, DEFAULT_SETTINGS.shopRadius) });
    }
    return out;
}
// A shift where the driver worked in the shop (picked Shop, or an admin set it): checked against the shop
export function shopShift(shift) {
    return !!shift && (!!shift.shop || Object.values(shift.vans || {}).some(v => v && v.how === "shop"));
}
// The place a shift's punches in and out are checked against: the employee's punch spot, or the shop (also for shop
// shifts, and when their spot was removed). null when neither is set. spots: cleanSpots() output.
export function punchPlace(emp, shift, spots, settings) {
    const id = emp && typeof emp.spot === "string" ? emp.spot : "";
    if (id && spots && spots[id] && !shopShift(shift)) return spots[id];
    return shopPlace(settings);
}

// ---------- Date ranges ----------
// Every day key from `from` to `to`, inclusive
export function rangeDays(from, to) {
    const out = [];
    for (let k = from; k <= to && out.length < 1000; k = addDaysKey(k, 1)) out.push(k);
    return out;
}

// ---------- GPS units (from RouteWatcher) ----------
export function gpsList(drivers) {
    return Object.entries(drivers || {})
        .filter(([, d]) => d && String(d.deviceId || "").trim())
        .map(([id, d]) => ({ id: id, name: String(d.name || "").trim() || "Unnamed GPS", color: d.color || "#ffcc00" }))
        .sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: "base" }));
}

// Vans with no GPS unit, added by an admin: timeclock/vans/{id} = { name }. Their ids start with
// "van_", so they never clash with a GPS id. They are claimed and swapped like GPS vans, but have no
// RouteWatcher nickname.
export const VAN_PREFIX = "van_";
export function isManualVan(id) { return String(id || "").startsWith(VAN_PREFIX); }
// "Van 12", "van12", "Vehicle 12" and "12" are the same van
export function vanKey(name) { return String(name || "").toLowerCase().replace(/\b(?:van|vehicle)(?=\b|\d)/g, "").replace(/[^a-z0-9]/g, ""); }
export function manualVans(vans) {
    return Object.entries(vans || {})
        .filter(([id, v]) => isManualVan(id) && v && String(v.name || "").trim())
        .map(([id, v]) => ({ id: id, name: String(v.name).trim(), color: "#ffcc00", manual: true }));
}
// Everything a driver can pick: GPS units and vans without GPS, in name order. Once a GPS unit in
// RouteWatcher has the same name as a van without GPS, the GPS unit is that van and the other is left out.
export function vehicleList(drivers, vans) {
    const gps = gpsList(drivers);
    const named = new Set(gps.map(g => vanKey(g.name)).filter(Boolean));
    return gps.concat(manualVans(vans).filter(v => !named.has(vanKey(v.name))))
        .sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: "base" }));
}

// Every van change in a shift, oldest first
export function vanHistory(shift) {
    return Object.entries((shift && shift.vans) || {})
        .filter(([, v]) => v && typeof v.at === "number")
        .map(([id, v]) => Object.assign({ id: id }, v))
        .sort((a, b) => a.at - b.at);
}

// Time spent in each van during one shift: [{ vehicleId, vehicleName, ms }]. Built from the van history: each van
// counts from when it was picked until the next change. An admin change made after the shift ended that SETS a van
// corrects the whole shift, so its van gets all of it. An admin "No vehicle" made after the shift ended is not a
// correction: it usually happened while the driver was still on the clock and the office moved the punch out back
// later (e.g. van 10 picked 7:40, "No driver" 2:48 PM, punch out later set to 2:00 PM = van 10 from 7:40 to 2:00).
// RouteWatcher's Driver/Vehicle Log uses the same rule. Shifts with no history count the shift's van for the whole shift.
export function vanTime(shift, now) {
    if (!shift || typeof shift.in !== "number") return [];
    const end = typeof shift.out === "number" ? countedOut(shift) : now;
    const list = vanHistory(shift);
    const fix = list.filter(v => v.how === "admin" && v.at >= end && v.vehicleId).pop();
    const whole = (id, name) => id ? [{ vehicleId: id, vehicleName: name || id, ms: Math.max(0, end - shift.in) }] : [];
    if (fix) return whole(fix.vehicleId, fix.vehicleName);
    if (!list.length) return whole(shift.vehicleId, shift.vehicleName);
    const out = {};
    let cur = null, from = shift.in;
    const close = (to) => {
        if (cur && cur.vehicleId && to > from) {
            const o = out[cur.vehicleId] || (out[cur.vehicleId] = { vehicleId: cur.vehicleId, vehicleName: cur.vehicleName || cur.vehicleId, ms: 0 });
            o.ms += to - from;
        }
    };
    for (const v of list) {
        const at = Math.min(Math.max(v.at, shift.in), end);
        close(at);
        from = at;
        cur = v.how === "taken" || v.how === "shop" || !v.vehicleId ? null : v;
    }
    close(end);
    return Object.values(out);
}

// ---------- Location ----------
// Where the phone is right now, for a punch or a van swap. Never fails: resolves to
// { lat, lng, acc, at } or { err: "denied" | "unavailable" | "timeout" | "unsupported" }.
export const LOCATION_WAIT_MS = 10000;
export function readLocation() {
    return new Promise(resolve => {
        if (!("geolocation" in navigator)) { resolve({ err: "unsupported" }); return; }
        let done = false;
        const finish = v => { if (!done) { done = true; resolve(v); } };
        // Backstop: some browsers never call back while their permission prompt is open
        const timer = setTimeout(() => finish({ err: "timeout" }), LOCATION_WAIT_MS + 2000);
        try {
            navigator.geolocation.getCurrentPosition(pos => {
                clearTimeout(timer);
                const c = pos.coords;
                finish({ lat: round6(c.latitude), lng: round6(c.longitude), acc: Math.round(c.accuracy || 0), at: Math.round(pos.timestamp || Date.now()) });
            }, err => {
                clearTimeout(timer);
                finish({ err: err && err.code === 1 ? "denied" : err && err.code === 3 ? "timeout" : "unavailable" });
            }, { enableHighAccuracy: true, timeout: LOCATION_WAIT_MS, maximumAge: 15000 });
        } catch (e) { clearTimeout(timer); finish({ err: "unavailable" }); }
    });
}
const round6 = n => Math.round(n * 1e6) / 1e6; // about 0.1 m, plenty for a street address

export function hasCoords(loc) { return !!(loc && typeof loc.lat === "number" && typeof loc.lng === "number"); }

export const LOCATION_ERRORS = {
    denied: "location blocked on the phone",
    unavailable: "the phone couldn't find its location",
    timeout: "no location fix within 10 seconds",
    unsupported: "the browser can't share location"
};

// Locations in a shift that still need a street address: [{ lat, lng, addrPath, errPath }] (paths relative to
// the shift). The admin panel looks them up with Google's geocoder and saves them (see admin.html).
export function addressJobs(shift) {
    if (!shift) return [];
    const jobs = [];
    const want = (loc, addrPath, errPath, done) => {
        if (hasCoords(loc) && Math.abs(loc.lat) <= 90 && Math.abs(loc.lng) <= 180 && !done) jobs.push({ lat: loc.lat, lng: loc.lng, addrPath: addrPath, errPath: errPath });
    };
    want(shift.inLoc, "inAddr", "inAddrErr", shift.inAddr || shift.inAddrErr);
    want(shift.outLoc, "outAddr", "outAddrErr", shift.outAddr || shift.outAddrErr);
    for (const [id, v] of Object.entries(shift.vans || {})) {
        if (v) want(v.loc, "vans/" + id + "/addr", "vans/" + id + "/addrErr", v.addr || v.addrErr);
    }
    return jobs;
}

// Google Maps link that works without a key (Maps URLs)
export function mapsLink(loc) { return "https://www.google.com/maps/search/?api=1&query=" + loc.lat + "%2C" + loc.lng; }

// ---------- Small DOM helpers ----------
export function esc(v) {
    return String(v === null || v === undefined ? "" : v)
        .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
        .replace(/"/g, "&quot;").replace(/'/g, "&#39;");
}

export function errText(err) {
    const code = err && err.code ? String(err.code) : "";
    if (/PERMISSION_DENIED|permission[-_]denied/i.test(code + " " + (err && err.message))) {
        return "The database refused this change (permission denied).";
    }
    return (err && err.message) || "Something went wrong.";
}

// ---------- Security log ----------
// Failed and refused sign-ins are reported to the E&C security log (the Security section of the usage
// page). Firebase runs no server code when a password is wrong, so the page has to say so. The server
// adds the real IP address, and checks the sign-in token sent with a refusal, so a refusal can't be
// sent in someone else's name. A report never blocks or slows a sign-in, and is dropped if it can't be sent.
export const SECURITY_REPORT_URL = "https://us-central1-eandccourier-36fcc.cloudfunctions.net/auditSignInReport";
const REPORT_QUIET = new Set(["auth/network-request-failed"]); // nothing reaches the server anyway

function sendReport(report) {
    try {
        const body = JSON.stringify(Object.assign({ app: "timeclock", at: Date.now(), page: location.pathname }, report));
        // text/plain needs no CORS preflight, and a beacon is still sent when the page closes
        if (navigator.sendBeacon && navigator.sendBeacon(SECURITY_REPORT_URL, new Blob([body], { type: "text/plain" }))) return;
        fetch(SECURITY_REPORT_URL, { method: "POST", mode: "no-cors", keepalive: true, body }).catch(() => {});
    } catch (e) { /* never get in the way of signing in */ }
}

/** Reports a sign-in Firebase refused (wrong password, unknown email, too many tries…).
    app: the app reporting it, when it isn't the time clock (Garage loads this file too). */
export function reportFailedSignIn(email, err, app) {
    const code = String((err && err.code) || "unknown");
    if (REPORT_QUIET.has(code)) return;
    sendReport(Object.assign({ kind: "failed", email: normEmail(email).slice(0, 200), code }, app ? { app } : {}));
}

/** Reports a sign-in that worked, so the security log can show which app it was (Firebase can't tell
    the server). Once per sign-in: reopening a page that is already signed in doesn't count. */
export async function reportSignedIn(user, app) {
    const t = Date.parse(user && user.metadata && user.metadata.lastSignInTime);
    if (!t || Math.abs(Date.now() - t) > 10 * 60 * 1000) return;
    try {
        const key = "ecSignInReported:" + user.uid;
        if (localStorage.getItem(key) === String(t)) return;
        localStorage.setItem(key, String(t));
    } catch (e) { /* no storage: report anyway, the server only names the app once */ }
    let idToken;
    try { idToken = await user.getIdToken(); } catch (e) { return; } // the server ignores it without a token
    sendReport(Object.assign({ kind: "signedin", email: normEmail(user.email).slice(0, 200), idToken }, app ? { app } : {}));
}

const reportedRefusals = new Set();
/** Reports a signed-in account this page turned away (once per account and reason per page load). */
export async function reportRefusedSignIn(user, reason, app) {
    const key = (user && user.uid) + "|" + reason;
    if (!user || reportedRefusals.has(key)) return;
    reportedRefusals.add(key);
    let idToken = null;
    try { idToken = await user.getIdToken(); } catch (e) { /* sent without it; the server marks it unverified */ }
    sendReport(Object.assign({ kind: "refused", email: normEmail(user.email).slice(0, 200), reason, idToken }, app ? { app } : {}));
}

export const AUTH_MESSAGES = {
    "auth/invalid-credential": "Incorrect email or password.",
    "auth/wrong-password": "Incorrect email or password.",
    "auth/user-not-found": "Incorrect email or password.",
    "auth/invalid-email": "Enter a valid email address.",
    "auth/user-disabled": "This account has been disabled.",
    "auth/too-many-requests": "Too many attempts. Wait a few minutes and try again.",
    "auth/network-request-failed": "Network error. Check your connection and try again."
};
