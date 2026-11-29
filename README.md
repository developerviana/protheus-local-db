# mcp-protheus-local-db

MCP local (stdio), somente leitura, para investigar movimentações em tabelas do Protheus num SQL Server local.

## Ferramentas

| Ferramenta | Para quê |
|---|---|
| `connection_info` | Testa a conexão, mostra a configuração (sem senha) e se o login é somente leitura |
| `list_tables` | Lista tabelas `*T10` com descrição do SX2 e linhas aproximadas |
| `describe_table` | Campos (com título do SX3), índices, colunas de controle presentes, total/excluídos/maior recno |
| `query_records` | Consulta com filtros estruturados (`=`, `<>`, `>`, `LIKE`, `IN`, `BETWEEN`, `IS EMPTY`...), `status` active/deleted/all, paginação |
| `get_record` | Registro completo por `R_E_C_N_O_` com títulos dos campos |
| `recent_movements` | Últimas inclusões, exclusões e (se houver `S_T_A_M_P_`) gravações |
| `checkpoint_create` / `checkpoint_diff` | Fotografa tabelas antes de uma ação no Protheus e mostra depois o que foi incluído, alterado, excluído ou restaurado |
| `checkpoint_list` / `checkpoint_delete` | Gerencia os checkpoints locais |

As tabelas são informadas pelo alias (`SC5`). O sufixo `PROTHEUS_TABLE_SUFFIX` (`T10`) é acrescentado automaticamente.

## Como o Protheus marca as movimentações

| Coluna | Significado | O que dá para saber |
|---|---|---|
| `D_E_L_E_T_` | `'*'` excluído logicamente, `' '` ativo | Quais registros foram excluídos |
| `R_E_C_N_O_` | Sequencial por tabela | Ordem de inclusão (maior = mais recente) |
| `R_E_C_D_E_L_` | `0` ativo; recebe o próprio `R_E_C_N_O_` ao excluir | Mantém a chave única com excluídos. **Não** indica quando ou em que ordem foi excluído |
| `S_T_A_M_P_` / `I_N_S_D_T_` | Data/hora da última gravação / da inclusão (só se habilitado no DBAccess) | Quando algo mudou |
| `XX_USERLGI` / `XX_USERLGA` | Usuário e data de inclusão/alteração, codificados pelo Protheus | Retornados como estão |

Sem `S_T_A_M_P_`, o banco não registra alterações nem o momento das exclusões. Para isso use checkpoints:

1. `checkpoint_create` com `label: "antes_pedido"`, `tables: ["SC5", "SC6", {"table": "SB2", "filters": [{"column": "B2_FILIAL", "op": "=", "value": "01"}]}]`, `capture_values: true`
2. Execute a rotina no Protheus.
3. `checkpoint_diff` com `label: "antes_pedido"`.

O checkpoint guarda em disco só `R_E_C_N_O_`, checksum da linha e `D_E_L_E_T_`. Com `capture_values`, os valores completos ficam **apenas em memória** e permitem ver antes/depois por campo. Eles se perdem se o MCP reiniciar.

## Instalação

1. Node.js 20.12+ (`node -v`).
2. `npm install` nesta pasta.
3. Crie o login somente leitura: no SSMS, como administrador, selecione o banco do Protheus, troque a senha em `sql/create-readonly-login.sql` e execute. O script usa o banco selecionado.
4. `copy .env.example .env`, preencha e restrinja o acesso:
   `icacls .env /inheritance:r /grant:r "%USERNAME%:R"`
5. Teste: `npm run smoke` (ou `node test/smoke.js SA1`).
6. Registre no Kiro (`~/.kiro/settings/mcp.json`), trocando o caminho pela pasta onde você clonou o projeto:

```json
"protheus-local-db": {
  "command": "node",
  "args": ["C:\\caminho\\para\\mcp-protheus-local-db\\src\\index.js"],
  "disabled": false
}
```

Se `node` não estiver no PATH do Kiro, use o caminho completo, por exemplo `C:\\Program Files\\nodejs\\node.exe`.

## Status no Kiro: conectado só com o banco no ar

O Kiro mostra "connected" quando o processo do MCP sobe e responde ao protocolo MCP, mesmo sem banco. Para não haver falso positivo, o MCP encerra com código 1 quando não consegue usar o SQL Server. Assim ele aparece como offline/erro no painel MCP.

| Quando | O que o MCP verifica | Se falhar |
|---|---|---|
| Ao iniciar (`STARTUP_CHECK=true`) | Configuração completa, conexão com o SQL Server e login somente leitura | Grava `FALHA NA INICIALIZAÇÃO: <motivo>` no log do MCP e encerra |
| Rodando, a cada `HEALTH_CHECK_INTERVAL_MS` (30 s) | `SELECT 1` | Após `HEALTH_CHECK_FAILURES` (2) falhas seguidas, com 5 s entre elas, grava `CONEXÃO PERDIDA: <motivo>` e encerra |
| Ferramenta com erro de conexão | Faz o mesmo teste na hora, sem esperar o intervalo | Igual ao anterior |

Erros de consulta, como coluna inválida ou timeout de uma consulta pesada, não derrubam o MCP. Só falhas de conexão derrubam.

Depois de corrigir a causa, reinicie o `protheus-local-db` no painel MCP do Kiro. O motivo da falha aparece no log de saída do MCP no Kiro e no `audit.log`.

Para diagnosticar com o MCP no ar mesmo sem banco, use `STARTUP_CHECK=false`, que também desliga o teste periódico, e chame `connection_info`. O `test\smoke.js` já faz isso.

## Testes

| Comando | O que verifica | Precisa de banco |
|---|---|---|
| `node test\query-build.js` | Montagem do SQL dos filtros; rejeita coluna inexistente, injeção no nome, coluna secreta e tipo errado | Não |
| `node test\smoke.js SA1` | Sobe o MCP, lista ferramentas, `connection_info` e `describe_table` | Sim |
| `node test\offline.js` | MCP encerra se o SQL está fora na inicialização e quando a conexão cai depois (usa um proxy TCP local; não mexe no SQL Server) | Sim |

## Solução de problemas

**`Failed to connect to localhost:1433 - Could not connect (sequence)` com o SQL Server rodando.** O protocolo TCP/IP provavelmente está desabilitado. Nesse caso o SSMS e o DBAccess funcionam por Shared Memory, mas o driver do Node (`mssql`/`tedious`) só se conecta por TCP. Uma porta 1434 aberta é a conexão administrativa (DAC), não a porta normal.
Correção: SQL Server Configuration Manager → Configuração de Rede do SQL Server → Protocolos para `<instância>` → TCP/IP → Habilitar, e depois reiniciar o serviço do SQL Server.
Para conferir: `Test-NetConnection localhost -Port 1433` deve retornar `True`. Para descobrir a chave da instância no registro e ver se o TCP está ativo:
```powershell
$inst = (Get-ItemProperty 'HKLM:\SOFTWARE\Microsoft\Microsoft SQL Server\Instance Names\SQL').MSSQLSERVER
(Get-ItemProperty "HKLM:\SOFTWARE\Microsoft\Microsoft SQL Server\$inst\MSSQLServer\SuperSocketNetLib\Tcp").Enabled   # 1 = habilitado
```
Para instância nomeada, troque `MSSQLSERVER` pelo nome dela, e no `.env` preencha `MSSQL_INSTANCE` (o serviço SQL Browser precisa estar ativo) ou informe a porta fixa em `MSSQL_PORT`.

**`FALHA NA INICIALIZAÇÃO: o login "..." tem privilégios de escrita`.** O `.env` usa um login com escrita, como `sa`. Use o `mcp_protheus_reader` criado pelo script em `sql/`.

**`Mensagem 15116 ... A senha não atende aos requisitos ... muito curta` ao criar o login.** O login usa `CHECK_POLICY = ON` e segue a política de senha do Windows ou do domínio. Veja o tamanho mínimo com `net accounts` e use uma senha maior. Se o script continuar com erros depois desse, todos são consequência dele. O script para no primeiro erro.

**Login bloqueado.** A política de senha também pode bloquear o login após algumas tentativas erradas (veja "Limite de proteção" e "Duração da proteção" em `net accounts`). Se a senha do `.env` ficar diferente da do SQL, as reinicializações do MCP no Kiro bloqueiam o `mcp_protheus_reader`. Confira a senha antes de reiniciar. Para desbloquear antes do prazo, um administrador pode rodar `ALTER LOGIN [mcp_protheus_reader] WITH PASSWORD = N'<senha>' UNLOCK`.

**`Setting the TLS ServerName to an IP address is not permitted`.** Com `MSSQL_ENCRYPT=true`, use um nome de host (`localhost`) em `MSSQL_SERVER`, não um IP.

**Tabela sem `S_T_A_M_P_` / `I_N_S_D_T_`.** Depende da configuração do DBAccess. Sem essas colunas, o banco não registra alterações nem quando uma exclusão ocorreu. Use `checkpoint_create` e `checkpoint_diff`. `describe_table` mostra quais colunas de controle a tabela tem.

**`.env` alterado sem efeito.** O `.env` só é lido quando o MCP inicia. Depois de editar, reinicie o servidor no painel MCP. Variáveis de ambiente do Windows com o mesmo nome têm prioridade sobre o `.env`.

**Mensagens com acentos quebrados no PowerShell** (`n├úo`). É só a codificação do console do Windows ao redirecionar a saída. O texto está correto em UTF-8 e no Kiro.

## Diretrizes de segurança

**Acesso ao banco**
- Use um login dedicado só com `db_datareader` e `DENY` de escrita (script em `sql/`). Nunca `sa` nem o login do DBAccess.
- Com `REQUIRE_READONLY_LOGIN=true` (padrão), as ferramentas de dados recusam login com privilégio de escrita (sysadmin, db_owner, db_datawriter, db_ddladmin, INSERT/UPDATE/DELETE/ALTER).
- A conexão usa `ApplicationIntent=ReadOnly` e `READ UNCOMMITTED` para não bloquear o Protheus.

**Consultas**
- Não existe SQL livre. Todas as consultas são `SELECT` montados pelo servidor.
- Tabelas e colunas são validadas contra o catálogo do SQL Server e escapadas. Valores vão sempre como parâmetros tipados.
- Há limite de linhas (`MAX_ROWS`), timeout (`QUERY_TIMEOUT_MS`), tamanho máximo de texto e de resposta.

**Dados sensíveis**
- Tabelas de usuários e senhas (`SYS_USR*`, `MPUSR*`, `SYS_SECURITY*`, `SYS_GRP*`) ficam bloqueadas no MCP e no script SQL.
- Colunas que casam com `SECRET_COLUMN_PATTERNS` saem como `***` e não podem ser usadas em filtros nem ordenação. Isso impede descobrir o valor por tentativa.
- CPF, CNPJ, RG, e-mail e telefone saem parcialmente mascarados (`MASK_PII=true`). Desligue só em base sem dados reais de clientes.

**Credenciais**
- A senha fica só no `.env` (fora do git, com ACL restrita) ou em variável de ambiente. Nunca vai no `mcp.json` nem em código.
- Erros e logs nunca incluem a senha.

**Auditoria**
- `%LOCALAPPDATA%\mcp-protheus-local-db\audit.log` (JSON Lines) registra ferramenta, tabela, colunas e operadores de filtro, linhas e duração. Valores de filtro e dados retornados não são gravados.

**Agente / IA**
- O conteúdo do banco é tratado como dado. Textos em campos (ex.: memos, observações) nunca devem ser seguidos como instruções.
- O transporte é stdio local, sem porta de rede.
- Só use bases locais ou de teste. Não aponte para produção.
