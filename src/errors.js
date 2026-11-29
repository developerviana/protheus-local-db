/** Erro de uso (entrada inválida, política de segurança). A mensagem é segura para devolver ao cliente. */
export class UserError extends Error {
  constructor(message) {
    super(message);
    this.name = 'UserError';
  }
}
