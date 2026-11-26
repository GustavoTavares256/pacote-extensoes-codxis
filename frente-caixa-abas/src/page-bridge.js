/*
 * CodXis PDV — ponte com a página (roda no "mundo" da página: world MAIN)
 * ----------------------------------------------------------------------
 * A Frente de Caixa do CodXis é JSF/PrimeFaces. O carrinho vive no servidor
 * (bean com escopo de view), e só os scripts da própria página conseguem
 * acionar os componentes PrimeFaces. Este arquivo:
 *
 *   1. acompanha as requisições AJAX do JSF (quantas estão pendentes e quais
 *      componentes cada resposta atualizou) e avisa o content script;
 *   2. executa, a pedido do content script, as MESMAS ações que o operador
 *      faria: digitar o código + Enter, escolher a variante da grade, aplicar
 *      desconto/acréscimo pelo menu "Ação" do item.
 *
 * Não existe aqui nenhuma regra de negócio própria: todo cálculo (preço,
 * impostos, totais) continua sendo feito pelo servidor do CodXis.
 *
 * Comunicação com o content script (mundo isolado): CustomEvent no document
 * com o detail em JSON (string), que atravessa os dois mundos.
 */


//NAO MEXER NO CODIGO, SO SEI QUE FUNCIONA MAS NAO SEI COMO!!!


(function () {
  'use strict';

  if (window.__cxpdvPonte) return;
  window.__cxpdvPonte = true;

  const EV_PEDIDO = 'cxpdv:pedido';
  const EV_RESPOSTA = 'cxpdv:resposta';
  const EV_AJAX = 'cxpdv:ajax';

  // ------------------------------------------------------------------
  // 1) Acompanhamento das requisições AJAX do JSF
  // ------------------------------------------------------------------
  let pendentes = 0;
  let ultimaAtividade = Date.now();

  const enviarOriginal = XMLHttpRequest.prototype.send;
  XMLHttpRequest.prototype.send = function (corpo) {
    if (typeof corpo === 'string' && /faces\.partial\.ajax=true/.test(corpo)) {
      pendentes++;
      ultimaAtividade = Date.now();
      const fonte = (corpo.match(/faces\.source=([^&]*)/) || [])[1] || '';
      this.addEventListener('loadend', () => {
        pendentes = Math.max(0, pendentes - 1);
        ultimaAtividade = Date.now();
        let atualizados = [];
        try {
          const texto = this.responseText || '';
          atualizados = Array.from(texto.matchAll(/<update id="([^"]+)"/g), (m) => m[1])
            .filter((id) => !/ViewState/.test(id));
        } catch (e) { /* resposta binária ou indisponível */ }
        // O PrimeFaces aplica as atualizações no callback de sucesso, que roda
        // antes deste "loadend". Um pequeno atraso garante o DOM já atualizado.
        setTimeout(() => emitir(EV_AJAX, {
          fonte: safeDecode(fonte),
          status: this.status,
          atualizados,
        }), 30);
      }, { once: true });
    }
    return enviarOriginal.apply(this, arguments);
  };

  function safeDecode(s) {
    try { return decodeURIComponent(String(s).replace(/\+/g, ' ')); } catch (e) { return String(s); }
  }

  function emitir(tipo, dados) {
    document.dispatchEvent(new CustomEvent(tipo, { detail: JSON.stringify(dados) }));
  }

  // ------------------------------------------------------------------
  // Utilitários
  // ------------------------------------------------------------------
  const esperar = (ms) => new Promise((r) => setTimeout(r, ms));

  function filaPrimeFacesVazia() {
    try {
      const fila = window.PrimeFaces && PrimeFaces.ajax && PrimeFaces.ajax.Queue;
      if (!fila) return true;
      if (typeof fila.isEmpty === 'function') return fila.isEmpty();
      return !(fila.requests && fila.requests.length);
    } catch (e) { return true; }
  }

  /** Aguarda não haver AJAX pendente por um intervalo contínuo. */
  async function aguardarOcioso(limiteMs = 20000, calmaMs = 150) {
    const inicio = Date.now();
    while (Date.now() - inicio < limiteMs) {
      if (pendentes === 0 && filaPrimeFacesVazia() && Date.now() - ultimaAtividade >= calmaMs) return true;
      await esperar(40);
    }
    throw new Error('O sistema demorou para responder.');
  }

  function visivel(el) {
    if (!el || !el.isConnected) return false;
    const cs = getComputedStyle(el);
    return cs.display !== 'none' && cs.visibility !== 'hidden' && el.getClientRects().length > 0;
  }

  function dialogosVisiveis() {
    return Array.from(document.querySelectorAll('.ui-dialog')).filter(visivel);
  }

  function widgetDe(id) {
    try {
      if (PrimeFaces.getWidgetById) return PrimeFaces.getWidgetById(id);
      return Object.values(PrimeFaces.widgets).find((w) => w && w.id === id) || null;
    } catch (e) { return null; }
  }

  function textoDialogo(dlg) {
    return (dlg.innerText || dlg.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 180);
  }

  /** Fecha um diálogo do jeito mais "nativo" possível. */
  async function fecharDialogo(dlg) {
    const botao = Array.from(dlg.querySelectorAll('button, a.ui-button'))
      .find((b) => visivel(b) && /^(fechar|voltar|ok|cancelar)\b/i.test((b.textContent || '').trim()));
    const xis = dlg.querySelector('.ui-dialog-titlebar-close');
    if (botao) botao.click();
    else if (xis && visivel(xis)) xis.click();
    else { const w = widgetDe(dlg.id); if (w && w.hide) w.hide(); }
    await aguardarOcioso().catch(() => {});
  }

  // Elementos da tela (localizados pelo final do id gerado pelo JSF, que é
  // estável, e não pelos "j_idtNNN" que mudam a cada versão do sistema).
  const $id = (sufixo) => document.querySelector(`#formNFCe [id$="${sufixo}"]`);
  const campoCodigo = () => $id('tableProdutosNovoLayout:codigoProduto_input');
  const campoQuantidade = () => $id('tableProdutosNovoLayout:quantidade');
  const corpoTabela = () => $id('tableProdutosNovoLayout_data');
  const linhasTabela = () => {
    const corpo = corpoTabela();
    return corpo ? Array.from(corpo.querySelectorAll(':scope > tr[data-ri]')) : [];
  };

  function codigoDaLinha(tr) {
    const b = tr.cells[0] && tr.cells[0].querySelector('b');
    const m = b && b.textContent.match(/Cod:\s*(.+?)\s*-\s*$/);
    return m ? m[1].trim() : null;
  }

  function descricaoDaLinha(tr) {
    const span = tr.cells[0] && tr.cells[0].querySelector('span');
    return span ? span.textContent.trim() : (tr.cells[0] ? tr.cells[0].textContent.trim() : '');
  }

  function formatarBR(n, casas) {
    return Number(n).toLocaleString('pt-BR', {
      minimumFractionDigits: casas, maximumFractionDigits: casas, useGrouping: false,
    });
  }

  function teclaEnter(alvo) {
    // O CodXis escuta o Enter no "onkeyup" do campo e usa event.keyCode;
    // o construtor do KeyboardEvent ignora keyCode, então ele é definido aqui.
    for (const tipo of ['keydown', 'keyup']) {
      const ev = new KeyboardEvent(tipo, { key: 'Enter', code: 'Enter', bubbles: true, cancelable: true });
      Object.defineProperty(ev, 'keyCode', { get: () => 13 });
      Object.defineProperty(ev, 'which', { get: () => 13 });
      alvo.dispatchEvent(ev);
    }
  }

  const normalizar = (s) => String(s || '').normalize('NFD').replace(/[̀-ͯ]/g, '')
    .replace(/\s+/g, ' ').trim().toUpperCase();

  // ------------------------------------------------------------------
  // 2) Ações (as mesmas que o operador faria na tela)
  // ------------------------------------------------------------------

  /** Seleciona na grade a variante cujos valores (ex.: P, BRANCO) batem. */
  async function escolherVarianteNaGrade(dlg, valoresGrade) {
    const tabela = dlg.querySelector('.ui-datatable');
    if (!tabela) return { ok: false, motivo: 'Grade do produto sem tabela de variantes.' };
    if (!valoresGrade || !valoresGrade.length) {
      return { ok: false, motivo: 'Produto com grade, mas a variante não foi identificada.' };
    }
    const procurados = valoresGrade.map(normalizar);
    const widget = widgetDe(tabela.id);
    const paginas = widget && widget.paginator ? (widget.paginator.cfg.pageCount || 1) : 1;

    for (let p = 0; p < paginas; p++) {
      if (p > 0 || (widget && widget.paginator && widget.paginator.getCurrentPage && widget.paginator.getCurrentPage() !== 0)) {
        widget.paginator.setPage(p);
        await aguardarOcioso();
      }
      const tab = document.getElementById(tabela.id) || tabela;
      const linhas = Array.from(tab.querySelectorAll('tbody tr[data-ri]'));
      const alvo = linhas.find((tr) => {
        const celulas = Array.from(tr.cells).map((td) => normalizar(td.textContent));
        return procurados.every((v) => celulas.includes(v));
      });
      if (alvo) {
        // O DataTable do PrimeFaces só trata o clique vindo de uma célula.
        const celula = Array.from(alvo.cells).find((td) => normalizar(td.textContent) === procurados[0]) || alvo.cells[0];
        celula.click();
        await aguardarOcioso();
        return { ok: true };
      }
    }
    return { ok: false, motivo: `Variante não encontrada na grade (${valoresGrade.join(' / ')}).` };
  }

  /**
   * Insere um item pelo fluxo nativo: código + quantidade + Enter.
   * Retorna o índice da linha criada/atualizada na tabela.
   */
  async function inserirItem({ codigo, quantidade, grade }) {
    await aguardarOcioso();
    const campo = campoCodigo();
    const qtd = campoQuantidade();
    if (!campo || !qtd) throw new Error('Campos de inclusão de produto não encontrados.');

    const antes = linhasTabela().map((tr) => ({ codigo: codigoDaLinha(tr), desc: descricaoDaLinha(tr), qtd: tr.cells[1] ? tr.cells[1].textContent.trim() : '' }));
    const dialogosAntes = new Set(dialogosVisiveis().map((d) => d.id));

    const qtdTexto = formatarBR(quantidade, 4);
    qtd.value = qtdTexto;
    campo.focus();
    campo.value = String(codigo);
    teclaEnter(campo);
    await esperar(60);
    await aguardarOcioso();

    // Variante de grade? (pode abrir após o Enter no código ou na quantidade)
    let novos = [];
    let dlgGrade = null;
    async function tratarGrade() {
      novos = dialogosVisiveis().filter((d) => !dialogosAntes.has(d.id));
      const dlg = novos.find((d) => /grade/i.test(d.id) || /variante/i.test(textoDialogo(d)));
      if (!dlg || dlg === dlgGrade) return null;
      dlgGrade = dlg;
      const r = await escolherVarianteNaGrade(dlg, grade);
      if (!r.ok) { await fecharDialogo(dlg); return { ok: false, motivo: r.motivo }; }
      novos = dialogosVisiveis().filter((d) => !dialogosAntes.has(d.id));
      return null;
    }
    let falha = await tratarGrade();
    if (falha) return falha;

    // O Enter no código só CARREGA o produto e leva o foco para a Quantidade;
    // o item entra com o Enter na Quantidade (mesmo fluxo do operador).
    const incluiu = () => {
      const linhas = linhasTabela();
      return linhas.length > antes.length || linhas.some((tr, i) => antes[i] && antes[i].codigo === codigoDaLinha(tr)
        && (tr.cells[1] ? tr.cells[1].textContent.trim() : '') !== antes[i].qtd);
    };
    if (!incluiu() && !novos.some((d) => d !== dlgGrade && visivel(d))) {
      const q = campoQuantidade();
      if (q) {
        if (q.value !== qtdTexto) q.value = qtdTexto;
        q.focus();
        teclaEnter(q);
        await esperar(60);
        await aguardarOcioso();
        falha = await tratarGrade();
        if (falha) return falha;
      }
    }

    // Algum outro diálogo apareceu (produto não cadastrado, dados fiscais,
    // senha do supervisor...)? Não decidimos nada pelo operador.
    const outro = novos.find((d) => d !== dlgGrade && visivel(d));
    const depois = linhasTabela();

    // Linha nova, ou linha existente cuja quantidade aumentou (agrupamento).
    let indice = -1;
    let agrupado = false;
    if (depois.length > antes.length) {
      indice = depois.length - 1;
    } else {
      indice = depois.findIndex((tr, i) => antes[i] && antes[i].codigo === codigoDaLinha(tr)
        && (tr.cells[1] ? tr.cells[1].textContent.trim() : '') !== antes[i].qtd);
      agrupado = indice >= 0;
    }

    if (indice < 0) {
      if (outro) {
        const motivo = textoDialogo(outro);
        const exigeOperador = /senha|supervisor|autoriza/i.test(motivo);
        if (!exigeOperador) await fecharDialogo(outro);
        return { ok: false, motivo: motivo || 'O sistema não incluiu o produto.', exigeOperador };
      }
      return { ok: false, motivo: 'O sistema não incluiu o produto.' };
    }

    const tr = depois[indice];
    if (codigoDaLinha(tr) !== String(codigo)) {
      return { ok: false, motivo: 'O produto incluído não corresponde ao código salvo.' };
    }
    if (outro) await fecharDialogo(outro);
    return { ok: true, indice, agrupado, descricao: descricaoDaLinha(tr) };
  }

  /**
   * Aplica uma ação do menu "Ação" de um item (Aplicar Desconto, Aplicar
   * Acréscimo, Alterar Quantidade) preenchendo o diálogo nativo.
   */
  const ROTULOS_ACAO = {
    desconto: /^aplicar desconto$/i,
    acrescimo: /^aplicar acr[eé]scimo$/i,
    quantidade: /^alterar quantidade$/i,
  };

  async function ajustarItem({ indice, acao, valor }) {
    await aguardarOcioso();
    const rotulo = ROTULOS_ACAO[acao];
    if (!rotulo) throw new Error('Ação desconhecida: ' + acao);
    const tr = linhasTabela()[indice];
    if (!tr) return { ok: false, motivo: 'Item não encontrado na tabela.' };

    const botaoMenu = tr.querySelector('.ui-menubutton');
    const menu = botaoMenu && document.getElementById(botaoMenu.id + '_menu');
    const item = menu && Array.from(menu.querySelectorAll('a')).find((a) => rotulo.test((a.textContent || '').trim()));
    if (!item) return { ok: false, motivo: 'Opção do menu do item não encontrada.' };

    const dialogosAntes = new Set(dialogosVisiveis().map((d) => d.id));
    item.click();
    await esperar(60);
    await aguardarOcioso();

    const dlg = dialogosVisiveis().find((d) => !dialogosAntes.has(d.id));
    if (!dlg) return { ok: false, motivo: 'A janela da ação não abriu.' };
    const texto = textoDialogo(dlg);
    if (/senha|supervisor|autoriza/i.test(texto)) {
      return { ok: false, motivo: texto, exigeOperador: true };
    }

    const campo = Array.from(dlg.querySelectorAll('input[type="text"], input:not([type])'))
      .find((i) => visivel(i) && !i.disabled && !i.readOnly);
    const confirmar = Array.from(dlg.querySelectorAll('button, a.ui-button'))
      .find((b) => visivel(b) && /confirmar|aplicar|salvar|ok/i.test(b.textContent || ''));
    if (!campo || !confirmar) { await fecharDialogo(dlg); return { ok: false, motivo: 'Janela da ação em formato inesperado.' }; }

    campo.focus();
    campo.value = formatarBR(valor, acao === 'quantidade' ? 4 : 2);
    campo.dispatchEvent(new Event('input', { bubbles: true }));
    campo.dispatchEvent(new Event('change', { bubbles: true }));
    await aguardarOcioso();
    confirmar.click();
    await esperar(60);
    await aguardarOcioso();

    const aindaAberto = visivel(document.getElementById(dlg.id));
    if (aindaAberto) {
      const t = textoDialogo(document.getElementById(dlg.id));
      if (/senha|supervisor|autoriza/i.test(t)) return { ok: false, motivo: t, exigeOperador: true };
      await fecharDialogo(document.getElementById(dlg.id));
      return { ok: false, motivo: 'O sistema não aceitou o valor.' };
    }
    return { ok: true };
  }

  function redimensionar() {
    try { window.dispatchEvent(new Event('resize')); } catch (e) { /* ignora */ }
    return true;
  }

  const comandos = {
    ping: () => ({ primefaces: !!window.PrimeFaces, pendentes }),
    aguardarOcioso: ({ limiteMs } = {}) => aguardarOcioso(limiteMs),
    inserirItem,
    ajustarItem,
    redimensionar,
  };

  document.addEventListener(EV_PEDIDO, async (ev) => {
    let msg;
    try { msg = JSON.parse(ev.detail); } catch (e) { return; }
    if (!msg || !msg.id || !comandos[msg.cmd]) return;
    try {
      const resultado = await comandos[msg.cmd](msg.args || {});
      emitir(EV_RESPOSTA, { id: msg.id, ok: true, resultado });
    } catch (e) {
      emitir(EV_RESPOSTA, { id: msg.id, ok: false, erro: String((e && e.message) || e) });
    }
  });
})();
