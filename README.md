# ACN – Agent Business Profile form

A mobile-first form (`index.html`) served by a small Node server (`server.js`). The server looks agents up in Firestore (`acnAgents`), and responses are saved to a Google Sheet through `apps-script.gs`.

## 0. Run it

```
npm install
npm start          # → http://localhost:8080
```

The service-account key lives in `.env` as `FIREBASE_PROJECT_ID`, `FIREBASE_CLIENT_EMAIL` and `FIREBASE_PRIVATE_KEY` (see `.env.example`). Never commit `.env` and never put the key in `index.html`.

- `http://localhost:8080/?cpId=INT001`: looks up the agent by cpId, greets them by name, skips the mobile step, and fills in zones and segments from `areaOfOperation` and `businessCategory`.
- `http://localhost:8080/`: the agent enters a mobile number. If it matches `phoneNumber` in `acnAgents`, the form shows "Hi <name>" and fills in the same answers.

## Deploy on Vercel

The repo is set up for Vercel already. `public/index.html` is the page, `api/index.js` runs the API as a function, and `vercel.json` sends `/api/*` to it.
In Vercel → Project → Settings → Environment Variables, add `FIREBASE_PROJECT_ID`, `FIREBASE_CLIENT_EMAIL`, `FIREBASE_PRIVATE_KEY` (mark it Sensitive), `AGENTS_COLLECTION`, `PROJECTS_COLLECTION` and `SHEET_URL`. Then **redeploy**: Vercel only applies changed variables on a new deployment.

## 1. Connect the Google Sheet

**Option A: direct, no Apps Script (recommended)**
1. Turn on the Google Sheets API for the `acn-inventories-497906` project (this needs a project admin): https://console.developers.google.com/apis/api/sheets.googleapis.com/overview?project=acn-inventories-497906
2. Create a Google Sheet and share it as **Editor** with `amit-firebase-read-all@acn-inventories-497906.iam.gserviceaccount.com`.
3. Copy the sheet ID (the part of the URL between `/d/` and `/edit`) into `.env` as `SHEET_ID=...`, then restart with `npm start`.
   The server creates a **Responses** tab itself, with one row per agent that updates with every answer.

**Option B: Apps Script**

1. Create a new Google Sheet, for example "ACN Agent Profiles".
2. In the sheet, open **Extensions → Apps Script**. Delete the sample code and paste in everything from `apps-script.gs`. Save.
3. Click **Deploy → New deployment**. Set the type to **Web app**, **Execute as** to *Me*, and **Who has access** to *Anyone*. Click **Deploy** and allow the permissions it asks for.
4. Copy the Web app URL (it ends in `/exec`) and paste it into `.env` as `SHEET_URL=https://script.google.com/macros/s/XXXX/exec`. Then restart with `npm start`.

The **Responses** tab is created automatically when the first answer arrives. Until the Sheet is connected, every answer is still saved to `data/responses.json`. To download it as CSV, open http://localhost:8080/api/responses.csv (this only works on the same computer as the server).

Project search reads from the Firestore collection `edgePrimaryProjects`.

## 2. What you get in the sheet

There is one row per agent, and it updates after every step. People who stop halfway still appear, with `Status = in_progress` and `Last Step` showing where they stopped.

| Column | Example |
|---|---|
| Mobile | +91 9876543210 |
| Operating Zones | North Bangalore, Others: Hosur |
| Business Segments | Primary Sales, Resale |
| Active Projects | Sobha Dream Acres, My New Project |
| Marketing Channels | Google Ads, Meta Ads (Facebook / Instagram) |
| Marketing Managed By | Agency |
| Monthly Marketing Spend | ₹50K – ₹1L |
| CRM | LeadSquared |
| Skipped Questions | spend, crm |
| Source | whatsapp (from `?src=whatsapp` in the link) |

## 3. Host it

`index.html` is a static page, so any of these work: Netlify Drop (drag the folder onto app.netlify.com/drop), Vercel, GitHub Pages, or your own site.

Useful link parameters:
- `?src=whatsapp`: records where the agent came from.
- `?mobile=9876543210`: fills in the mobile number in advance.

## Branding

Change the colours in the `:root { --brand … }` block at the top of `index.html` to match the ACN brand guide.
