/*
 * CodXis PDV — inicialização (mundo isolado)
 * Liga as abas (CxNav) e a persistência (CxCart) uma única vez por página.
 */
(function () {
  'use strict';

  if (window.__cxpdvConteudo) return;
  window.__cxpdvConteudo = true;

  function telaPronta() {
    const split = document.querySelector('#formNFCe > .split');
    return !!(split && document.querySelector('#formNFCe [id$="tableProdutosNovoLayout_data"]'));
  }

  function aguardarTela(limiteMs = 15000) {
    return new Promise((resolve) => {
      if (telaPronta()) { resolve(true); return; }
      const fim = Date.now() + limiteMs;
      const obs = new MutationObserver(() => {
        if (telaPronta()) { obs.disconnect(); resolve(true); }
        else if (Date.now() > fim) { obs.disconnect(); resolve(false); }
      });
      obs.observe(document.documentElement, { childList: true, subtree: true });
      setTimeout(() => { obs.disconnect(); resolve(telaPronta()); }, limiteMs);
    });
  }

  async function iniciar() {
    if (!(await aguardarTela())) {
      console.info('[CodXis PDV] Frente de Caixa não reconhecida nesta página; extensão inativa.');
      return;
    }
    if (!CxNav.iniciar()) return;

    let anterior = 0;
    document.addEventListener('cxpdv:ajax', (ev) => {
      let info; try { info = JSON.parse(ev.detail); } catch (e) { return; }
      CxNav.garantir();
      CxCart.aoAjax(info);
      // Venda cancelada/zerada pelo operador: volta para a aba Produtos.
      if (CxCart.fase === 'ativo') {
        const itens = (CxCart.lerCarrinho() || []).length;
        if (anterior > 0 && itens === 0) CxNav.ativar('produtos', { foco: true });
        anterior = itens;
      }
      CxNav.atualizarAtalhos();
    });

    await CxCart.iniciar(CxNav);
    anterior = (CxCart.lerCarrinho() || []).length;
  }

  iniciar().catch((e) => console.warn('[CodXis PDV] Falha ao iniciar:', e));
})();
