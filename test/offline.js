// Verifica que o MCP fica "offline" (processo encerra com código 1) quando o SQL Server não responde.
// Não mexe no SQL Server: usa um proxy TCP local que repassa para ele e é derrubado no meio do teste.
//   Cenário 1: porta sem SQL Server -> encerra na inicialização.
//   Cenário 2: conecta pelo proxy, proxy cai -> encerra pelo teste periódico.
import { spawn } from 'node:child_process';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const entry = path.join(root, 'src', 'index.js');
const target = { host: process.env.MSSQL_SERVER || 'localhost', port: Number(process.env.MSSQL_PORT || 1433) };
let failed = false;
const check = (ok, msg) => {
  console.log(`${ok ? 'OK  ' : 'FAIL'} ${msg}`);
  if (!ok) failed = true;
};

// Cenário 1
{
  const p = spawn(process.execPath, [entry], { env: { ...process.env, MSSQL_PORT: '1' }, stdio: ['pipe', 'pipe', 'pipe'] });
  let err = '';
  p.stderr.on('data', (d) => (err += d));
  const code = await new Promise((r) => p.on('exit', r));
  check(code === 1, `cenário 1: SQL inacessível na inicialização -> exit ${code}`);
  check(/FALHA NA INICIALIZAÇÃO/.test(err), 'cenário 1: log mostra FALHA NA INICIALIZAÇÃO');
}

// Cenário 2
{
  const sockets = new Set();
  const proxy = net.createServer((c) => {
    const s = net.connect(target);
    sockets.add(c).add(s);
    c.pipe(s).pipe(c);
    const close = () => { c.destroy(); s.destroy(); };
    c.on('error', close); s.on('error', close);
  });
  await new Promise((r) => proxy.listen(0, 'localhost', r));
  const port = proxy.address().port;

  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [entry],
    env: { ...process.env, MSSQL_SERVER: 'localhost', MSSQL_PORT: String(port), MSSQL_INSTANCE: '', HEALTH_CHECK_INTERVAL_MS: '2000' },
    stderr: 'pipe',
  });
  let err = '';
  transport.stderr.on('data', (d) => (err += d));
  const client = new Client({ name: 'offline-test', version: '1.0.0' });
  try {
    await client.connect(transport);
  } catch (e) {
    console.log('FAIL cenário 2: MCP não subiu pelo proxy:', e.message, '\nstderr:\n' + err);
    process.exit(1);
  }
  const { tools } = await client.listTools();
  check(tools.length === 10, `cenário 2: conectado pelo proxy com ${tools.length} ferramentas`);

  // Com o banco no ar, 3 ciclos do teste periódico não podem derrubar o MCP.
  await new Promise((r) => setTimeout(r, 6500));
  const alive = await client.callTool({ name: 'list_tables', arguments: { filter: 'SA1', limit: 1 } });
  check(!alive.isError, 'cenário 2: após 6 s com banco no ar o MCP segue respondendo');

  const exited = new Promise((r) => (transport.onclose = r));
  proxy.close();
  for (const s of sockets) s.destroy();
  const t0 = Date.now();
  const res = await Promise.race([exited.then(() => 'encerrou'), new Promise((r) => setTimeout(() => r('timeout'), 40000))]);
  check(res === 'encerrou', `cenário 2: após o proxy cair, MCP ${res} em ${Math.round((Date.now() - t0) / 1000)} s`);
  check(/CONEXÃO PERDIDA/.test(err), 'cenário 2: log mostra CONEXÃO PERDIDA');
  if (res !== 'encerrou') await client.close();
}

process.exit(failed ? 1 : 0);
