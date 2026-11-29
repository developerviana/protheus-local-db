import { sql } from './db.js';
import { UserError } from './errors.js';
import { isSecretColumn } from './security.js';

export const OPS = ['=', '<>', '>', '>=', '<', '<=', 'LIKE', 'NOT LIKE', 'IN', 'NOT IN', 'BETWEEN', 'IS EMPTY', 'IS NOT EMPTY'];

const INT_TYPES = new Set(['int', 'smallint', 'tinyint']);
const NUM_TYPES = new Set(['bigint', 'decimal', 'numeric', 'float', 'real', 'money', 'smallmoney', 'bit']);
const DATE_TYPES = new Set(['datetime', 'datetime2', 'smalldatetime', 'date', 'datetimeoffset']);
const BIN_TYPES = new Set(['varbinary', 'binary', 'image']);
const UNICODE_TYPES = new Set(['nvarchar', 'nchar', 'ntext']);

/** Escapa identificador. Os nomes sempre vêm do catálogo do SQL Server, nunca direto do usuário. */
export const q = (name) => `[${String(name).replace(/]/g, ']]')}]`;

export function isNumericCol(c) {
  return INT_TYPES.has(c.type) || NUM_TYPES.has(c.type);
}

export class Params {
  constructor() {
    this.list = [];
  }
  /** Adiciona um parâmetro com tipo compatível com a coluna (evita conversão implícita e scan). */
  add(value, column) {
    const name = 'p' + this.list.length;
    let type;
    let v = value;
    const t = column?.type;
    if (t && INT_TYPES.has(t)) {
      v = Number(value);
      if (!Number.isInteger(v)) throw new UserError(`Valor "${value}" não é inteiro para ${column.name}.`);
      type = sql.Int;
    } else if (t && NUM_TYPES.has(t)) {
      v = Number(value);
      if (!Number.isFinite(v)) throw new UserError(`Valor "${value}" não é numérico para ${column.name}.`);
      type = sql.Float;
    } else if (t && DATE_TYPES.has(t)) {
      v = new Date(value);
      if (Number.isNaN(v.getTime())) throw new UserError(`Valor "${value}" não é data/hora válida para ${column.name}.`);
      type = sql.DateTime2;
    } else if (t && UNICODE_TYPES.has(t)) {
      v = String(value);
      type = sql.NVarChar(4000);
    } else {
      v = String(value);
      type = sql.VarChar(8000);
    }
    this.list.push({ name, type, value: v });
    return '@' + name;
  }
  raw(value, type) {
    const name = 'p' + this.list.length;
    this.list.push({ name, type, value });
    return '@' + name;
  }
}

export function getColumn(meta, name, { forFilter = false } = {}) {
  const n = String(name ?? '').trim().toUpperCase();
  if (!/^[A-Z0-9_]{1,128}$/.test(n)) throw new UserError(`Nome de coluna inválido: "${name}".`);
  const c = meta.colMap.get(n);
  if (!c) throw new UserError(`Coluna ${n} não existe em ${meta.physical}. Use describe_table para ver as colunas.`);
  if (forFilter && isSecretColumn(c.name)) {
    throw new UserError(`Coluna ${c.name} é sensível e não pode ser usada em filtros ou ordenação.`);
  }
  return c;
}

function scalar(f) {
  if (Array.isArray(f.value) || f.value === undefined || f.value === null) {
    throw new UserError(`Operador ${f.op} em ${f.column} exige um único valor.`);
  }
  return f.value;
}

/** Monta as condições WHERE a partir de filtros estruturados. */
export function buildConditions(meta, filters = [], status = 'active', params) {
  const conds = [];
  if (meta.hasDeleted) {
    if (status === 'active') conds.push(`${q('D_E_L_E_T_')} <> '*'`);
    else if (status === 'deleted') conds.push(`${q('D_E_L_E_T_')} = '*'`);
  } else if (status === 'deleted') {
    throw new UserError(`${meta.physical} não tem D_E_L_E_T_; não há exclusão lógica para filtrar.`);
  }

  for (const f of filters) {
    const c = getColumn(meta, f.column, { forFilter: true });
    const C = q(c.name);
    switch (f.op) {
      case '=':
      case '<>':
      case '>':
      case '>=':
      case '<':
      case '<=':
        conds.push(`${C} ${f.op} ${params.add(scalar(f), c)}`);
        break;
      case 'LIKE':
      case 'NOT LIKE':
        conds.push(`${C} ${f.op} ${params.add(String(scalar(f)), { type: 'varchar', name: c.name })}`);
        break;
      case 'IN':
      case 'NOT IN': {
        const vals = Array.isArray(f.value) ? f.value : [f.value];
        if (!vals.length || vals.length > 200) throw new UserError(`${f.op} em ${c.name} aceita de 1 a 200 valores.`);
        conds.push(`${C} ${f.op} (${vals.map((v) => params.add(v, c)).join(', ')})`);
        break;
      }
      case 'BETWEEN': {
        if (!Array.isArray(f.value) || f.value.length !== 2) throw new UserError(`BETWEEN em ${c.name} exige [inicio, fim].`);
        conds.push(`${C} BETWEEN ${params.add(f.value[0], c)} AND ${params.add(f.value[1], c)}`);
        break;
      }
      case 'IS EMPTY':
      case 'IS NOT EMPTY': {
        let empty;
        if (isNumericCol(c)) empty = `(${C} IS NULL OR ${C} = 0)`;
        else if (BIN_TYPES.has(c.type) || c.type === 'text' || c.type === 'ntext') empty = `(${C} IS NULL OR DATALENGTH(${C}) = 0)`;
        else empty = `(${C} IS NULL OR ${C} = '')`;
        conds.push(f.op === 'IS EMPTY' ? empty : `NOT ${empty}`);
        break;
      }
      default:
        throw new UserError(`Operador não suportado: ${f.op}`);
    }
  }
  return conds;
}

/** Lista de colunas do SELECT. Colunas de controle do Protheus são sempre incluídas. */
export function buildSelectList(meta, columns) {
  if (!columns || !columns.length) return '*';
  const set = new Set();
  for (const name of ['R_E_C_N_O_', 'D_E_L_E_T_', 'R_E_C_D_E_L_', 'S_T_A_M_P_', 'I_N_S_D_T_']) {
    if (meta.colMap.has(name)) set.add(meta.colMap.get(name).name);
  }
  for (const name of columns) set.add(getColumn(meta, name).name);
  return [...set].map(q).join(', ');
}

export function buildOrder(meta, orderBy, dir) {
  const d = String(dir || 'DESC').toUpperCase() === 'ASC' ? 'ASC' : 'DESC';
  if (orderBy && orderBy.length) {
    return orderBy.map((n) => `${q(getColumn(meta, n, { forFilter: true }).name)} ${d}`).join(', ');
  }
  if (meta.hasRecno) return `${q('R_E_C_N_O_')} ${d}`;
  return '(SELECT NULL)';
}
