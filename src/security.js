import { config } from './config.js';

export function isSecretColumn(name) {
  return config.secretColumnPatterns.some((r) => r.test(name));
}

export function isPiiColumn(name) {
  return config.maskPii && config.piiColumnPatterns.some((r) => r.test(name));
}

export function isTableAllowed(name) {
  if (config.deniedTablePatterns.some((r) => r.test(name))) return false;
  if (config.allowedTablePatterns.length && !config.allowedTablePatterns.some((r) => r.test(name))) return false;
  return true;
}

function partialMask(s) {
  if (s.length <= 4) return '*'.repeat(s.length);
  return s.slice(0, 2) + '*'.repeat(s.length - 4) + s.slice(-2);
}

/** Converte valor do driver para JSON legível (sem máscara). */
export function normalizeValue(v) {
  if (v === null || v === undefined) return null;
  if (Buffer.isBuffer(v)) {
    // Campos memo do Protheus costumam ser varbinary/image com texto em cp1252.
    v = v.toString('latin1').replace(/\0+$/, '');
  }
  if (v instanceof Date) return v.toISOString();
  if (typeof v === 'string') {
    v = v.trimEnd();
    if (v.length > config.maxTextLength) v = v.slice(0, config.maxTextLength) + `…[truncado, ${v.length} caracteres]`;
  }
  return v;
}

export function maskValue(column, v) {
  if (v === null || v === '' ) return v;
  if (isSecretColumn(column)) return '***';
  if (isPiiColumn(column)) return partialMask(String(v));
  return v;
}

const CONTROL = new Set(['R_E_C_N_O_', 'D_E_L_E_T_', 'R_E_C_D_E_L_', 'S_T_A_M_P_', 'I_N_S_D_T_']);

/**
 * Formata uma linha para saída: normaliza, mascara e (opcionalmente) omite campos vazios.
 * Acrescenta _situacao com base em D_E_L_E_T_.
 */
export function formatRow(row, { omitEmpty = true } = {}) {
  const out = {};
  if ('D_E_L_E_T_' in row) {
    out._situacao = String(row.D_E_L_E_T_ ?? '').trim() === '*' ? 'EXCLUIDO' : 'ATIVO';
  }
  for (const [k, raw] of Object.entries(row)) {
    if (k === 'D_E_L_E_T_') continue;
    let v = normalizeValue(raw);
    if (omitEmpty && !CONTROL.has(k) && (v === null || v === '')) continue;
    out[k] = maskValue(k, v);
  }
  return out;
}
