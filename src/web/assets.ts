/** The page's HTML, style and script. No build step and no third-party requests. */
const shell = (body: string, script = false) => `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>CallBook</title>
<link rel="stylesheet" href="/style.css">
</head>
<body>
${body}
${script ? '<script src="/app.js" defer></script>' : ""}
</body>
</html>`;

export const loginPage = (error = "") =>
  shell(`<main class="login">
<h1>CallBook</h1>
<p>Call CallBook and press <kbd>*</kbd> to hear your web code.</p>
<form method="post" action="/login">
<label>Phone number<input name="phone" type="tel" autocomplete="tel" placeholder="+234..." required></label>
<label>Web code<input name="code" inputmode="numeric" autocomplete="one-time-code" maxlength="6" required></label>
<button>Sign in</button>
</form>
${error ? `<p class="error" role="alert">${error}</p>` : ""}
</main>`);

export const ledgerPage = shell(
  `<main>
<header>
<h1 id="shop">CallBook</h1>
<span id="status" role="status"></span>
<form method="post" action="/logout"><button class="quiet">Sign out</button></form>
</header>
<dl class="totals">
<div><dt>Owed to you</dt><dd id="owed">–</dd></div>
<div><dt>Sales today</dt><dd id="sales">–</dd></div>
<div><dt>Received today</dt><dd id="received">–</dd></div>
</dl>
<section><h2>Who owes you</h2><table id="debtors"></table></section>
<section><h2>Recent entries</h2><table id="entries"></table></section>
<section><h2>Reminder calls</h2><table id="calls"></table></section>
</main>`,
  true,
);

export const script = `"use strict";
const TABLES = {
  debtors: { empty: "Nobody owes you anything.", cols: [["Name","name"],["Owes","owes","num"],["Due","due"],["Promised","promise"]] },
  entries: { empty: "No entries yet.", cols: [["Date","date"],["Type","type"],["Customer","who"],["Item","item"],["Amount","amount","num"]] },
  calls: { empty: "No reminder calls yet.", cols: [["Date","date"],["Name","name"],["Result","result"],["Promised","promise"]] },
};
const el = (tag, text, className) => {
  const node = document.createElement(tag);
  if (text !== undefined) node.textContent = text;
  if (className) node.className = className;
  return node;
};
function fill(id, rows) {
  const table = document.getElementById(id);
  const { cols, empty } = TABLES[id];
  table.replaceChildren();
  if (rows.length === 0) {
    table.insertRow().appendChild(el("td", empty, "empty"));
    return;
  }
  const head = table.createTHead().insertRow();
  for (const [title, , kind] of cols) head.appendChild(el("th", title, kind));
  const body = table.createTBody();
  for (const row of rows) {
    const tr = body.insertRow();
    if (row.reversed) tr.className = "reversed";
    for (const [title, key, kind] of cols) {
      const late = key === "due" && row.overdue;
      const td = tr.appendChild(el("td", late ? row[key] + " · overdue" : row[key], late ? "late" : kind));
      td.dataset.label = title;
    }
  }
}
let last = "";
async function refresh() {
  const status = document.getElementById("status");
  try {
    const response = await fetch("/api/ledger", { cache: "no-store" });
    if (response.status === 401) return location.reload();
    if (!response.ok) throw new Error(response.status);
    const text = await response.text();
    status.textContent = "Live";
    if (text !== last) {
      last = text;
      const data = JSON.parse(text);
      document.getElementById("shop").textContent = data.shop;
      for (const key of Object.keys(data.totals)) document.getElementById(key).textContent = data.totals[key];
      for (const id of Object.keys(TABLES)) fill(id, data[id]);
    }
  } catch {
    status.textContent = "Offline, retrying";
  }
  setTimeout(refresh, 3000);
}
refresh();
`;

export const style = `:root { color-scheme: light dark; --line: light-dark(#e5e5e5, #2c2c2c); --soft: light-dark(#6b6b6b, #9a9a9a); }
* { box-sizing: border-box; margin: 0; }
body { font: 15px/1.5 system-ui, sans-serif; background: light-dark(#fff, #111); color: light-dark(#111, #eee); }
main { max-width: 720px; margin: 0 auto; padding: 32px 20px; }
header { display: flex; align-items: baseline; gap: 12px; }
h1 { font-size: 20px; font-weight: 600; }
h2 { font-size: 13px; font-weight: 600; color: var(--soft); margin-bottom: 4px; }
#status { color: var(--soft); font-size: 13px; margin-right: auto; }
section { margin-top: 36px; }
.totals { display: grid; grid-template-columns: repeat(3, 1fr); gap: 16px; margin-top: 28px; }
dt { color: var(--soft); font-size: 13px; }
dd { font-size: 24px; font-weight: 600; font-variant-numeric: tabular-nums; }
table { width: 100%; border-collapse: collapse; }
th, td { text-align: left; padding: 9px 8px 9px 0; border-bottom: 1px solid var(--line); vertical-align: top; }
th { font-size: 12px; font-weight: 500; color: var(--soft); }
.num { text-align: right; font-variant-numeric: tabular-nums; white-space: nowrap; }
.num:not(:last-child) { padding-right: 28px; }
.empty, .reversed td { color: var(--soft); }
.reversed td { text-decoration: line-through; }
.late { color: light-dark(#b42318, #ff8a80); }
input, button { font: inherit; color: inherit; border: 1px solid var(--line); border-radius: 6px; background: transparent; padding: 9px 12px; }
button { cursor: pointer; background: light-dark(#111, #eee); color: light-dark(#fff, #111); border-color: transparent; }
button.quiet { background: transparent; color: var(--soft); border: 0; padding: 0; font-size: 13px; }
:focus-visible { outline: 2px solid light-dark(#111, #eee); outline-offset: 2px; }
.login { max-width: 340px; padding-top: 15vh; }
.login p { color: var(--soft); margin: 8px 0 24px; }
.login label { display: block; font-size: 13px; margin-bottom: 14px; }
.login input { display: block; width: 100%; margin-top: 4px; font-size: 16px; }
.login button { width: 100%; }
.login .error { color: light-dark(#b42318, #ff8a80); margin-top: 14px; }
@media (max-width: 520px) {
  .totals { grid-template-columns: 1fr 1fr; }
  thead { display: none; }
  tr { display: block; padding: 8px 0; border-bottom: 1px solid var(--line); }
  td, .num:not(:last-child) { display: flex; justify-content: space-between; gap: 16px; border: 0; padding: 1px 0; text-align: right; }
  td:empty { display: none; }
  td[data-label]::before { content: attr(data-label); color: var(--soft); }
  td.empty { display: block; text-align: left; }
}
`;
