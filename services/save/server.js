import 'dotenv/config';
import { createApp } from './app.js';

const port = Number(process.env.PORT) || 3004;

createApp().listen(port, () => {
  console.log(`Save service listening on http://localhost:${port}`);
});
