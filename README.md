[README.md](https://github.com/user-attachments/files/36292076/README.md)
# JIDO PreDastaan: Quiz and Component Shop server

One server for the software side of the programme:

- **Round 1, Quiz.** Every team gets the paper in its own random order, with one timer for the whole quiz. The server marks it
  (including partial and negative marks) and turns the score into JC. Teams never see their scores.
- **Round 2, Design and buying.** Teams see the shop with prices and **live stock**, plan their robot, and buy components with JC.
  Every purchase reduces the shared stock straight away, for every team.

Round 3 (building) and everything after the handover happen outside the server. After you hand over the components, stop the server.

## Run it on your laptop

You need Node.js 18 or newer. There is nothing to install.

    node server.js

- Teams open:      http://YOUR-LAPTOP-IP:3000/
- Organiser opens: http://YOUR-LAPTOP-IP:3000/organiser   (locked with the organiser key)

## Event day, step by step

The four buttons at the top of the organiser console are the **stage**. Teams see the screen that matches it.

1. **Before teams arrive.** Teams tab: paste or upload the team names (each gets a PIN), print the PIN slips.
   Quiz tab: load the questions. Stock tab: check or load the shop list. Setup tab: base JC, JC per point, quiz time.
   Rehearse, then **Setup, Reset everything** (the questions, settings and shop list are kept).
2. **1. Quiz.** Teams log in and wait. Quiz tab, **Open quiz to teams**. Each team presses Start and has one countdown.
   **Close quiz now** submits anyone still writing.
3. **2. Design round.** Teams see the whole shop (prices, stock, their balance) but cannot buy. When an evaluator approves a plan,
   tick **Can buy early** for that team in the Teams tab. That team can buy now, before everyone else.
4. **3. Shop open.** Every team can buy. Stock is shared and sells out. **Pause shop** freezes buying for a moment
   without changing the stage. You can send announcements at any time.
5. **4. Shop closed.** Nobody can buy. Open the **Handover** tab: a printable checklist per team, a tick for "handed over",
   and the total number of pieces to bring out of the store. Download the final results CSV.

## The shop list (what you input)

Stock tab, **Shop list**: paste or upload the list, press **Replace shop list**. It is also read from `items.json` on first run.
It can be replaced only before the first purchase. Use **Add / Remove** next to an item to change its stock at any time.

CSV (easy to make in Excel or Google Sheets, save as CSV):

    category,name,price,stock,qty,limit
    Essentials,ESP32 DevKit,40,12,1,2
    Sensors,HC-SR04 ultrasonic,6,12,1,

| column | meaning |
|---|---|
| `price` | JC per purchase. Whole number above 0. |
| `stock` | How many purchases the whole event can make. **One pool shared by all teams.** |
| `qty` | Pieces handed over per purchase (optional, default 1). A pack of 40 wires is `qty 1`. |
| `limit` | Most one team may buy (optional, empty = no limit). Useful for scarce parts. |
| `category` | Groups items in the shop. `Essentials` is always shown first. |

JSON also works: a list of `{ "category", "name", "price", "stock", "qty", "limit" }`, or the older rows
`[category, name, qty, stock, price]`. If any row has a problem, nothing is loaded and you get a list of the problems.

**Stock is calculated from purchases:** `left = stock - bought`. A purchase is checked and recorded in one step on the server,
so two teams can never take the last unit. A **Refund** (Sales tab) returns the JC and puts the units back on the shelf.

## How JC works

    balance = BASE_JC + (quiz points x JC_PER_POINT) + organiser adjustments - spent

- Set in the console (Setup tab) or with environment variables. They lock with the first purchase.
- JC is rounded to a whole number. Teams see only their **balance**, never their quiz points.
- The defaults (1000 and 5) are placeholders. Set the real values before the event.

## Quiz questions

Load them in the console (Quiz tab) as JSON, or put them in `quiz.json` before the first start. See `quiz.json` for an example.
Right answers and marking never leave the server. Types: `mcq`, `multi` (partial marks), `numeric` (tolerance and partial),
`text` (accepted answers and keyword marks). Each question can have `negative` marks. **Review** in the Quiz tab shows every
answer and lets you override the marks for one question.

One timer covers the whole paper and starts when the team presses Start. Answers are saved as the team goes, so a reload or
a new phone continues with the same answers and time left. The quiz time and number of questions cannot change while it is open.

## Settings (environment variables, or a `.env` file)

| Variable | Default | Meaning |
|---|---|---|
| PORT | 3000 | Port to listen on (Render sets this) |
| ORGANISER_KEY | JCkPwM | Key for the organiser console. **Change it before the event.** |
| EVENT_NAME | JIDO PreDastaan | Name shown on the pages |
| BASE_JC | 1000 | JC every team starts with |
| JC_PER_POINT | 5 | JC added per quiz point |
| QUIZ_SEC | 1200 | Seconds for the whole quiz, per team |
| QUIZ_COUNT | 0 | Questions per team (0 = all) |
| MAX_PER_BUY | 20 | Most packs of one item in a single tap |
| TRUST_PROXY | 0 | Set to 1 behind a proxy such as Render |
| DATA_DIR | ./data | Where state.json is saved (on Render: /var/data) |
| ITEMS_FILE, QUIZ_FILE | ./items.json, ./quiz.json | First-run shop list and quiz |

Example: `ORGANISER_KEY=MyNewKey BASE_JC=800 node server.js`
(Windows PowerShell: `$env:ORGANISER_KEY="MyNewKey"; node server.js`)

## Deploy on Render

`render.yaml` is included. Put the folder in a GitHub repository, then on Render choose **New, Blueprint** and apply it.
Read the generated `ORGANISER_KEY` under Environment. Teams open the `https://...onrender.com` address; the organiser adds `/organiser`.

- **Use a paid instance with the disk (the blueprint does).** A Free instance sleeps and loses its files on restart, which would delete teams, answers and purchases.
- **Run exactly one instance.** All state lives in one process.
- **Do not redeploy during the event.** Pages reconnect by themselves, but a restart interrupts everyone for a moment.
- `/healthz` is the health check. After the event, download the CSVs, then suspend or delete the service.
- Rehearse on the real address first (phones on mobile data and Wi-Fi), then **Setup, Reset everything**.

## Safety

The server checks everything: quiz answers and timing, stage, stock, balance, per-team limit. A modified page cannot cheat.
Only teams you imported can log in; wrong PINs are limited to 5 tries, then a 30 second wait. The organiser key travels in a
request header with a limit on wrong tries. State is saved to `DATA_DIR/state.json` after each change and reloaded on restart.
Teams see only their own purchases and the live stock numbers.

## Test

    npm test

Starts a throwaway server and runs 112 checks: login, quiz timing and marking, loading and checking the shop list, stage rules,
early buying, stock going down and selling out, two teams racing for the last unit, balance and per-team limits, pause and close,
restock, refund, locks, CSV exports, restart and reset.

Project files: `server.js`, `items.json`, `quiz.json`, `render.yaml`, `public/index.html` (teams), `public/organiser.html` (organiser),
`public/assets/` (styles and scripts), `test.js`.
