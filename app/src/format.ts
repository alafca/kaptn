// Dates and numbers as the UI writes them: in English, as the rest of it is, whatever the system's
// language; the clock (12 or 24 hours) as the system has it.
const hour12 = new Intl.DateTimeFormat([], { hour: "numeric" }).resolvedOptions().hour12;
const en = (o: Intl.DateTimeFormatOptions) => {
  const f = new Intl.DateTimeFormat("en", o);
  return (t: number | Date) => f.format(t);
};

/** "3:05 PM" or "15:05". */
export const time = en({ hour: "numeric", minute: "2-digit", hour12 });
/** "Oct 23". */
export const day = en({ day: "numeric", month: "short" });
/** "Wed 23". */
export const weekday = en({ weekday: "short", day: "numeric" });
/** "Wednesday, October 23". */
export const longDay = en({ weekday: "long", day: "numeric", month: "long" });
/** "October 2026". */
export const month = en({ month: "long", year: "numeric" });
/** "Oct 23, 2025". */
export const date = en({ dateStyle: "medium" });
/** "Oct 23, 2025, 3:05 PM". */
export const dateTime = en({ year: "numeric", month: "short", day: "numeric", hour: "numeric", minute: "2-digit", hour12 });
/** "100,000". */
export const count = (n: number) => n.toLocaleString("en");
