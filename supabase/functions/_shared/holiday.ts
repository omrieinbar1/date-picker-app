// Israeli holidays (Hebcal, free, no key). Warns when the date is a holiday or its eve.
const cache = new Map<string, string | null>();

export async function holidayOn(date: string): Promise<string | null> {
  if (cache.has(date)) return cache.get(date)!;
  try {
    const u = `https://www.hebcal.com/hebcal?v=1&cfg=json&maj=on&min=off&mod=on&nx=off&ss=off&mf=off&il=on&start=${date}&end=${date}`;
    const j = await (await fetch(u)).json();
    const items = (j.items ?? []).filter((i: any) => i.date?.slice(0, 10) === date && i.category === "holiday");
    const yomtov = items.find((i: any) => i.yomtov);
    const erev = items.find((i: any) => /^Erev /.test(i.title ?? ""));
    const memorial = items.find((i: any) => /Yom HaZikaron|Yom HaShoah|Tish'a B'Av/.test(i.title ?? ""));
    const pick = yomtov ?? erev ?? memorial ?? null;
    const out = pick ? `${pick.title} (${pick.hebrew ?? ""})`.replace(" ()", "") : null;
    cache.set(date, out);
    return out;
  } catch {
    return null;
  }
}
