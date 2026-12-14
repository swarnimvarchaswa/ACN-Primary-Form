// Local / Render / Railway: run the app as a normal server.  (Vercel uses api/index.js instead.)
import app, { warm } from "./app.js";

const port = process.env.PORT || 8080;
app.listen(port, () => {
  console.log(`ACN form running → http://localhost:${port}`);
  warm();
});
