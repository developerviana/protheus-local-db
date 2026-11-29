import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

// Segredos ficam num arquivo .env fora do controle de versão (ou em variáveis de ambiente do usuário).
// Variáveis já definidas no ambiente têm precedência sobre o arquivo.
const envFile = process.env.MCP_ENV_FILE || path.join(ROOT, '.env');
if (fs.existsSync(envFile)) {
  process.loadEnvFile(envFile);
}

export const configErrors = [];

function str(name, def = '') {
  const v = process.env[name];
  return v === undefined || v === '' ? def : v.trim();
}

function int(name, def, min, max) {
  const raw = str(name, String(def));
  const n = Number.parseInt(raw, 10);
  if (!Number.isFinite(n) || n < min || n > max) {
    configErrors.push(`${name} inválido (${raw}); use um inteiro entre ${min} e ${max}.`);
    return def;
  }
  return n;
}

function bool(name, def) {
  const raw = str(name, def ? 'true' : 'false').toLowerCase();
  if (['1', 'true', 'yes', 'sim', 's'].includes(raw)) return true;
  if (['0', 'false', 'no', 'nao', 'não', 'n'].includes(raw)) return false;
  configErrors.push(`${name} inválido (${raw}); use true ou false.`);
  return def;
}

function regexList(name, def) {
  const raw = str(name, def);
  if (!raw) return [];
  return raw
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
    .map((s) => {
      try {
        return new RegExp(s, 'i');
      } catch {
        configErrors.push(`${name}: expressão regular inválida "${s}".`);
        return null;
      }
    })
    .filter(Boolean);
}

const localAppData = process.env.LOCALAPPDATA || path.join(os.homedir(), '.local', 'share');

export const config = {
  server: str('MSSQL_SERVER', 'localhost'),
  port: int('MSSQL_PORT', 1433, 1, 65535),
  instanceName: str('MSSQL_INSTANCE') || undefined,
  database: str('MSSQL_DATABASE'),
  user: str('MSSQL_USER'),
  password: process.env.MSSQL_PASSWORD ?? '',
  domain: str('MSSQL_DOMAIN') || undefined,
  encrypt: bool('MSSQL_ENCRYPT', true),
  trustServerCertificate: bool('MSSQL_TRUST_SERVER_CERTIFICATE', false),
  schema: str('MSSQL_SCHEMA', 'dbo'),

  suffix: str('PROTHEUS_TABLE_SUFFIX', 'T10').toUpperCase(),

  defaultRows: int('DEFAULT_ROWS', 50, 1, 1000),
  maxRows: int('MAX_ROWS', 500, 1, 5000),
  queryTimeoutMs: int('QUERY_TIMEOUT_MS', 15000, 1000, 120000),
  checkpointTimeoutMs: int('CHECKPOINT_TIMEOUT_MS', 60000, 1000, 600000),
  checkpointMaxRows: int('CHECKPOINT_MAX_ROWS', 500000, 1, 5000000),
  checkpointValuesMaxRows: int('CHECKPOINT_VALUES_MAX_ROWS', 5000, 0, 100000),
  maxTextLength: int('MAX_TEXT_LENGTH', 2000, 50, 100000),
  maxResponseChars: int('MAX_RESPONSE_CHARS', 200000, 10000, 2000000),

  requireReadOnlyLogin: bool('REQUIRE_READONLY_LOGIN', true),
  // Testa conexão e login ao iniciar; se falhar, o processo encerra com erro.
  startupCheck: bool('STARTUP_CHECK', true),
  // Intervalo do teste de conexão com o MCP já rodando (0 = desligado).
  // Após HEALTH_CHECK_FAILURES falhas seguidas o processo encerra e o Kiro mostra o MCP como offline.
  healthCheckIntervalMs: int('HEALTH_CHECK_INTERVAL_MS', 30000, 0, 3600000),
  healthCheckFailures: int('HEALTH_CHECK_FAILURES', 2, 1, 10),
  deniedTablePatterns: regexList('DENIED_TABLE_PATTERNS', '^SYS_USR,^MPUSR,^SYS_SECURITY,^SYS_GRP'),
  allowedTablePatterns: regexList('ALLOWED_TABLE_PATTERNS', ''),
  secretColumnPatterns: regexList('SECRET_COLUMN_PATTERNS', 'PSW,PASSW,SENHA,TOKEN,SECRET,_HASH$'),
  maskPii: bool('MASK_PII', true),
  piiColumnPatterns: regexList('PII_COLUMN_PATTERNS', '_CGC$,_CPF$,_CNPJ$,_RG$,_EMAIL$,_PFISICA$,_TEL$,_CELULAR$'),

  dataDir: str('MCP_DATA_DIR', path.join(localAppData, 'mcp-protheus-local-db')),
};

if (!config.database) configErrors.push('MSSQL_DATABASE não definido.');
if (!config.user) configErrors.push('MSSQL_USER não definido (use um login SQL somente leitura).');
if (!config.password) configErrors.push('MSSQL_PASSWORD não definido.');
if (!/^[A-Za-z0-9_]{1,128}$/.test(config.schema)) configErrors.push('MSSQL_SCHEMA inválido.');
if (!/^[A-Z0-9_]{0,10}$/.test(config.suffix)) configErrors.push('PROTHEUS_TABLE_SUFFIX inválido.');
if (config.defaultRows > config.maxRows) config.defaultRows = config.maxRows;

/** Configuração pública (sem segredos) para diagnóstico. */
export function publicConfig() {
  return {
    server: config.server,
    port: config.instanceName ? undefined : config.port,
    instance: config.instanceName,
    database: config.database,
    user: config.user,
    schema: config.schema,
    sufixo_tabelas: config.suffix,
    encrypt: config.encrypt,
    trust_server_certificate: config.trustServerCertificate,
    limite_padrao_linhas: config.defaultRows,
    limite_max_linhas: config.maxRows,
    timeout_consulta_ms: config.queryTimeoutMs,
    exige_login_somente_leitura: config.requireReadOnlyLogin,
    tabelas_bloqueadas: config.deniedTablePatterns.map(String),
    tabelas_permitidas: config.allowedTablePatterns.length ? config.allowedTablePatterns.map(String) : 'todas (exceto bloqueadas)',
    colunas_secretas: config.secretColumnPatterns.map(String),
    mascara_dados_pessoais: config.maskPii,
    colunas_dados_pessoais: config.piiColumnPatterns.map(String),
    pasta_dados: config.dataDir,
  };
}
