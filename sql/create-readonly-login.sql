/*
  Cria um login SQL somente leitura para o MCP protheus-local-db.

  Como executar (SSMS, conectado como administrador, ex.: sa):
    1. Selecione o banco do Protheus na lista de bancos do SSMS (ou rode USE [<seu banco>]).
       O script usa o banco atual (DB_NAME()) e recusa master, model, msdb e tempdb.
    2. Troque TROQUE_POR_UMA_SENHA_FORTE pela senha do login.
       A política de senha do Windows/domínio vale para o login (CHECK_POLICY = ON).
       Veja o tamanho mínimo com "net accounts". Recomendado: 16+ caracteres com
       maiúsculas, minúsculas, números e símbolos. Guarde a senha só no .env do MCP.
    3. Execute. No final deve aparecer: mcp_protheus_reader | db_datareader

  O script pode ser executado de novo sem erro.
  Se alguma etapa falhar, as seguintes não são executadas (SET NOEXEC ON).
*/
SET NOEXEC OFF;
GO
IF DB_NAME() IN (N'master', N'model', N'msdb', N'tempdb')
BEGIN
    RAISERROR(N'O banco atual é de sistema. Selecione o banco do Protheus antes de executar. Nada foi executado.', 16, 1);
    SET NOEXEC ON;
END
GO

IF NOT EXISTS (SELECT 1 FROM sys.server_principals WHERE name = N'mcp_protheus_reader')
BEGIN
    DECLARE @senha nvarchar(128) = N'TROQUE_POR_UMA_SENHA_FORTE';
    DECLARE @cmd nvarchar(max) =
        N'CREATE LOGIN [mcp_protheus_reader] WITH PASSWORD = N''' + REPLACE(@senha, N'''', N'''''') + N''', ' +
        N'CHECK_POLICY = ON, CHECK_EXPIRATION = OFF, DEFAULT_DATABASE = ' + QUOTENAME(DB_NAME()) + N';';
    EXEC sys.sp_executesql @cmd;
END
GO
IF NOT EXISTS (SELECT 1 FROM sys.server_principals WHERE name = N'mcp_protheus_reader')
BEGIN
    RAISERROR(N'Login mcp_protheus_reader não foi criado (veja o erro acima, geralmente a senha). Nada mais foi executado.', 16, 1);
    SET NOEXEC ON;
END
GO

IF NOT EXISTS (SELECT 1 FROM sys.database_principals WHERE name = N'mcp_protheus_reader')
    CREATE USER [mcp_protheus_reader] FOR LOGIN [mcp_protheus_reader];
GO

-- Só leitura
ALTER ROLE [db_datareader] ADD MEMBER [mcp_protheus_reader];

-- Nega explicitamente escrita, DDL e execução no banco atual
-- (não negar CONTROL: isso negaria também o SELECT)
DENY INSERT, UPDATE, DELETE, ALTER, EXECUTE, REFERENCES TO [mcp_protheus_reader];
DENY CREATE TABLE, CREATE VIEW, CREATE PROCEDURE, CREATE FUNCTION TO [mcp_protheus_reader];
GO

-- Nega leitura das tabelas de usuários/senhas do Protheus (defesa em profundidade)
DECLARE @sql nvarchar(max) = N'';
SELECT @sql += N'DENY SELECT ON ' + QUOTENAME(s.name) + N'.' + QUOTENAME(t.name) + N' TO [mcp_protheus_reader];' + CHAR(10)
  FROM sys.tables t JOIN sys.schemas s ON s.schema_id = t.schema_id
 WHERE t.name LIKE N'SYS[_]USR%' OR t.name LIKE N'MPUSR%' OR t.name LIKE N'SYS[_]SECURITY%' OR t.name LIKE N'SYS[_]GRP%';
IF @sql <> N'' EXEC sys.sp_executesql @sql;
GO

-- Conferência: deve listar apenas db_datareader
SELECT DB_NAME() AS banco, u.name AS usuario, r.name AS role_name
  FROM sys.database_role_members m
  JOIN sys.database_principals r ON r.principal_id = m.role_principal_id
  JOIN sys.database_principals u ON u.principal_id = m.member_principal_id
 WHERE u.name = N'mcp_protheus_reader';
GO
SET NOEXEC OFF;
GO
