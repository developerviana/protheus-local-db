// Teste de fumaça: sobe o servidor via stdio, lista as ferramentas e chama connection_info.
// Não precisa de banco para listar ferramentas; connection_info reporta erro de conexão se o banco não estiver configurado.
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const transport = new StdioClientTransport({
  command: process.execPath,
  args: [path.join(root, 'src', 'index.js')],
  // Sobe mesmo com falha de conexão/login para que connection_info mostre o diagnóstico.
  env: { ...process.env, STARTUP_CHECK: 'false' },
  stderr: 'inherit',
});
const client = new Client({ name: 'smoke', version: '1.0.0' });
await client.connect(transport);

const { tools } = await client.listTools();
console.log('TOOLS:', tools.map((t) => t.name).join(', '));

const info = await client.callTool({ name: 'connection_info', arguments: {} });
console.log('CONNECTION_INFO isError=', !!info.isError);
console.log(info.content[0].text.slice(0, 3000));

if (process.argv[2]) {
  const r = await client.callTool({ name: 'describe_table', arguments: { table: process.argv[2] } });
  console.log('DESCRIBE isError=', !!r.isError);
  console.log(r.content[0].text.slice(0, 3000));
}
await client.close();
