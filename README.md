# Shelf Sentinel: AI stock-out prevention for Arima-24

Arima-24 is a hypothetical mid-sized supermarket chain that keeps losing sales to empty shelves. This happens in two ways:

- **Phantom stock-outs:** the system shows stock, but the shelf is empty because nobody restocked it, it was put in the wrong place, or the inventory record is wrong.
- **True stock-outs:** the store sells out before the next delivery arrives.

Shelf Sentinel handles both with a four-step loop: **Detect → Diagnose → Act → Prevent**.

## What the demo shows

| Step | How it works |
|---|---|
| **Detect** | Each item has an expected sales rate for every hour of the day. If an item expected to sell about 4 units has sold none, the chance that its shelf is actually stocked is e^-4 ≈ 2%, so the AI flags it. This uses only existing POS data and needs no new hardware. Camera shelf scans can confirm the gaps. |
| **Diagnose** | The AI checks backroom and system records to find the cause. Stock in the backroom produces a **restock** task. No stock anywhere, but the system still shows some, produces a **phantom inventory** task (count, search, fix the record). Not enough stock to last until the next delivery produces a **true stock-out** task (transfer from a nearby store). |
| **Act** | Staff get tasks ranked by revenue at risk per hour. Completing a task refills the shelf and corrects the inventory record, which lets automatic reordering work again. |
| **Prevent** | A day-of-week demand forecast, which can include external signals like festivals, sets safety stock from forecast error and supplier lead time and recommends how much to order. |

A second "without AI" copy of the store runs on the **same random customer demand**. Comparing the two gives a fair measure of on-shelf availability and lost sales with and without the AI.

The simulated day includes these hidden problems, which the AI is not told about: milk left in the backroom, phantom egg stock, atta in the wrong aisle, cooking oil not restocked overnight, and bread that will run out by mid-morning.

## Run locally

It's a static site with no build step and no dependencies:

```bash
python3 -m http.server 4173
```

Then open http://localhost:4173.

## Deploy

Deploy to Vercel as a static site: `vercel --prod` from this folder.

## Files

- `index.html`: page layout
- `style.css`: styles (light and dark themes, works on phones)
- `app.js`: simulation, detection model, diagnosis rules, task engine, forecasting, and rendering

All data is simulated. In production, the inputs would be POS transactions, the inventory and ERP system, purchase orders and deliveries, store planograms, promotion calendars, weather, and shelf-camera feeds.
