import http from 'node:http';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequestHandler } from './lib/router.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const PORT = Number(process.env.PORT) || 3456;
const publicDir = path.join(__dirname, 'public');
const outputsDir = path.join(__dirname, 'outputs');
const dataDir = path.join(__dirname, 'data');
const projectFile = path.join(dataDir, 'project.json');

await fs.mkdir(path.join(outputsDir, 'images'), { recursive: true });
await fs.mkdir(path.join(outputsDir, 'videos'), { recursive: true });
await fs.mkdir(dataDir, { recursive: true });

const handler = createRequestHandler({ publicDir, outputsDir, projectFile, port: PORT });
const server = http.createServer(handler);

server.listen(PORT, () => {
  console.log(`\nShotVideo Studio started at http://localhost:${PORT}\n`);
});
