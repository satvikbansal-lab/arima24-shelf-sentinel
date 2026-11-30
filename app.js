/* Shelf Sentinel — AI stock-out prevention demo for Arima-24 (hypothetical chain).
 * Everything runs in the browser on simulated data:
 *  - Detect:   POS sales-gap anomaly model (Poisson) — "no sale for too long" => shelf likely empty
 *  - Diagnose: cross-check backroom + system records => restock / phantom inventory / true stock-out
 *  - Act:      ranked task queue by revenue-at-risk; completing tasks fixes shelf + records
 *  - Prevent:  seasonal demand forecast + safety stock + reorder recommendation
 * A "without AI" twin store runs on the same random demand so lost sales can be compared fairly.
 */
(() => {
  "use strict";

  // ---------- constants ----------
  const OPEN = 8 * 60, CLOSE = 22 * 60, STEP = 15;
  const STEPS = (CLOSE - OPEN) / STEP;           // 56 steps of 15 min
  const HOUR_PROFILE = { 8: .6, 9: .8, 10: 1.0, 11: 1.1, 12: 1.3, 13: 1.2, 14: 1.0, 15: .9, 16: 1.0, 17: 1.3, 18: 1.6, 19: 1.7, 20: 1.4, 21: .9 };
  const RESTOCK_ROUND = 14 * 60;                 // the store's normal manual replenishment round
  const GAP_THRESHOLD = 4;                       // expected sales with zero observed => P(stocked) = e^-4 ≈ 1.8%
  const STAFF_DELAY = 30;                        // minutes for staff to act on a task (autopilot)
  const TRANSFER_TIME = 90;                      // minutes for a nearby-store transfer to arrive
  const SEED = 2411;

  // name, aisle, price (₹), base rate (units/hour), lead time (days)
  const CATALOG = [
    ["Milk 1L", "Dairy & Eggs", 60, 14, 1], ["Eggs (12)", "Dairy & Eggs", 84, 7, 2], ["Butter 100g", "Dairy & Eggs", 58, 4, 2],
    ["Curd 400g", "Dairy & Eggs", 40, 6, 1], ["Paneer 200g", "Dairy & Eggs", 90, 4, 1],
    ["Bread", "Bakery & Snacks", 45, 9, 1], ["Biscuits", "Bakery & Snacks", 30, 6, 4], ["Instant noodles", "Bakery & Snacks", 14, 8, 4],
    ["Rice 5kg", "Staples", 420, 3, 5], ["Atta 5kg", "Staples", 280, 3.5, 5], ["Toor dal 1kg", "Staples", 160, 2.5, 5],
    ["Sugar 1kg", "Staples", 48, 3, 5], ["Cooking oil 1L", "Staples", 150, 3, 5], ["Salt 1kg", "Staples", 28, 2, 7], ["Tea 500g", "Staples", 260, 2, 6],
    ["Onions 1kg", "Fresh produce", 40, 8, 1], ["Potatoes 1kg", "Fresh produce", 35, 8, 1], ["Tomatoes 1kg", "Fresh produce", 45, 7, 1], ["Bananas (12)", "Fresh produce", 60, 5, 1],
    ["Water 1L", "Home & Care", 20, 10, 3], ["Detergent 1kg", "Home & Care", 130, 2, 7], ["Toothpaste", "Home & Care", 95, 1.8, 7],
    ["Bath soap", "Home & Care", 40, 2.5, 7], ["Toilet paper", "Home & Care", 180, 1.5, 7],
  ];
  const BAYS = ["A", "B", "C", "D", "E"];

  // Scripted problems hidden in the morning's store state (the AI is NOT told about these).
  const SCENARIOS = {
    "Milk 1L":        { cap: 120, shelf: 35, backroom: 200 },              // shelf will empty; stock sits in backroom
    "Eggs (12)":      { shelf: 0, backroom: 0, sys: 130 },                 // phantom: records say 130, reality 0 (damaged/shrink)
    "Atta 5kg":       { shelf: 0, backroom: 0, sys: 60, misplaced: 60 },   // misplaced in the wrong aisle
    "Bread":          { cap: 100, shelf: 28, backroom: 0 },                // true stock-out coming before next delivery
    "Cooking oil 1L": { shelf: 0, backroom: 60 },                          // not restocked overnight
    "Tomatoes 1kg":   { shelf: 18, backroom: 100 },
    "Water 1L":       { shelf: 45, backroom: 150 },
  };

  // ---------- helpers ----------
  const $ = (id) => document.getElementById(id);
  const inr = (n) => "₹" + Math.round(n).toLocaleString("en-IN");
  const hhmm = (m) => `${String(Math.floor(m / 60)).padStart(2, "0")}:${String(m % 60).padStart(2, "0")}`;
  const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));

  function mulberry32(a) {
    return function () {
      a |= 0; a = (a + 0x6D2B79F5) | 0;
      let t = Math.imul(a ^ (a >>> 15), 1 | a);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }
  const rngFor = (a, b) => mulberry32((SEED * 73856093) ^ (a * 19349663) ^ (b * 83492791));
  function poisson(lambda, r) {
    const L = Math.exp(-lambda); let k = 0, p = 1;
    do { k++; p *= r(); } while (p > L);
    return k - 1;
  }
  function gauss(r) { const u = 1 - r(), v = r(); return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v); }

  const rateAt = (sku, minute) => sku.rate * (HOUR_PROFILE[Math.floor(minute / 60)] || 0); // units per hour
  function expectedSales(sku, from, to) {
    let e = 0;
    for (let m = from; m < to; m += STEP) e += rateAt(sku, m) * Math.min(STEP, to - m) / 60;
    return e;
  }

  // ---------- catalog / initial state ----------
  const SKUS = CATALOG.map(([name, aisle, price, rate, lead], i) => {
    const sc = SCENARIOS[name] || {};
    const cap = sc.cap ?? Math.ceil(rate * 11);
    const shelf = sc.shelf ?? cap;
    const backroom = sc.backroom ?? Math.ceil(rate * 8);
    const misplaced = sc.misplaced ?? 0;
    return { i, name, aisle, price, rate, lead, cap, bay: BAYS[i % BAYS.length],
             init: { shelf, backroom, misplaced, sys: sc.sys ?? shelf + backroom } };
  });

  function newStore(withAI) {
    return {
      withAI,
      items: SKUS.map((s) => ({ ...s.init, lastSale: OPEN, incoming: [] })),
      revenue: 0, lost: 0, availSum: 0, availN: 0,
    };
  }

  // ---------- app state ----------
  let ai, base, step, tasks, logItems, taskSeq, timer;

  function reset() {
    ai = newStore(true); base = newStore(false);
    step = 0; tasks = []; logItems = []; taskSeq = 0;
    stop();
    log(OPEN, "Store opens. The AI starts watching sales for 24 essential items.");
    detect(OPEN);
    render();
  }

  // ---------- simulation ----------
  function advance(store, stepIdx) {
    const minute = OPEN + stepIdx * STEP;
    store.items.forEach((it, i) => {
      const sku = SKUS[i];
      // transfers / emergency deliveries arriving
      it.incoming = it.incoming.filter((inc) => {
        if (inc.at > minute) return true;
        const toShelf = Math.min(inc.qty, sku.cap - it.shelf);
        it.shelf += toShelf; it.backroom += inc.qty - toShelf; it.sys += inc.qty; it.lastSale = minute;
        if (store.withAI) log(minute, `${sku.name}: ${inc.qty} units arrived from nearby store; shelf refilled.`);
        return false;
      });
      // the store's normal 2pm replenishment round happens in both stores
      if (minute === RESTOCK_ROUND && it.backroom > 0 && it.shelf < sku.cap) {
        const q = Math.min(it.backroom, sku.cap - it.shelf);
        it.shelf += q; it.backroom -= q; if (q > 0) it.lastSale = Math.max(it.lastSale, minute);
      }
      // customer demand: identical random draw in both stores
      const demand = poisson(rateAt(sku, minute) * STEP / 60, rngFor(stepIdx, i));
      const sold = Math.min(demand, it.shelf);
      it.shelf -= sold; it.sys = Math.max(0, it.sys - sold);
      if (sold > 0) it.lastSale = minute + STEP;
      store.revenue += sold * sku.price;
      store.lost += (demand - sold) * sku.price;
      store.availSum += it.shelf > 0 ? 1 : 0; store.availN++;
    });
    if (minute === RESTOCK_ROUND && store.withAI) log(minute, "Scheduled 2 pm replenishment round (happens with or without AI).");
  }

  // ---------- AI: detect + diagnose ----------
  const openTaskFor = (i) => tasks.find((t) => t.sku === i && t.status === "open");

  function detect(now) {
    ai.items.forEach((it, i) => {
      const sku = SKUS[i];
      if (openTaskFor(i) || it.incoming.length) return;

      // 1) Sales-gap model: zero sales while we expected some => shelf probably empty
      const gapFrom = Math.max(it.lastSale, OPEN);
      const expected = expectedSales(sku, gapFrom, now);
      if (it.sys > 0 && expected >= GAP_THRESHOLD) {
        const pStocked = Math.exp(-expected);
        const mins = now - gapFrom;
        const riskHr = rateAt(sku, now) * sku.price || sku.rate * sku.price;
        if (it.backroom > 0) {
          addTask(now, i, "restock", `Restock ${sku.name} from backroom bay ${sku.bay}`,
            `No sale for ${mins} min. Expected ${expected.toFixed(1)}, so only a ${(pStocked * 100).toFixed(1)}% chance the shelf is stocked. Backroom record: ${it.backroom} units.`, riskHr, 1 - pStocked);
        } else {
          addTask(now, i, "phantom", `Count & search: ${sku.name} (${sku.aisle})`,
            `No sale for ${mins} min (expected ${expected.toFixed(1)}). System shows ${it.sys} units but the backroom is empty. Likely misplaced or phantom inventory.`, riskHr, 1 - pStocked);
        }
        return;
      }

      // 2) Forecast check: will we run out before the next delivery (tomorrow morning)?
      const need = expectedSales(sku, now, CLOSE);
      if (now <= CLOSE - 150 && need > 0 && it.sys < need * 0.95) {
        let cum = 0, eta = CLOSE;
        for (let m = now; m < CLOSE; m += STEP) { cum += rateAt(sku, m) * STEP / 60; if (cum >= it.sys) { eta = m; break; } }
        const qty = Math.max(Math.ceil(sku.rate * 3), Math.ceil((need - it.sys) * 1.2 + sku.rate));
        addTask(now, i, "transfer", `Transfer ${qty} × ${sku.name} from Store #12 (2.1 km)`,
          it.sys > 0
            ? `Forecast: ${need.toFixed(0)} more units will sell today but only ${it.sys} are on hand. Projected to run out at ${hhmm(eta)}; next supplier delivery is tomorrow 07:00.`
            : `Confirmed out of stock with ${need.toFixed(0)} units of demand still expected today.`,
          sku.rate * sku.price, 0.9, { qty });
      }
    });
  }

  function addTask(now, sku, type, title, why, riskHr, conf, extra = {}) {
    const t = { id: ++taskSeq, sku, type, title, why, riskHr, conf, created: now, status: "open", ...extra };
    tasks.push(t);
    const label = { restock: "Shelf gap", phantom: "Phantom stock", transfer: "Stock-out forecast" }[type];
    log(now, `⚑ ${label}: ${SKUS[sku].name}. Task created.`);
  }

  // ---------- AI: act ----------
  function complete(id, now) {
    const t = tasks.find((x) => x.id === id);
    if (!t || t.status !== "open") return;
    t.status = "done"; t.done = now;
    const it = ai.items[t.sku], sku = SKUS[t.sku];
    if (t.type === "restock") {
      if (it.shelf > 0 && it.backroom === 0) { t.outcome = "Shelf was stocked. False alarm logged so the model can adjust."; }
      const q = Math.min(it.backroom, sku.cap - it.shelf);
      it.shelf += q; it.backroom -= q; it.lastSale = now;
      t.outcome = t.outcome || `Moved ${q} unit${q === 1 ? "" : "s"} from backroom to shelf.`;
    } else if (t.type === "phantom") {
      if (it.misplaced > 0) {
        it.shelf += it.misplaced; t.outcome = `Found ${it.misplaced} units in the wrong aisle and moved them back.`;
        it.misplaced = 0; it.sys = it.shelf + it.backroom; it.lastSale = now;
      } else {
        const was = it.sys; it.sys = it.shelf + it.backroom; it.lastSale = now;
        t.outcome = was === it.sys
          ? `Count matched the system (${was}). Shelf was fine; false alarm fed back to the model.`
          : `Counted ${it.sys} actual vs ${was} in system. Record corrected and shrink logged.`;
      }
    } else if (t.type === "transfer") {
      it.incoming.push({ at: now + TRANSFER_TIME, qty: t.qty });
      t.outcome = `Transfer approved; arriving ~${hhmm(now + TRANSFER_TIME)}.`;
    }
    log(now, `✓ ${sku.name}: ${t.outcome}`);
  }

  // ---------- loop ----------
  function tick() {
    if (step >= STEPS) { stop(); return; }
    advance(ai, step); advance(base, step);
    step++;
    const now = OPEN + step * STEP;
    if ($("autopilot").checked) tasks.filter((t) => t.status === "open" && now - t.created >= STAFF_DELAY).forEach((t) => complete(t.id, now));
    if (now < CLOSE) detect(now);
    if (step >= STEPS) { log(CLOSE, `Store closes. Lost sales: ${inr(ai.lost)} with AI vs ${inr(base.lost)} without.`); stop(); }
    render();
  }
  function play() { if (timer) return stop(); if (step >= STEPS) reset(); timer = setInterval(tick, 550); $("btnPlay").textContent = "❚❚ Pause"; }
  function stop() { clearInterval(timer); timer = null; $("btnPlay").textContent = step >= STEPS ? "↻ Replay day" : "▶ Play day"; }

  function log(minute, text) { logItems.unshift({ minute, text }); }

  // ---------- render ----------
  function render() {
    const now = OPEN + step * STEP;
    $("clock").textContent = hhmm(now);
    $("progressBar").style.width = (step / STEPS * 100) + "%";

    const osa = (s) => s.availN ? s.availSum / s.availN * 100 : s.items.filter((x) => x.shelf > 0).length / s.items.length * 100;
    const acc = ai.items.filter((x) => x.sys === x.shelf + x.backroom + x.misplaced).length / ai.items.length * 100;
    const saved = Math.max(0, base.lost - ai.lost);
    const openN = tasks.filter((t) => t.status === "open").length;
    $("kpis").innerHTML = [
      kpi("On-shelf availability", osa(ai).toFixed(1) + "%", `Without AI: ${osa(base).toFixed(1)}%`, osa(ai) >= osa(base) ? "good" : ""),
      kpi("Lost sales today", inr(ai.lost), `Without AI: ${inr(base.lost)}`, "bad"),
      kpi("Revenue recovered", inr(saved), `${base.lost ? Math.round(saved / base.lost * 100) : 0}% of would-be lost sales saved`, "good"),
      kpi("Inventory record accuracy", acc.toFixed(0) + "%", `${openN} open task${openN === 1 ? "" : "s"}`, ""),
    ].join("");

    // tasks
    const open = tasks.filter((t) => t.status === "open").sort((a, b) => b.riskHr - a.riskHr);
    const done = tasks.filter((t) => t.status === "done").sort((a, b) => b.done - a.done).slice(0, 6);
    $("tasks").innerHTML = (open.length ? open.map(taskHTML).join("") : `<div class="empty-state">No open tasks. ${step === 0 ? "Press <b>Play day</b> to start." : "Shelves look healthy."}</div>`)
      + (done.length ? `<div class="hint" style="margin-top:6px">Recently completed</div>` + done.map(taskHTML).join("") : "");

    // shelves
    const aisles = [...new Set(SKUS.map((s) => s.aisle))];
    $("shelves").innerHTML = aisles.map((a) => `<div class="aisle"><h3>${esc(a)}</h3><div class="aisle-row">${
      SKUS.filter((s) => s.aisle === a).map((s) => {
        const it = ai.items[s.i];
        const fill = Math.min(1, it.shelf / s.cap);
        const cls = it.shelf === 0 ? (it.sys > 0 ? "phantom" : "empty") : "";
        const col = it.shelf === 0 ? "var(--empty)" : fill < .25 ? "var(--low)" : "var(--ok)";
        return `<div class="slot ${cls}" title="Shelf ${it.shelf} · Backroom ${it.backroom} · System ${it.sys}">
          <div class="n">${esc(s.name)}</div><div class="bar"><i style="width:${(fill * 100).toFixed(0)}%;background:${col}"></i></div>
          <div class="sys">Shelf ${it.shelf} · Sys ${it.sys}</div></div>`;
      }).join("")}</div></div>`).join("");

    $("log").innerHTML = logItems.slice(0, 80).map((l) => `<li><span class="tm">${hhmm(l.minute)}</span><span>${esc(l.text)}</span></li>`).join("");
    renderForecast();
  }
  const kpi = (l, v, s, c) => `<div class="kpi"><div class="l">${l}</div><div class="v ${c}">${v}</div><div class="s">${s}</div></div>`;
  function taskHTML(t) {
    const typeLabel = { restock: "Restock", phantom: "Phantom inventory", transfer: "True stock-out" }[t.type];
    const isOpen = t.status === "open";
    return `<div class="task ${t.type}" style="${isOpen ? "" : "opacity:.6"}">
      <div class="t">${esc(t.title)}</div>
      <div class="risk">${inr(t.riskHr)}/hr${isOpen ? `<br><button data-done="${t.id}" style="margin-top:4px;font-size:12px;padding:3px 8px">Done</button>` : ""}</div>
      <div class="why">${esc(isOpen ? t.why : t.outcome)}</div>
      <div class="meta"><span class="tag ${t.type}">${typeLabel}</span><span class="tag">Confidence ${(t.conf * 100).toFixed(0)}%</span><span class="tag">${isOpen ? "Raised" : "Done"} ${hhmm(isOpen ? t.created : t.done)}</span></div>
    </div>`;
  }

  // ---------- Prevent: forecast ----------
  const TODAY = new Date(2026, 10, 30); // Mon 30 Nov 2026
  const DOW_MULT = [1.15, 0.9, 0.88, 0.92, 0.95, 1.05, 1.25]; // Sun..Sat
  const DAY_TOTAL = Object.values(HOUR_PROFILE).reduce((a, b) => a + b, 0);
  const HIST = 28, HORIZON = 7;

  function history(sku) {
    const r = rngFor(9999, sku.i);
    const out = [];
    for (let d = HIST; d >= 1; d--) {
      const date = new Date(TODAY); date.setDate(date.getDate() - d);
      const trend = 1 + (HIST - d) * 0.003;
      let v = sku.rate * DAY_TOTAL * DOW_MULT[date.getDay()] * trend * (1 + 0.1 * gauss(r));
      if (d === 16 && sku.i % 3 === 0) v *= 1.4; // a past promotion spike
      out.push({ date, v: Math.max(0, Math.round(v)) });
    }
    return out;
  }
  function forecast(sku, festival) {
    const h = history(sku);
    const byDow = {};
    h.forEach((p) => (byDow[p.date.getDay()] ||= []).push(p.v));
    const median = (a) => { const s = [...a].sort((x, y) => x - y); const m = s.length >> 1; return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2; };
    const seas = {}; for (const k in byDow) seas[k] = median(byDow[k]);
    const resid = h.map((p) => p.v - seas[p.date.getDay()]);
    const sigma = Math.sqrt(resid.reduce((a, b) => a + b * b, 0) / Math.max(1, resid.length - 7));
    const last7 = h.slice(-7).reduce((a, p) => a + p.v / seas[p.date.getDay()], 0) / 7;
    const level = Math.min(1.15, Math.max(0.85, last7));
    const fc = [];
    for (let d = 0; d < HORIZON; d++) {
      const date = new Date(TODAY); date.setDate(date.getDate() + d);
      let v = seas[date.getDay()] * level;
      if (festival && (date.getDay() === 6 || date.getDay() === 0)) v *= 1.3;
      fc.push({ date, v, lo: Math.max(0, v - 1.28 * sigma), hi: v + 1.28 * sigma });
    }
    return { h, fc, sigma };
  }

  function renderForecast() {
    const sel = $("fcSku");
    const sku = SKUS[+sel.value || 0];
    const { h, fc, sigma } = forecast(sku, $("fcFestival").checked);
    const W = 720, H = 260, P = { l: 40, r: 12, t: 12, b: 28 };
    const all = [...h.map((p) => p.v), ...fc.map((p) => p.hi)];
    const ymax = Math.max(...all) * 1.08;
    const n = h.length + fc.length;
    const x = (i) => P.l + i * (W - P.l - P.r) / (n - 1);
    const y = (v) => H - P.b - v / ymax * (H - P.t - P.b);
    const histPts = h.map((p, i) => `${x(i).toFixed(1)},${y(p.v).toFixed(1)}`).join(" ");
    const fcPts = [`${x(h.length - 1)},${y(h[h.length - 1].v)}`, ...fc.map((p, i) => `${x(h.length + i).toFixed(1)},${y(p.v).toFixed(1)}`)].join(" ");
    const band = [...fc.map((p, i) => `${x(h.length + i)},${y(p.hi)}`), ...fc.slice().reverse().map((p, i) => `${x(n - 1 - i)},${y(p.lo)}`)].join(" ");
    const ticks = [0, ymax / 2, ymax].map((v) => `<line x1="${P.l}" x2="${W - P.r}" y1="${y(v)}" y2="${y(v)}" stroke="var(--line)"/><text x="${P.l - 6}" y="${y(v) + 4}" text-anchor="end">${Math.round(v)}</text>`).join("");
    const fmt = (d) => d.toLocaleDateString("en-IN", { day: "numeric", month: "short" });
    const xl = [0, 14, h.length, n - 1].map((i) => { const d = i < h.length ? h[i].date : fc[i - h.length].date; return `<text x="${x(i)}" y="${H - 8}" text-anchor="middle">${i === h.length ? "Today" : fmt(d)}</text>`; }).join("");
    $("fcChart").innerHTML = `<svg viewBox="0 0 ${W} ${H}" role="img" aria-label="Daily sales history and 7-day forecast for ${esc(sku.name)}">
      ${ticks}
      <line x1="${x(h.length)}" x2="${x(h.length)}" y1="${P.t}" y2="${H - P.b}" stroke="var(--muted)" stroke-dasharray="3 3"/>
      <polygon points="${band}" fill="var(--accent)" opacity=".15"/>
      <polyline points="${histPts}" fill="none" stroke="var(--muted)" stroke-width="2"/>
      <polyline points="${fcPts}" fill="none" stroke="var(--accent)" stroke-width="2.5" stroke-dasharray="6 4"/>
      ${xl}</svg>
      <div class="hint">Grey: last 28 days of sales · Dashed: 7-day forecast with 80% band</div>`;

    // inventory policy
    const L = sku.lead, R = 1, z = 2.33; // 99% service level for essentials
    const demandLR = fc.slice(0, L + R).reduce((a, p) => a + p.v, 0) + (L + R > HORIZON ? (L + R - HORIZON) * fc[HORIZON - 1].v : 0);
    const ss = z * sigma * Math.sqrt(L + R);
    const it = ai.items[sku.i];
    const onHand = it.sys, onOrder = it.incoming.reduce((a, b) => a + b.qty, 0);
    const order = Math.max(0, Math.ceil(demandLR + ss - onHand - onOrder));
    const naive = Math.round(h.slice(-7).reduce((a, p) => a + p.v, 0) / 7 * (L + R));
    const daysCover = onHand / (fc[0].v || 1);
    $("fcStats").innerHTML = `
      <div class="stat"><span>Next 7 days forecast</span><b>${Math.round(fc.reduce((a, p) => a + p.v, 0))} units</b></div>
      <div class="stat"><span>Forecast error (σ / day)</span><b>±${sigma.toFixed(1)}</b></div>
      <div class="stat"><span>Supplier lead time</span><b>${L} day${L > 1 ? "s" : ""}</b></div>
      <div class="stat"><span>Safety stock (99% service)</span><b>${Math.round(ss)} units</b></div>
      <div class="stat"><span>On hand (system) / days of cover</span><b>${onHand} / ${daysCover.toFixed(1)} d</b></div>
      <div class="order">Recommended order today: ${order} units
        <small>Old rule ("order last week's average × lead time") would order ${Math.max(0, naive - onHand)}, with no buffer for variability or upcoming events.</small></div>`;
  }

  // ---------- wire up ----------
  $("fcSku").innerHTML = SKUS.map((s) => `<option value="${s.i}">${esc(s.name)}</option>`).join("");
  $("fcSku").addEventListener("change", renderForecast);
  $("fcFestival").addEventListener("change", renderForecast);
  $("btnPlay").addEventListener("click", play);
  $("btnStep").addEventListener("click", () => { if (step < STEPS) tick(); });
  $("btnReset").addEventListener("click", reset);
  $("tasks").addEventListener("click", (e) => {
    const id = e.target?.dataset?.done; if (!id) return;
    complete(+id, OPEN + step * STEP); render();
  });
  reset();
})();
