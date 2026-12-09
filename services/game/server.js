import 'dotenv/config';
import { createApp } from './app.js';

const port = Number(process.env.PORT) || 3001;

createApp().listen(port, () => {
  console.log(`Game service listening on http://localhost:${port}`);
});
