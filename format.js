/**
 * Formatting, date, card masking, and .ics calendar helpers.
 * All dates are handled in local YYYY-MM-DD internally and displayed as dd-mm-yyyy.
 */

const inrWholeFormatter = new Intl.NumberFormat('en-IN', {
  style: 'currency',
  currency: 'INR',
  maximumFractionDigits: 0
});

const inrDecimalFormatter = new Intl.NumberFormat('en-IN', {
  style: 'currency',
  currency: 'INR',
  minimumFractionDigits: 2,
  maximumFractionDigits: 2
});

/**
 * Format an amount in Indian Rupee format (e.g. ₹1,00,000 or ₹1,250.50).
 * @param {number} amount
 * @returns {string}
 */
export function formatINR(amount) {
  const num = Number(amount) || 0;
  const rounded = Math.round(num * 100) / 100;
  if (Number.isInteger(rounded)) {
    return inrWholeFormatter.format(rounded);
  }
  return inrDecimalFormatter.format(rounded);
}

/**
 * Parse a YYYY-MM-DD string into { year, month, day } (1-indexed month).
 * @param {string} isoDate
 */
export function parseISODate(isoDate) {
  if (!isoDate || typeof isoDate !== 'string') return null;
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(isoDate.trim());
  if (!match) return null;
  return {
    year: Number(match[1]),
    month: Number(match[2]),
    day: Number(match[3])
  };
}

/**
 * Build a YYYY-MM-DD string from year, 1-indexed month, and day.
 */
export function toISODate(year, month, day) {
  const mm = String(month).padStart(2, '0');
  const dd = String(day).padStart(2, '0');
  return `${year}-${mm}-${dd}`;
}

/**
 * Return today's local date as YYYY-MM-DD.
 */
export function todayISO() {
  const now = new Date();
  return toISODate(now.getFullYear(), now.getMonth() + 1, now.getDate());
}

/**
 * Format YYYY-MM-DD as dd-mm-yyyy.
 * @param {string} isoDate
 * @returns {string}
 */
export function formatDateDDMMYYYY(isoDate) {
  const parts = parseISODate(isoDate);
  if (!parts) return isoDate || '—';
  return `${String(parts.day).padStart(2, '0')}-${String(parts.month).padStart(2, '0')}-${parts.year}`;
}

/**
 * Format YYYY-MM as "Month YYYY" (e.g. "December 2026").
 */
export function formatMonthLabel(monthKey) {
  if (!monthKey || !/^\d{4}-\d{2}$/.test(monthKey)) return monthKey || '';
  const [y, m] = monthKey.split('-').map(Number);
  const d = new Date(y, m - 1, 1);
  return d.toLocaleDateString('en-IN', { month: 'long', year: 'numeric' });
}

/**
 * Return the number of days in a given (year, 1-indexed month).
 */
export function daysInMonth(year, month) {
  return new Date(year, month, 0).getDate();
}

/**
 * Clamp a day of month (1..31) to the valid range for (year, 1-indexed month).
 */
export function clampDayToMonth(year, month, day) {
  const maxDay = daysInMonth(year, month);
  const d = Math.max(1, Math.min(Number(day) || 1, maxDay));
  return toISODate(year, month, d);
}

/**
 * Compute whole-day difference (targetISO - baseISO).
 * Positive means target is in the future; negative means overdue.
 */
export function diffDaysISO(targetISO, baseISO) {
  const t = parseISODate(targetISO);
  const b = parseISODate(baseISO);
  if (!t || !b) return 0;
  const utcT = Date.UTC(t.year, t.month - 1, t.day);
  const utcB = Date.UTC(b.year, b.month - 1, b.day);
  return Math.round((utcT - utcB) / 86400000);
}

/**
 * Format card digits in groups of 4.
 * If masked is true, mask all but the last 4 digits.
 */
export function formatCardDigits(digits, masked = true) {
  const clean = String(digits || '').replace(/\s+/g, '');
  if (!clean) return '••••';
  if (!masked) {
    return clean.replace(/(.{4})/g, '$1 ').trim();
  }
  if (clean.length <= 4) return clean;
  const last4 = clean.slice(-4);
  const hiddenCount = clean.length - 4;
  const maskedPrefix = '•'.repeat(hiddenCount);
  const combined = maskedPrefix + last4;
  return combined.replace(/(.{4})/g, '$1 ').trim();
}

/**
 * Generate an iCalendar (.ics) file string for a due-date reminder.
 */
export function generateDueICS({ title, dueDateISO, amount, description }) {
  const parts = parseISODate(dueDateISO);
  if (!parts) return '';
  const dtStart = `${parts.year}${String(parts.month).padStart(2, '0')}${String(parts.day).padStart(2, '0')}`;
  // Next day for all-day DTEND
  const endObj = new Date(Date.UTC(parts.year, parts.month - 1, parts.day + 1));
  const dtEnd = `${endObj.getUTCFullYear()}${String(endObj.getUTCMonth() + 1).padStart(2, '0')}${String(endObj.getUTCDate()).padStart(2, '0')}`;
  const now = new Date();
  const dtStamp = now.toISOString().replace(/[-:]/g, '').replace(/\.\d{3}Z$/, 'Z');
  const uid = `mct-${dtStart}-${Math.random().toString(36).slice(2, 10)}@mycardtracker`;

  const escapeICS = (str) =>
    String(str || '')
      .replace(/\\/g, '\\\\')
      .replace(/\n/g, '\\n')
      .replace(/,/g, '\\,')
      .replace(/;/g, '\\;');

  const summary = escapeICS(`${title} (${formatINR(amount)})`);
  const desc = escapeICS(description || `Payment due: ${formatINR(amount)} on ${formatDateDDMMYYYY(dueDateISO)}`);

  return [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'PRODID:-//My Card Tracker//PWA//EN',
    'CALSCALE:GREGORIAN',
    'BEGIN:VEVENT',
    `UID:${uid}`,
    `DTSTAMP:${dtStamp}`,
    `DTSTART;VALUE=DATE:${dtStart}`,
    `DTEND;VALUE=DATE:${dtEnd}`,
    `SUMMARY:${summary}`,
    `DESCRIPTION:${desc}`,
    'BEGIN:VALARM',
    'TRIGGER:-P2D',
    'ACTION:DISPLAY',
    `DESCRIPTION:Reminder: ${summary}`,
    'END:VALARM',
    'BEGIN:VALARM',
    'TRIGGER:-PT9H',
    'ACTION:DISPLAY',
    `DESCRIPTION:Due today: ${summary}`,
    'END:VALARM',
    'END:VEVENT',
    'END:VCALENDAR'
  ].join('\r\n');
}
