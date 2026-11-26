// Vercel entry point: every /api/* request is handled by the Express app.
// Pages (index, app, admin, css, js) are served straight from /public by Vercel's CDN.
import app from '../src/server.js';

export default app;
