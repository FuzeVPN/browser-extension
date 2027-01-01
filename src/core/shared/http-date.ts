// SPDX-License-Identifier: MPL-2.0

/**
 * The three date formats of HTTP, all in UTC. Date.parse reads the last one, which names
 * no zone, as a local time.
 */
export function httpDate(value: string, now: number): number | undefined {
  const standard = /^(\w{3}), (\d{2}) (\w{3}) (\d{4}) (\d{2}):(\d{2}):(\d{2}) GMT$/.exec(value);
  const obsolete = /^(\w+), (\d{2})-(\w{3})-(\d{2}) (\d{2}):(\d{2}):(\d{2}) GMT$/.exec(value);
  const asctime = /^(\w{3}) (\w{3}) ( \d|\d{2}) (\d{2}):(\d{2}):(\d{2}) (\d{4})$/.exec(value);
  const parts = standard ?? obsolete;
  // The first two formats share their capture order. Only asctime moves the year last.
  const field = (index: number, asctimeIndex: number) => parts?.[index] ?? asctime?.[asctimeIndex];
  const weekday = field(1, 1);
  const day = Number(field(2, 3));
  const monthName = field(3, 2);
  let year = Number(field(4, 7));
  const hour = Number(field(5, 4));
  const minute = Number(field(6, 5));
  const second = Number(field(7, 6));
  if (!weekday || !monthName) return undefined;
  const month = httpMonthIndex(monthName);
  const weekdays = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
  if (!weekdays.some((name) => weekday === (obsolete ? name : name.slice(0, 3)))) return undefined;
  if (obsolete) year += Math.floor(new Date(now).getUTCFullYear() / 100) * 100;
  const date = new Date(0);
  date.setUTCFullYear(year, month, day);
  date.setUTCHours(hour, minute, second, 0);
  if (obsolete) {
    const latest = new Date(now);
    latest.setUTCFullYear(latest.getUTCFullYear() + 50);
    if (date.getTime() > latest.getTime()) date.setUTCFullYear((year -= 100));
  }
  if (
    month < 0 ||
    date.getUTCFullYear() !== year ||
    date.getUTCMonth() !== month ||
    date.getUTCDate() !== day ||
    date.getUTCHours() !== hour ||
    date.getUTCMinutes() !== minute ||
    date.getUTCSeconds() !== second
  )
    return undefined;
  return date.getTime();
}

function httpMonthIndex(monthName: string): number {
  const months = [
    "Jan",
    "Feb",
    "Mar",
    "Apr",
    "May",
    "Jun",
    "Jul",
    "Aug",
    "Sep",
    "Oct",
    "Nov",
    "Dec",
  ];
  return months.indexOf(monthName);
}
