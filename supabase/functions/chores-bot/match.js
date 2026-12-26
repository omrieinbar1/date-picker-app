// Copy of site/match.js in the groceries-app repo. Change it there first, then copy it here.
// Finds items by name in English, Hebrew and Russian. Used by the app and (as a copy) by the chores bot.
export const norm = s => String(s ?? '').toLowerCase().normalize('NFKC').replace(/[\u0591-\u05C7]/g, '').replace(/ё/g, 'е').replace(/["'`׳״’.,!?]/g, '').replace(/[-–/_]/g, ' ').replace(/\s+/g, ' ').trim();

const UNIT = { kg: 'kg', kilo: 'kg', 'קג': 'kg', 'קילו': 'kg', 'кг': 'kg', 'кило': 'kg', g: 'g', gr: 'g', gram: 'g', 'גרם': 'g', 'גר': 'g', 'г': 'g', 'гр': 'g', l: 'L', liter: 'L', litre: 'L', 'ליטר': 'L', 'л': 'L', 'литр': 'L', 'литра': 'L', ml: 'ml', 'מל': 'ml', 'мл': 'ml' };
const U = Object.keys(UNIT).sort((a, b) => b.length - a.length).join('|');
// "2 kg tomatoes", "חלב 2", "молоко 1 л" -> { name, amount }
export function splitAmount(text) {
  const t = String(text ?? '').replace(/(ק)["״](ג)/g, '$1$2').replace(/(מ)["״](ל)/g, '$1$2').replace(/\s+/g, ' ').trim();
  const num = `(\\d+(?:[.,]\\d+)?)\\s*(?:(${U})(?=\\s|$))?`;
  const say = (n, u) => n.replace(',', '.') + (u ? ' ' + UNIT[u.toLowerCase()] : '');
  let m = t.match(new RegExp(`^${num}\\s+(.+)$`, 'i')); if (m) return { name: m[3], amount: say(m[1], m[2]) };
  m = t.match(new RegExp(`^(.+?)\\s+x?${num}$`, 'i')); if (m) return { name: m[1], amount: say(m[2], m[3]) };
  return { name: t, amount: null };
}
export const words = x => [x.name, x.name_he ?? x.he, x.name_ru ?? x.ru, ...(x.aliases ?? x.alt ?? [])].filter(Boolean).map(norm);

function near(a, b) { // one wrong, missing or extra letter
  if (Math.abs(a.length - b.length) > 1) return false;
  let i = 0; while (i < a.length && a[i] === b[i]) i++;
  return a.slice(i + 1) === b.slice(i + 1) || a.slice(i) === b.slice(i + 1) || a.slice(i + 1) === b.slice(i);
}
const rate = (w, q) => w === q ? 100 : w.startsWith(q) ? 80 - Math.min(20, w.length - q.length) : (' ' + w).includes(' ' + q) ? 50 - Math.min(20, w.length - q.length) : q.length > 2 && w.includes(q) ? 20
  : q.length > 3 && near(w, q) ? 40 : q.length > 3 && [0, 1].some(d => near(w.slice(0, q.length + d), q)) ? 15 : 0;
const AMOUNT = /^\d+(\.\d+)?( (kg|g|L|ml))?$/;
// Every way to say this item: [words, option]. "soy milk" is Milk with the option Soy, "milk 3%" is Milk with 3%.
function* ways(x) {
  const names = words(x);
  for (const w of names) yield [w, null];
  for (const [o, l] of Object.entries(x.opts ?? {})) for (const w of l) yield [norm(w), o];
  for (const o of x.quick ?? []) if (!AMOUNT.test(o)) for (const w of names) { yield [`${w} ${norm(o)}`, o, true]; yield [`${norm(o)} ${w}`, o, true]; }
}
// Best items first, as { x, opt }.
export function search(list, text, n = 12) {
  const q = norm(text), out = []; if (!q) return out;
  for (const x of list) {
    let best = 0, opt = null;
    for (const [w, o, whole] of ways(x)) { const s = whole ? (w === q ? 99 : 0) : rate(w, q); if (s > best) { best = s; opt = o; } }
    if (best) out.push([best, { x, opt }]);
  }
  return out.sort((a, b) => b[0] - a[0]).slice(0, n).map(p => p[1]);
}
// The item with exactly this name, as { x, opt }, or null. A plain name wins over an option.
export function exact(list, text) {
  const q = norm(text); let also = null;
  for (const x of list) for (const [w, o] of ways(x)) if (w === q) { if (!o) return { x, opt: null }; also ??= { x, opt: o }; }
  return also;
}
// Tags and icon for a new item: "cherry yogurt" looks like "yogurt".
export function guess(catalog, name) {
  const q = ` ${norm(name)} `; let best = null, len = 2;
  for (const x of catalog) for (const w of [...words(x), ...Object.values(x.opts ?? {}).flat().map(norm)]) if (w.length > len && q.includes(` ${w} `)) { best = x; len = w.length; }
  return best;
}
// Adds a word to the modifiers. A new amount takes the place of the old one: "2 kg" then "3 kg" is "3 kg".
export const withMod = (mods, m) => !m ? mods : mods.includes(m) ? mods : [...(AMOUNT.test(m) ? mods.filter(y => !AMOUNT.test(y)) : mods), m];
// The modifiers after "add this": x is our item, kinds are its known options.
/** @param {any} x @param {any} what @param {string[]} [kinds] */
export function addMods(x, what, kinds = x.quick ?? []) {
  const { opt, amount } = what;
  const mods = x.mods ?? [];
  if (!opt) return withMod(mods, amount);
  // From an older shopping: the new kind takes the place of the old kind and old amount.
  if (!x.on_list) return [...mods.filter(m => !kinds.some(k => m === k || m.startsWith(k + ' ')) && !AMOUNT.test(m)), opt, ...(amount ? [amount] : [])];
  // Two kinds at once: the amount stays with its kind, "Soy, 2, 3% 1".
  if (!amount) return withMod(mods, opt);
  if (mods.includes(opt)) return withMod(mods, amount);
  return mods.length ? withMod(mods, `${opt} ${amount}`) : [opt, amount];
}
