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
// 0 = no match, higher = better
export function score(x, q) {
  let best = 0;
  for (const w of words(x)) {
    const s = w === q ? 100 : w.startsWith(q) ? 80 - Math.min(20, w.length - q.length) : (' ' + w).includes(' ' + q) ? 50 - Math.min(20, w.length - q.length) : q.length > 2 && w.includes(q) ? 20
      : q.length > 3 && near(w, q) ? 40 : q.length > 3 && [0, 1].some(d => near(w.slice(0, q.length + d), q)) ? 15 : 0;
    if (s > best) best = s;
  }
  return best;
}
export const search = (list, text, n = 12) => { const q = norm(text); return q ? list.map(x => [score(x, q), x]).filter(p => p[0]).sort((a, b) => b[0] - a[0]).slice(0, n).map(p => p[1]) : []; };
export const exact = (list, text) => { const q = norm(text); return list.find(x => words(x).includes(q)); };
// Tags and icon for a new item: "cherry yogurt" looks like "yogurt".
export function guess(catalog, name) {
  const q = ` ${norm(name)} `; let best = null, len = 2;
  for (const x of catalog) for (const w of words(x)) if (w.length > len && q.includes(` ${w} `)) { best = x; len = w.length; }
  return best;
}
// Adds a word to the modifiers. A new amount takes the place of the old one: "2 kg" then "3 kg" is "3 kg".
const AMOUNT = /^\d+(\.\d+)?( (kg|g|L|ml))?$/;
export const withMod = (mods, m) => !m ? mods : mods.includes(m) ? mods : [...(AMOUNT.test(m) ? mods.filter(y => !AMOUNT.test(y)) : mods), m];
