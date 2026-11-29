// Verifica a montagem de SQL dos filtros sem precisar de banco.
import assert from 'node:assert/strict';
import { buildConditions, buildOrder, buildSelectList, Params } from '../src/query.js';

const cols = [
  { name: 'C5_FILIAL', type: 'varchar' },
  { name: 'C5_NUM', type: 'varchar' },
  { name: 'C5_EMISSAO', type: 'varchar' },
  { name: 'C5_XSENHA', type: 'varchar' },
  { name: 'C5_VALOR', type: 'float' },
  { name: 'D_E_L_E_T_', type: 'varchar' },
  { name: 'R_E_C_N_O_', type: 'int' },
  { name: 'R_E_C_D_E_L_', type: 'int' },
];
const meta = { physical: 'SC5T10', colMap: new Map(cols.map((c) => [c.name, c])), hasDeleted: true, hasRecno: true };

const p = new Params();
const conds = buildConditions(
  meta,
  [
    { column: 'c5_filial', op: '=', value: '01' },
    { column: 'C5_NUM', op: 'IN', value: ['000001', '000002'] },
    { column: 'C5_EMISSAO', op: 'BETWEEN', value: ['20240101', '20241231'] },
    { column: 'C5_VALOR', op: '>', value: '10.5' },
    { column: 'C5_NUM', op: 'IS NOT EMPTY' },
  ],
  'active',
  p
);
console.log(conds.join('\n AND '));
assert.equal(conds[0], "[D_E_L_E_T_] <> '*'");
assert.equal(conds[1], '[C5_FILIAL] = @p0');
assert.equal(conds[2], '[C5_NUM] IN (@p1, @p2)');
assert.equal(conds[3], '[C5_EMISSAO] BETWEEN @p3 AND @p4');
assert.equal(conds[4], '[C5_VALOR] > @p5');
assert.equal(p.list[5].value, 10.5);
assert.equal(conds[5], "NOT ([C5_NUM] IS NULL OR [C5_NUM] = '')");

assert.throws(() => buildConditions(meta, [{ column: 'C5_XSENHA', op: '=', value: 'x' }], 'all', new Params()), /sensível/);
assert.throws(() => buildConditions(meta, [{ column: "C5_NUM]; DROP TABLE X--", op: '=', value: 'x' }], 'all', new Params()), /inválido/);
assert.throws(() => buildConditions(meta, [{ column: 'C5_NAOEXISTE', op: '=', value: 'x' }], 'all', new Params()), /não existe/);
assert.throws(() => buildConditions(meta, [{ column: 'C5_VALOR', op: '=', value: 'abc' }], 'all', new Params()), /numérico/);

assert.equal(buildConditions(meta, [], 'deleted', new Params())[0], "[D_E_L_E_T_] = '*'");
assert.equal(buildSelectList(meta, ['C5_NUM']), '[R_E_C_N_O_], [D_E_L_E_T_], [R_E_C_D_E_L_], [C5_NUM]');
assert.equal(buildOrder(meta), '[R_E_C_N_O_] DESC');
console.log('OK query-build');
