import fs from 'node:fs';
import path from 'node:path';
import { config } from './config.js';

const auditFile = path.join(config.dataDir, 'audit.log');

/**
 * Registra o uso das ferramentas em JSON Lines.
 * Grava tabela, colunas e operadores de filtro, quantidade de linhas e duração.
 * Nunca grava valores de filtro nem dados retornados.
 */
export function audit(entry) {
  try {
    fs.mkdirSync(config.dataDir, { recursive: true });
    fs.appendFileSync(auditFile, JSON.stringify({ ts: new Date().toISOString(), ...entry }) + '\n', 'utf8');
  } catch (e) {
    console.error('[audit] falha ao gravar log:', e.message);
  }
}

export function describeFilters(filters) {
  return (filters || []).map((f) => `${String(f.column).toUpperCase()} ${f.op}`);
}

export const AUDIT_FILE = auditFile;
