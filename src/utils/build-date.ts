export const BUILD_DATE_PATH = 'build-date.json';

export function parseBuildDate(value: unknown, sourceSha: string | null): string | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  const date = record.date;
  if (
    Object.keys(record).length !== 2 ||
    record.sourceSha !== sourceSha ||
    (sourceSha !== null && !/^[a-f0-9]{40}$/.test(sourceSha)) ||
    typeof date !== 'string' ||
    !/^\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}Z)?$/.test(date)
  )
    return null;
  const instant = new Date(date);
  if (!Number.isFinite(instant.getTime())) return null;
  const iso = instant.toISOString();
  const canonical = date.length === 10 ? iso.slice(0, 10) : iso.slice(0, 16) + 'Z';
  return canonical === date ? date : null;
}

export function formatBuildDate(date: string, locale: string): string {
  const instant = new Date(date);
  const dayFormat = { dateStyle: 'long', timeZone: 'UTC' } as const;
  if (date.length === 10) return new Intl.DateTimeFormat(locale, dayFormat).format(instant);
  if (locale === 'ko') {
    const day = new Intl.DateTimeFormat(locale, dayFormat).format(instant);
    const minute = String(instant.getUTCMinutes()).padStart(2, '0');
    return `${day} ${instant.getUTCHours()}시 ${minute}분`;
  }
  return new Intl.DateTimeFormat(locale, {
    ...dayFormat,
    timeStyle: 'short',
    hourCycle: 'h23',
  }).format(instant);
}
