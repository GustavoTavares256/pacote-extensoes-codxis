/*
 * CodXis PDV — armazenamento local da venda em andamento
 * -------------------------------------------------------
 * Camada fina sobre chrome.storage.local com:
 *   - gravações em fila (nunca fora de ordem);
 *   - novas tentativas em caso de falha;
 *   - validação do formato ao ler (registro corrompido não é restaurado,
 *     mas também NÃO é apagado: fica guardado para conferência);
 *   - detecção de extensão recarregada/atualizada ("context invalidated").
 */
(function () {
  'use strict';

  if (globalThis.CxStorage) return;

  const PREFIXO = 'cxpdv:v1:venda:';
  const VERSAO = 1;

  let fila = Promise.resolve();
  let disponivel = true;

  function extensaoAtiva() {
    try { return !!(chrome && chrome.runtime && chrome.runtime.id && chrome.storage && chrome.storage.local); }
    catch (e) { return false; }
  }

  async function comTentativas(fn, tentativas = 3) {
    let ultimoErro;
    for (let i = 0; i < tentativas; i++) {
      if (!extensaoAtiva()) { disponivel = false; throw new Error('Extensão recarregada: atualize a página.'); }
      try { return await fn(); } catch (e) {
        ultimoErro = e;
        await new Promise((r) => setTimeout(r, 150 * (i + 1)));
      }
    }
    disponivel = false;
    throw ultimoErro;
  }

  function registroValido(r) {
    if (!r || typeof r !== 'object' || r.versao !== VERSAO || !Array.isArray(r.itens)) return false;
    return r.itens.every((it) => it && typeof it.codigo === 'string' && it.codigo !== ''
      && Number.isFinite(it.quantidade) && it.quantidade > 0
      && Number.isFinite(it.desconto || 0) && Number.isFinite(it.acrescimo || 0));
  }

  globalThis.CxStorage = {
    VERSAO,

    get disponivel() { return disponivel && extensaoAtiva(); },

    /** Lê a venda salva. Retorna { registro, invalido }. */
    async ler(chave) {
      const k = PREFIXO + chave;
      const dados = await comTentativas(() => chrome.storage.local.get(k));
      const registro = dados ? dados[k] : null;
      if (!registro) return { registro: null, invalido: false };
      if (!registroValido(registro)) return { registro: null, invalido: true };
      disponivel = true;
      return { registro, invalido: false };
    },

    /** Grava (em fila) a venda. */
    gravar(chave, registro) {
      const k = PREFIXO + chave;
      const valor = Object.assign({}, registro, { versao: VERSAO, atualizadoEm: Date.now() });
      fila = fila.catch(() => {}).then(() => comTentativas(() => chrome.storage.local.set({ [k]: valor })))
        .then(() => { disponivel = true; return valor; });
      return fila;
    },

    /** Remove (em fila) a venda — só após finalização ou carrinho esvaziado pelo operador. */
    remover(chave) {
      const k = PREFIXO + chave;
      fila = fila.catch(() => {}).then(() => comTentativas(() => chrome.storage.local.remove(k)))
        .then(() => { disponivel = true; });
      return fila;
    },

    /** Guarda uma cópia de um registro que não pôde ser lido, para conferência. */
    async arquivarInvalido(chave) {
      const k = PREFIXO + chave;
      try {
        const dados = await chrome.storage.local.get(k);
        if (dados && dados[k]) await chrome.storage.local.set({ ['cxpdv:v1:invalido:' + chave + ':' + Date.now()]: dados[k] });
      } catch (e) { /* melhor esforço */ }
    },
  };
})();
