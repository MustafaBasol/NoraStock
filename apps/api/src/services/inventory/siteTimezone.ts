// Ported from NoraMedi server/src/utils/zonedDateTimeParts.ts + utils/helpers.ts (localDateTimeToClinicDate)
// @35fe2b53 — verbatim. Adds getSiteTimezone() = Site.timezone ?? Organization.timezone (replaces
// getClinicOperatingPreferences().timezone, the only preference the inventory analytics read).
import prisma from '../../db.js';

export const getZonedDateTimeParts = (date: Date, timeZone: string) => {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
    hourCycle: 'h23',
  }).formatToParts(date);

  // `hourCycle: 'h23'` is documented to produce hours 00-23, but some
  // ICU/CLDR builds (observed on Linux/glibc Node builds, e.g. GitHub
  // Actions ubuntu-latest runners) still emit "24" for midnight instead of
  // "00". Left unnormalized, callers that feed this into Date.UTC() (see
  // localDateTimeToClinicDate below) get a silent one-day rollover: hour 24
  // overflows Date.UTC into the NEXT calendar day at 00:00, which then reads
  // back as a full day EARLIER than intended once the UTC offset is
  // subtracted. Every local-midnight boundary computation in the codebase
  // (appointments, public booking, WhatsApp availability, the inventory
  // dashboard, and this task's consumption/cost report) goes through this
  // function, so normalize defensively at the source: hour 24 IS hour 0.
  let hour = Number(parts.find(part => part.type === 'hour')?.value ?? '0');
  if (hour === 24) hour = 0;

  return {
    year: Number(parts.find(part => part.type === 'year')?.value ?? '0'),
    month: Number(parts.find(part => part.type === 'month')?.value ?? '0'),
    day: Number(parts.find(part => part.type === 'day')?.value ?? '0'),
    hour,
    minute: Number(parts.find(part => part.type === 'minute')?.value ?? '0'),
  };
};

export const localDateTimeToClinicDate = (date: string, time: string, timeZone: string) => {
  const [year, month, day] = date.split('-').map(Number);
  const [hour, minute] = time.split(':').map(Number);
  const utcGuess = Date.UTC(year, month - 1, day, hour, minute);
  const zonedGuess = getZonedDateTimeParts(new Date(utcGuess), timeZone);
  const zonedGuessUtc = Date.UTC(
    zonedGuess.year,
    zonedGuess.month - 1,
    zonedGuess.day,
    zonedGuess.hour,
    zonedGuess.minute,
  );
  const desiredUtc = utcGuess - (zonedGuessUtc - utcGuess);

  return new Date(desiredUtc);
};

function isValidTimeZone(tz: unknown): tz is string {
  if (typeof tz !== 'string' || tz.length === 0) return false;
  try {
    new Intl.DateTimeFormat('en-CA', { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

/** Effective timezone of a site: `Site.timezone ?? Organization.timezone`, falling back to UTC for an invalid value. */
export async function getSiteTimezone(siteId: string): Promise<string> {
  const site = await prisma.site.findUnique({
    where: { id: siteId },
    select: { timezone: true, organization: { select: { timezone: true } } },
  });
  const candidate = site?.timezone ?? site?.organization.timezone;
  return isValidTimeZone(candidate) ? candidate : 'UTC';
}

/** Organization-level timezone (used for multi-site aggregate reads, which have no single site). */
export async function getOrganizationTimezone(organizationId: string): Promise<string> {
  const org = await prisma.organization.findUnique({ where: { id: organizationId }, select: { timezone: true } });
  return isValidTimeZone(org?.timezone) ? org!.timezone : 'UTC';
}
