import fs from 'node:fs';
import path from 'node:path';
import { config } from './config.js';
import { runQuery, sql } from './db.js';
import { UserError } from './errors.js';
import { fullName, getTableMeta, resolveTable } from './protheus.js';
import { buildConditions, Params, q } from './query.js';
import { formatRow, maskValue, normalizeValue } from './security.js';

const dir = path.join(config.dataDir, 'checkpoints');
const MAX_CHECKPOINTS = 30;
// Valores completos ficam só em memória (não são gravados em disco).
const capturedValues = new Map(); // label -> Map<physical, Map<recno, row>>

function validLabel(label) {
  const l = String(label ?? '').trim();
  if (!/^[A-Za-z0-9_-]{1,40}$/.test(l)) throw new UserError('Rótulo inválido: use 1 a 40 caracteres entre letras, números, _ e -.');
  return l;
}

function fileOf(label) {
  return path.join(dir, `${label}.json`);
}

async function snapshotQuery(meta, filters) {
  const params = new Params();
  const conds = buildConditions(meta, filters, 'all', params);
  const where = conds.length ? `WHERE ${conds.join(' AND ')}` : '';
  const T = fullName(meta.physical);
  const [{ total }] = await runQuery(`SELECT COUNT_BIG(*) AS total FROM ${T} ${where}`, params.list, { kind: 'long' });
  if (Number(total) > config.checkpointMaxRows) {
    throw new UserError(
      `${meta.physical} tem ${total} linhas no escopo (limite ${config.checkpointMaxRows}). ` +
        'Use filtros (ex.: filial, número do documento, R_E_C_N_O_ >= X) para reduzir.'
    );
  }
  const del = meta.hasDeleted ? q('D_E_L_E_T_') : "''";
  const rows = await runQuery(
    `SELECT ${q('R_E_C_N_O_')} AS r, BINARY_CHECKSUM(*) AS c, ${del} AS d FROM ${T} ${where}`,
    params.list,
    { kind: 'long' }
  );
  return { params, where, rows };
}

function normalizeTables(tables) {
  return tables.map((t) => (typeof t === 'string' ? { table: t, filters: [] } : { table: t.table, filters: t.filters || [] }));
}

export async function createCheckpoint({ label, tables, capture_values = false, overwrite = false }) {
  label = validLabel(label);
  fs.mkdirSync(dir, { recursive: true });
  if (fs.existsSync(fileOf(label)) && !overwrite) {
    throw new UserError(`Checkpoint "${label}" já existe. Use outro rótulo ou overwrite=true.`);
  }
  const existing = fs.readdirSync(dir).filter((f) => f.endsWith('.json'));
  if (!fs.existsSync(fileOf(label)) && existing.length >= MAX_CHECKPOINTS) {
    throw new UserError(`Limite de ${MAX_CHECKPOINTS} checkpoints. Remova antigos com checkpoint_delete.`);
  }

  const data = { label, created_at: new Date().toISOString(), database: config.database, tables: {} };
  const values = new Map();
  const summary = [];

  for (const { table, filters } of normalizeTables(tables)) {
    const t = await resolveTable(table);
    const meta = await getTableMeta(t.physical);
    if (!meta.hasRecno) throw new UserError(`${t.physical} não tem R_E_C_N_O_; não é possível comparar registros.`);

    const [{ maxr }] = await runQuery(`SELECT ISNULL(MAX(${q('R_E_C_N_O_')}), 0) AS maxr FROM ${fullName(t.physical)}`, [], { kind: 'long' });
    const { params, where, rows } = await snapshotQuery(meta, filters);

    if (capture_values) {
      if (rows.length > config.checkpointValuesMaxRows) {
        throw new UserError(
          `capture_values em ${t.physical}: ${rows.length} linhas (limite ${config.checkpointValuesMaxRows}). Filtre mais ou desligue capture_values.`
        );
      }
      const full = await runQuery(`SELECT * FROM ${fullName(t.physical)} ${where}`, params.list, { kind: 'long' });
      const m = new Map();
      for (const r of full) {
        const n = {};
        for (const [k, v] of Object.entries(r)) n[k] = normalizeValue(v);
        m.set(Number(r.R_E_C_N_O_), n);
      }
      values.set(t.physical, m);
    }

    data.tables[t.physical] = {
      alias: t.alias,
      filters,
      max_recno: Number(maxr),
      rows: rows.map((r) => [Number(r.r), r.c, String(r.d ?? '').trim()]),
    };
    summary.push({ tabela: t.physical, linhas_no_escopo: rows.length, max_recno: Number(maxr), valores_capturados: capture_values });
  }

  fs.writeFileSync(fileOf(label), JSON.stringify(data), 'utf8');
  if (capture_values) capturedValues.set(label, values);
  else capturedValues.delete(label);
  return { checkpoint: label, criado_em: data.created_at, tabelas: summary };
}

function loadCheckpoint(label) {
  label = validLabel(label);
  if (!fs.existsSync(fileOf(label))) throw new UserError(`Checkpoint "${label}" não existe. Use checkpoint_list.`);
  return JSON.parse(fs.readFileSync(fileOf(label), 'utf8'));
}

async function fetchRows(meta, recnos) {
  if (!recnos.length) return new Map();
  const params = new Params();
  const recCol = meta.colMap.get('R_E_C_N_O_');
  const list = recnos.map((r) => params.add(r, recCol)).join(', ');
  const rows = await runQuery(`SELECT * FROM ${fullName(meta.physical)} WHERE ${q('R_E_C_N_O_')} IN (${list})`, params.list);
  return new Map(rows.map((r) => [Number(r.R_E_C_N_O_), r]));
}

export async function diffCheckpoint({ label, limit = 50, omit_empty = true }) {
  const cp = loadCheckpoint(label);
  const captured = capturedValues.get(cp.label);
  const lim = Math.min(Math.max(1, limit), config.maxRows);
  const result = { checkpoint: cp.label, criado_em: cp.created_at, comparado_em: new Date().toISOString(), tabelas: [] };

  for (const [physical, snap] of Object.entries(cp.tables)) {
    const t = await resolveTable(physical);
    const meta = await getTableMeta(t.physical);
    const { rows } = await snapshotQuery(meta, snap.filters);

    const before = new Map(snap.rows.map(([r, c, d]) => [r, { c, d }]));
    const now = new Map(rows.map((r) => [Number(r.r), { c: r.c, d: String(r.d ?? '').trim() }]));

    const inc = [], exc = [], rest = [], alt = [], entrou = [], saiu = [];
    for (const [r, cur] of now) {
      const old = before.get(r);
      if (!old) {
        (r > snap.max_recno ? inc : entrou).push(r);
        continue;
      }
      if (old.d !== '*' && cur.d === '*') exc.push(r);
      else if (old.d === '*' && cur.d !== '*') rest.push(r);
      else if (old.c !== cur.c) alt.push(r);
    }
    for (const r of before.keys()) if (!now.has(r)) saiu.push(r);

    const sortDesc = (a) => a.sort((x, y) => y - x);
    [inc, exc, rest, alt, entrou].forEach(sortDesc);

    const pick = [...inc.slice(0, lim), ...exc.slice(0, lim), ...rest.slice(0, lim), ...alt.slice(0, lim), ...entrou.slice(0, lim)];
    const current = await fetchRows(meta, pick);
    const valuesBefore = captured?.get(t.physical);

    const show = (list) => list.slice(0, lim).map((r) => (current.has(r) ? formatRow(current.get(r), { omitEmpty: omit_empty }) : { R_E_C_N_O_: r }));

    const showChanges = (list) =>
      list.slice(0, lim).map((r) => {
        const cur = current.get(r);
        const old = valuesBefore?.get(r);
        if (!cur) return { R_E_C_N_O_: r };
        if (!old) return { ...formatRow(cur, { omitEmpty: omit_empty }), _obs: 'valores anteriores não capturados (use capture_values=true)' };
        const campos = {};
        for (const [k, v] of Object.entries(cur)) {
          const nv = normalizeValue(v);
          if (JSON.stringify(nv) !== JSON.stringify(old[k])) campos[k] = { antes: maskValue(k, old[k]), depois: maskValue(k, nv) };
        }
        return { R_E_C_N_O_: r, campos_alterados: campos };
      });

    result.tabelas.push({
      tabela: t.physical,
      filtros: snap.filters,
      totais: {
        incluidos: inc.length,
        excluidos_logicamente: exc.length,
        restaurados: rest.length,
        alterados: alt.length,
        entraram_no_escopo: entrou.length,
        removidos_fisicamente_ou_sairam_do_escopo: saiu.length,
      },
      incluidos: show(inc),
      excluidos_logicamente: valuesBefore ? showChanges(exc) : show(exc),
      restaurados: show(rest),
      alterados: showChanges(alt),
      entraram_no_escopo: show(entrou),
      removidos_fisicamente_ou_sairam_do_escopo: saiu.slice(0, lim),
    });
  }
  result.observacao =
    'Alterações são detectadas por BINARY_CHECKSUM(*), que ignora colunas text/ntext/image/xml (alguns memos) e pode, raramente, colidir.';
  return result;
}

export function listCheckpoints() {
  if (!fs.existsSync(dir)) return [];
  return fs
    .readdirSync(dir)
    .filter((f) => f.endsWith('.json'))
    .map((f) => {
      try {
        const d = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8'));
        return {
          checkpoint: d.label,
          criado_em: d.created_at,
          database: d.database,
          tabelas: Object.keys(d.tables),
          valores_em_memoria: capturedValues.has(d.label),
        };
      } catch {
        return { checkpoint: f.replace(/\.json$/, ''), erro: 'arquivo ilegível' };
      }
    });
}

export function deleteCheckpoint(label) {
  label = validLabel(label);
  if (!fs.existsSync(fileOf(label))) throw new UserError(`Checkpoint "${label}" não existe.`);
  fs.unlinkSync(fileOf(label));
  capturedValues.delete(label);
  return { removido: label };
}

export { sql };
