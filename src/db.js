import sql from 'mssql';
import { config, configErrors } from './config.js';
import { UserError } from './errors.js';

const pools = new Map(); // 'default' | 'long' -> Promise<ConnectionPool>

function buildPoolConfig(timeoutMs) {
  const base = {
    server: config.server,
    database: config.database,
    requestTimeout: timeoutMs,
    connectionTimeout: 15000,
    pool: { max: 4, min: 0, idleTimeoutMillis: 30000 },
    options: {
      encrypt: config.encrypt,
      trustServerCertificate: config.trustServerCertificate,
      readOnlyIntent: true,
      appName: 'mcp-protheus-local-db',
      enableArithAbort: true,
    },
  };
  if (config.instanceName) base.options.instanceName = config.instanceName;
  else base.port = config.port;

  if (config.domain) {
    base.authentication = {
      type: 'ntlm',
      options: { domain: config.domain, userName: config.user, password: config.password },
    };
  } else {
    base.user = config.user;
    base.password = config.password;
  }
  return base;
}

function getPool(kind = 'default') {
  if (configErrors.length) {
    throw new UserError('Configuração inválida: ' + configErrors.join(' '));
  }
  if (!pools.has(kind)) {
    const timeout = kind === 'long' ? config.checkpointTimeoutMs : config.queryTimeoutMs;
    const p = new sql.ConnectionPool(buildPoolConfig(timeout)).connect().catch((e) => {
      pools.delete(kind);
      throw new UserError(`Falha ao conectar no SQL Server ${config.server}/${config.database}: ${e.message}`);
    });
    pools.set(kind, p);
  }
  return pools.get(kind);
}

/**
 * Executa um SELECT montado pelo próprio servidor. Valores sempre como parâmetros.
 * READ UNCOMMITTED evita bloquear o Protheus enquanto se consulta.
 * @param {string} text
 * @param {{name:string,type:any,value:any}[]} params
 * @param {{kind?: 'default'|'long'}} opts
 */
export async function runQuery(text, params = [], { kind = 'default' } = {}) {
  const pool = await getPool(kind);
  const req = pool.request();
  for (const p of params) req.input(p.name, p.type, p.value);
  const r = await req.query('SET TRANSACTION ISOLATION LEVEL READ UNCOMMITTED; SET LOCK_TIMEOUT 5000;\n' + text);
  return r.recordset ?? [];
}

let securityCache = null;

/** Verifica se o login atual tem privilégios de escrita. */
export async function getSecurityStatus(force = false) {
  if (securityCache && !force) return securityCache;
  const [r] = await runQuery(`
    SELECT SUSER_SNAME() AS login, USER_NAME() AS db_user, DB_NAME() AS db,
      IS_SRVROLEMEMBER('sysadmin') AS sysadmin,
      IS_ROLEMEMBER('db_owner') AS db_owner,
      IS_ROLEMEMBER('db_datawriter') AS db_datawriter,
      IS_ROLEMEMBER('db_ddladmin') AS db_ddladmin,
      HAS_PERMS_BY_NAME(DB_NAME(), 'DATABASE', 'INSERT') AS can_insert,
      HAS_PERMS_BY_NAME(DB_NAME(), 'DATABASE', 'UPDATE') AS can_update,
      HAS_PERMS_BY_NAME(DB_NAME(), 'DATABASE', 'DELETE') AS can_delete,
      HAS_PERMS_BY_NAME(DB_NAME(), 'DATABASE', 'ALTER') AS can_alter,
      CAST(SERVERPROPERTY('ProductVersion') AS varchar(50)) AS version,
      CAST(SERVERPROPERTY('Edition') AS varchar(100)) AS edition`);
  const flags = ['sysadmin', 'db_owner', 'db_datawriter', 'db_ddladmin', 'can_insert', 'can_update', 'can_delete', 'can_alter'];
  const writeFlags = flags.filter((f) => r[f] === 1);
  securityCache = {
    login: r.login,
    db_user: r.db_user,
    database: r.db,
    sql_server_version: r.version,
    edition: r.edition,
    privilegios_escrita_detectados: writeFlags,
    somente_leitura: writeFlags.length === 0,
  };
  return securityCache;
}

/** Bloqueia ferramentas de dados se o login puder escrever e a política exigir somente leitura. */
export async function ensureSafeLogin() {
  if (!config.requireReadOnlyLogin) return;
  const s = await getSecurityStatus();
  if (!s.somente_leitura) {
    throw new UserError(
      `O login "${s.login}" tem privilégios de escrita (${s.privilegios_escrita_detectados.join(', ')}). ` +
        'Por segurança este MCP só consulta dados com um login somente leitura. ' +
        'Crie um com sql/create-readonly-login.sql ou, conscientemente, defina REQUIRE_READONLY_LOGIN=false no .env.'
    );
  }
}

/** Consulta mínima para verificar se o SQL Server responde. */
export async function ping() {
  await runQuery('SELECT 1 AS ok');
}

/**
 * Indica falha de conexão com o SQL Server (servidor parado, TCP fechado, login recusado),
 * e não um erro da consulta em si (coluna inválida, timeout de uma consulta pesada).
 */
export function isConnectionError(e) {
  if (!e) return false;
  if (e instanceof UserError) return /^Falha ao conectar/.test(e.message);
  if (e.name === 'ConnectionError') return true;
  return ['ESOCKET', 'ECONNCLOSED', 'ECONNRESET', 'ELOGIN', 'EINSTLOOKUP', 'ENOTOPEN'].includes(e.code);
}

export async function closePools() {
  for (const p of pools.values()) {
    try {
      (await p).close();
    } catch {
      /* ignora */
    }
  }
  pools.clear();
}

export { sql };
