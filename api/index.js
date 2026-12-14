// Vercel: every /api/* request is rewritten here (see vercel.json) and handled by the Express app.
// The app is loaded inside a try/catch so a startup failure is shown as JSON instead of a blank 500.
let appPromise;
export default async function handler(req, res) {
  try {
    appPromise ||= import("../app.js").then(m => m.default);
    const app = await appPromise;
    return app(req, res);
  } catch (e) {
    appPromise = null;
    res.statusCode = 500;
    res.setHeader("Content-Type", "application/json");
    res.end(JSON.stringify({ startupError: e.message, where: String(e.stack || "").split("\n").slice(0, 4), node: process.version }));
  }
}
