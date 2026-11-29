import { config } from './config.js';
import { runQuery, sql } from './db.js';
import { UserError } from './errors.js';
import { q } from './query.js';
import { isTableAllowed } from './security.js';

const TABLE_TTL_MS = 5 * 60 * 1000;
let tableCache = null; // { at, map: Map<UPPER, {name, rows}> }
const metaCache = new Map();
const sxCache = new Map();

export function fullName(physical) {
  return `${q(config.schema)}.${q(physical)}`;
}

export async function loadTables(force = false) {
  if (tableCache && !force && Date.now() - tableCache.at < TABLE_TTL_MS) return tableCache.map;
  const rows = await runQuery(
    `SELECT t.name AS name,
            SUM(CASE WHEN p.index_id IN (0, 1) THEN p.rows ELSE 0 END) AS row_count
       FROM sys.tables t
       JOIN sys.schemas s ON s.schema_id = t.schema_id
       LEFT JOIN sys.partitions p ON p.object_id = t.object_id
      WHERE s.name = @schema
      GROUP BY t.name`,
    [{ name: 'schema', type: sql.NVarChar(128), value: config.schema }]
  );
  const map = new Map();
  for (const r of rows) map.set(r.name.toUpperCase(), { name: r.name, rows: Number(r.row_count ?? 0) });
  tableCache = { at: Date.now(), map };
  return map;
}

export function aliasOf(physical) {
  const s = config.suffix;
  const up = physical.toUpperCase();
  return s && up.endsWith(s) && up.length > s.length ? up.slice(0, -s.length) : up;
}

/**
 * Resolve "SA1" -> "SA1T10" (alias + sufixo) ou aceita o nome físico.
 * Aplica a política de tabelas bloqueadas/permitidas.
 */
export async function resolveTable(input) {
  const raw = String(input ?? '').trim().toUpperCase();
  if (!/^[A-Z0-9_]{2,64}$/.test(raw)) throw new UserError(`Nome de tabela inválido: "${input}".`);

  const find = (map) => (config.suffix && map.get(raw + config.suffix)) || map.get(raw);
  let entry = find(await loadTables());
  if (!entry) entry = find(await loadTables(true));
  if (!entry) {
    const map = await loadTables();
    const hint = [...map.values()]
      .map((e) => e.name)
      .filter((n) => n.toUpperCase().startsWith(raw.slice(0, 2)) && isTableAllowed(n))
      .slice(0, 15);
    throw new UserError(
      `Tabela ${raw} não encontrada (procurei ${config.suffix ? raw + config.suffix + ' e ' : ''}${raw} no schema ${config.schema}).` +
        (hint.length ? ` Parecidas: ${hint.join(', ')}` : '')
    );
  }
  if (!isTableAllowed(entry.name)) {
    throw new UserError(`Tabela ${entry.name} bloqueada pela política de segurança (DENIED_TABLE_PATTERNS / ALLOWED_TABLE_PATTERNS).`);
  }
  return { physical: entry.name, alias: aliasOf(entry.name), rows: entry.rows };
}

export async function getTableMeta(physical) {
  if (metaCache.has(physical)) return metaCache.get(physical);
  const cols = await runQuery(
    `SELECT COLUMN_NAME AS name, DATA_TYPE AS type, CHARACTER_MAXIMUM_LENGTH AS len,
            NUMERIC_PRECISION AS prec, NUMERIC_SCALE AS scale, IS_NULLABLE AS nullable
       FROM INFORMATION_SCHEMA.COLUMNS
      WHERE TABLE_SCHEMA = @s AND TABLE_NAME = @t
      ORDER BY ORDINAL_POSITION`,
    [
      { name: 's', type: sql.NVarChar(128), value: config.schema },
      { name: 't', type: sql.NVarChar(128), value: physical },
    ]
  );
  if (!cols.length) throw new UserError(`Não foi possível ler as colunas de ${physical}.`);
  const colMap = new Map(cols.map((c) => [c.name.toUpperCase(), c]));
  const meta = {
    physical,
    alias: aliasOf(physical),
    columns: cols,
    colMap,
    hasDeleted: colMap.has('D_E_L_E_T_'),
    hasRecno: colMap.has('R_E_C_N_O_'),
    hasRecDel: colMap.has('R_E_C_D_E_L_'),
    hasStamp: colMap.has('S_T_A_M_P_'),
    hasInsDt: colMap.has('I_N_S_D_T_'),
    userLgCols: cols.map((c) => c.name).filter((n) => /_USERLG[IA]$/i.test(n)),
  };
  metaCache.set(physical, meta);
  return meta;
}

async function sxQuery(sxAlias, text, params) {
  const map = await loadTables();
  const e = map.get(sxAlias + config.suffix) || map.get(sxAlias);
  if (!e) return null;
  try {
    return await runQuery(text.replace('{T}', fullName(e.name)), params);
  } catch {
    return null;
  }
}

/** Títulos/descrições do SX3 por campo (se o dicionário estiver no banco). */
export async function getFieldTitles(alias) {
  const key = 'sx3:' + alias;
  if (sxCache.has(key)) return sxCache.get(key);
  const rows = await sxQuery(
    'SX3',
    `SELECT X3_CAMPO, X3_TITULO, X3_DESCRIC, X3_TIPO, X3_CONTEXT FROM {T}
      WHERE X3_ARQUIVO = @a AND D_E_L_E_T_ <> '*' ORDER BY X3_ORDEM`,
    [{ name: 'a', type: sql.VarChar(3), value: alias }]
  );
  const map = new Map();
  for (const r of rows || []) {
    map.set(String(r.X3_CAMPO).trim().toUpperCase(), {
      titulo: String(r.X3_TITULO ?? '').trim(),
      descricao: String(r.X3_DESCRIC ?? '').trim(),
      tipo: String(r.X3_TIPO ?? '').trim(),
      virtual: String(r.X3_CONTEXT ?? '').trim() === 'V',
    });
  }
  sxCache.set(key, map);
  return map;
}

/** Nomes das tabelas do SX2 (alias -> descrição). */
export async function getTableNames() {
  if (sxCache.has('sx2')) return sxCache.get('sx2');
  const rows = await sxQuery('SX2', `SELECT X2_CHAVE, X2_NOME FROM {T} WHERE D_E_L_E_T_ <> '*'`, []);
  const map = new Map();
  for (const r of rows || []) map.set(String(r.X2_CHAVE).trim().toUpperCase(), String(r.X2_NOME ?? '').trim());
  sxCache.set('sx2', map);
  return map;
}

export async function getIndexes(physical) {
  try {
    return await runQuery(
      `SELECT i.name AS indice, i.is_unique AS unico, i.is_primary_key AS pk,
              STRING_AGG(c.name, ', ') WITHIN GROUP (ORDER BY ic.key_ordinal) AS colunas
         FROM sys.indexes i
         JOIN sys.index_columns ic ON ic.object_id = i.object_id AND ic.index_id = i.index_id AND ic.is_included_column = 0
         JOIN sys.columns c ON c.object_id = ic.object_id AND c.column_id = ic.column_id
        WHERE i.object_id = OBJECT_ID(@full)
        GROUP BY i.name, i.is_unique, i.is_primary_key
        ORDER BY i.name`,
      [{ name: 'full', type: sql.NVarChar(300), value: fullName(physical) }]
    );
  } catch {
    return null;
  }
}

export function controlInfo(meta) {
  return {
    D_E_L_E_T_: meta.hasDeleted ? "'*' = excluído logicamente, ' ' = ativo" : 'ausente (sem exclusão lógica)',
    R_E_C_N_O_: meta.hasRecno ? 'identificador sequencial; maior = incluído mais recentemente' : 'ausente',
    R_E_C_D_E_L_: meta.hasRecDel
      ? '0 = ativo; ao excluir recebe o próprio R_E_C_N_O_ (mantém a chave única). Não indica a ordem das exclusões.'
      : 'ausente',
    S_T_A_M_P_: meta.hasStamp ? 'data/hora da última gravação (inclusão/alteração/exclusão) pelo DBAccess' : 'ausente (alterações não têm data no banco)',
    I_N_S_D_T_: meta.hasInsDt ? 'data/hora da inclusão pelo DBAccess' : 'ausente',
    USERLG: meta.userLgCols.length
      ? `${meta.userLgCols.join(', ')}: usuário/data de inclusão (I) e alteração (A), gravados codificados pelo Protheus`
      : 'ausente',
  };
}
