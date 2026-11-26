/*
 * CodXis PDV — abas PRODUTOS / PAGAMENTO
 * ---------------------------------------
 * A Frente de Caixa já tem os dois painéis lado a lado:
 *   #formNFCe > .split > .panel (produtos)  +  .panel (pagamento)
 * As abas apenas mostram um painel por vez (CSS). Nenhum campo, botão,
 * evento ou atalho do CodXis é recriado: o painel de pagamento é o original.
 *
 * Atalhos: os atalhos de pagamento exibidos na própria tela (F1, F2,
 * Ctrl+3, Ctrl+4, ALT+1…) abrem a aba Pagamento ANTES de o CodXis tratar a
 * tecla, para que o foco caia num campo visível. Nenhuma tecla é bloqueada.
 */
(function () {
  'use strict';

  if (globalThis.CxNav) return;

  const HTML = document.documentElement;
  // Atalhos que abrem janelas próprias ou valem para a tela toda: não trocam de aba.
  const ATALHOS_GLOBAIS = new Set(['F7', 'F8', 'F9', 'F11', 'ESC']);

  // Shift+F8 alterna entre as abas e o layout original (padrão) do CodXis.
  // A escolha NÃO é guardada: a Frente de Caixa sempre abre nas abas.
  const ATALHO_MODO = 'Shift+F8';

  let barra = null;
  let abaAtual = 'produtos';
  let modo = 'abas';            // 'abas' | 'padrao' (layout original do CodXis)
  let atalhosPagamento = new Set();
  let bloqueioTeclado = false;
  let temporizadorAviso = null;

  // Elementos nativos movidos pela extensão e o marcador do lugar original,
  // para devolvê-los exatamente onde estavam no modo padrão.
  const movidos = new Map(); // elemento -> comentário marcador

  function lembrarOrigem(elemento) {
    if (movidos.has(elemento) && movidos.get(elemento).isConnected) return;
    const marcador = document.createComment('cxpdv:origem');
    elemento.parentNode.insertBefore(marcador, elemento);
    movidos.set(elemento, marcador);
  }

  function devolverOriginais() {
    for (const [elemento, marcador] of movidos) {
      const id = elemento.id || (elemento.querySelector('[id]') || {}).id;
      const redesenhado = id && Array.from(document.querySelectorAll(`[id="${CSS.escape(id)}"]`))
        .some((e) => e !== elemento && !elemento.contains(e));
      if (redesenhado) { elemento.remove(); }          // o CodXis já recriou o original no lugar
      else if (marcador.isConnected) marcador.parentNode.insertBefore(elemento, marcador);
      marcador.remove();
      movidos.delete(elemento);
    }
    const resto = document.querySelector('.cxpdv-acoes-produtos');
    if (resto && !resto.querySelector('.botoes-div')) resto.remove();
  }

  function paineis() {
    const split = document.querySelector('#formNFCe > .split');
    if (!split) return null;
    const lista = Array.from(split.children).filter((e) => e.classList.contains('panel'));
    if (lista.length !== 2) return null;
    return { split, produtos: lista[0], pagamento: lista[1] };
  }

  function marcarPaineis() {
    const p = paineis();
    if (!p) return false;
    p.produtos.setAttribute('data-cxpdv-painel', 'produtos');
    p.pagamento.setAttribute('data-cxpdv-painel', 'pagamento');
    return true;
  }

  /** Copia fonte e cores dos botões nativos, para acompanhar o tema do CodXis. */
  function herdarEstiloNativo() {
    const ativo = document.querySelector('#formNFCe [id$="btn-finalizar-pv"]')
      || document.querySelector('#formNFCe [id$="btn-finalizar-nfce"]');
    const contorno = Array.from(document.querySelectorAll('#formNFCe button'))
      .find((b) => /^sair/i.test((b.textContent || '').trim()));
    const raiz = HTML.style;
    if (ativo) {
      const cs = getComputedStyle(ativo);
      raiz.setProperty('--cxpdv-fonte', cs.fontFamily);
      if (cs.backgroundColor && !/rgba\(0, 0, 0, 0\)|transparent/.test(cs.backgroundColor)) {
        raiz.setProperty('--cxpdv-cor-ativa', cs.backgroundColor);
      }
      raiz.setProperty('--cxpdv-raio', cs.borderRadius || '5px');
    }
    if (contorno) {
      const cs = getComputedStyle(contorno);
      if (cs.borderTopColor) raiz.setProperty('--cxpdv-cor-borda', cs.borderTopColor);
    }
  }

  function el(tag, attrs, filhos) {
    const e = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs || {})) {
      if (k === 'class') e.className = v;
      else if (k === 'text') e.textContent = v;
      else e.setAttribute(k, v);
    }
    (filhos || []).forEach((f) => f && e.appendChild(f));
    return e;
  }

  function criarBarra() {
    const abaProdutos = el('button', {
      type: 'button', class: 'cxpdv-aba', role: 'tab', id: 'cxpdv-aba-produtos',
      'data-aba': 'produtos', 'aria-controls': 'cxpdv-painel-produtos',
    }, [el('span', { class: 'cxpdv-aba__rotulo', text: 'Produtos' }), el('span', { class: 'cxpdv-aba__info', 'data-info': 'itens' })]);
    const abaPagamento = el('button', {
      type: 'button', class: 'cxpdv-aba', role: 'tab', id: 'cxpdv-aba-pagamento',
      'data-aba': 'pagamento', 'aria-controls': 'cxpdv-painel-pagamento',
    }, [el('span', { class: 'cxpdv-aba__rotulo', text: 'Pagamento' }), el('span', { class: 'cxpdv-aba__info', 'data-info': 'total' })]);

    const abas = el('div', {
      class: 'cxpdv-barra__abas', role: 'tablist', 'aria-label': 'Frente de Caixa',
      title: `${ATALHO_MODO}: alternar para o modo padrão`,
    }, [abaProdutos, abaPagamento]);
    const aviso = el('div', { class: 'cxpdv-aviso', role: 'status', 'aria-live': 'polite', hidden: '' });
    const status = el('div', { class: 'cxpdv-barra__status', 'aria-live': 'polite' });
    const b = el('div', { id: 'cxpdv-barra', class: 'cxpdv-barra' }, [abas, aviso, status]);

    abas.addEventListener('click', (ev) => {
      const botao = ev.target.closest('.cxpdv-aba');
      if (botao) ativar(botao.getAttribute('data-aba'), { foco: true });
    });
    abas.addEventListener('keydown', (ev) => {
      if (ev.key !== 'ArrowLeft' && ev.key !== 'ArrowRight') return;
      ev.preventDefault();
      const proxima = abaAtual === 'produtos' ? 'pagamento' : 'produtos';
      ativar(proxima, { foco: false });
      const alvo = barra.querySelector(`.cxpdv-aba[data-aba="${proxima}"]`);
      if (alvo) alvo.focus();
    });
    return b;
  }

  // --------------------------------------------------------------
  // Botões da venda que pertencem à aba Produtos.
  // Os botões ORIGINAIS são movidos (não copiados): mantêm id, onclick,
  // atalhos (F7/F8/F9) e validações do CodXis.
  // --------------------------------------------------------------
  const BOTOES_DE_PRODUTOS = /^(consultar vendas|cancelar venda|cancelar item|trocar tipo de envio)\b/i;
  const textoBotao = (b) => (b.textContent || '').replace(/\s+/g, ' ').trim();

  function organizarBotoes() {
    const p = paineis();
    if (!p) return;
    const rodape = p.produtos.querySelector(':scope > .panel__footer');
    if (!rodape) return;

    let destino = rodape.querySelector(':scope > .cxpdv-acoes-produtos > .d-flex');
    if (!destino) {
      destino = el('div', { class: 'd-flex flex-wrap w-100 justify-content-center' });
      rodape.appendChild(el('div', { class: 'cxpdv-acoes-produtos w-100' }, [destino]));
    }

    const embrulhos = Array.from(p.pagamento.querySelectorAll('.botoes-div')).filter((w) => {
      const b = w.querySelector('button, a.ui-button');
      return b && BOTOES_DE_PRODUTOS.test(textoBotao(b));
    });
    for (const w of embrulhos) {
      // Se o CodXis redesenhou o botão no lugar original, descarta a versão antiga
      // já movida (evita ids duplicados) e move a nova.
      w.querySelectorAll('[id]').forEach((n) => {
        const antigo = destino.querySelector(`[id="${CSS.escape(n.id)}"]`);
        if (antigo) {
          const emb = antigo.closest('.botoes-div') || antigo;
          const marcador = movidos.get(emb);
          if (marcador) marcador.remove();
          movidos.delete(emb);
          emb.remove();
        }
      });
      lembrarOrigem(w);
      destino.appendChild(w);
    }
  }

  /**
   * Ícone de acesso do operador (bolinha com as iniciais, canto superior
   * direito). Fica no topo do painel de pagamento; é movido (o original, com
   * o menu nativo que abre ao passar o mouse) para a barra das abas, ficando
   * visível em Produtos e em Pagamento.
   */
  function moverPerfil() {
    if (!barra) return;
    const todos = Array.from(document.querySelectorAll('[id="profile-login-box"]'));
    if (!todos.length) return;
    const naBarra = todos.filter((e) => barra.contains(e));
    const fora = todos.filter((e) => !barra.contains(e));
    if (!fora.length) return;
    naBarra.forEach((e) => { // o CodXis redesenhou o original: fica o novo
      const marcador = movidos.get(e);
      if (marcador) marcador.remove();
      movidos.delete(e);
      e.remove();
    });
    const novo = fora[fora.length - 1];
    novo.classList.add('cxpdv-perfil');
    lembrarOrigem(novo);
    barra.appendChild(novo);
  }

  /** Garante a barra no lugar (idempotente; seguro após atualizações AJAX). */
  function garantir() {
    const p = paineis();
    if (!p) return false;
    marcarPaineis();
    p.produtos.id = p.produtos.id || 'cxpdv-painel-produtos';
    p.pagamento.id = p.pagamento.id || 'cxpdv-painel-pagamento';
    p.produtos.setAttribute('role', 'tabpanel');
    p.pagamento.setAttribute('role', 'tabpanel');
    if (!barra) barra = criarBarra();
    if (barra.nextElementSibling !== p.split) p.split.parentNode.insertBefore(barra, p.split);
    if (modo === 'abas') {
      organizarBotoes();
      moverPerfil();
    } else {
      devolverOriginais();
    }
    aplicarClasses();
    return true;
  }

  function aplicarClasses() {
    const abas = modo === 'abas';
    HTML.classList.toggle('cxpdv-ativo', abas);
    HTML.classList.toggle('cxpdv-padrao', !abas);
    HTML.classList.toggle('cxpdv-aba-produtos', abas && abaAtual === 'produtos');
    HTML.classList.toggle('cxpdv-aba-pagamento', abas && abaAtual === 'pagamento');
    if (!barra) return;
    // No modo padrão a barra só aparece se houver um aviso da recuperação da venda.
    const comAviso = !barra.querySelector('.cxpdv-aviso').hidden;
    HTML.classList.toggle('cxpdv-padrao-aviso', !abas && comAviso);
    barra.querySelectorAll('.cxpdv-aba').forEach((b) => {
      const sel = b.getAttribute('data-aba') === abaAtual;
      b.setAttribute('aria-selected', String(sel));
      b.setAttribute('tabindex', sel ? '0' : '-1');
      b.classList.toggle('cxpdv-aba--ativa', sel);
    });
  }

  function ativar(aba, { foco = false } = {}) {
    if (aba !== 'produtos' && aba !== 'pagamento') return;
    const mudou = aba !== abaAtual;
    abaAtual = aba;
    aplicarClasses();
    if (mudou) {
      // Componentes PrimeFaces recalculam tamanho ao receber "resize".
      try { window.dispatchEvent(new Event('resize')); } catch (e) { /* ignora */ }
    }
    if (foco && aba === 'produtos') {
      const campo = document.querySelector('#formNFCe [id$="tableProdutosNovoLayout:codigoProduto_input"]');
      if (campo) campo.focus();
    }
  }

  // --------------------------------------------------------------
  // Atalhos: lidos dos rótulos da própria tela de pagamento
  // --------------------------------------------------------------
  function lerAtalhosPagamento() {
    const p = paineis();
    if (!p) return;
    const texto = p.pagamento.textContent || '';
    const novos = new Set();
    for (const m of texto.matchAll(/\(\s*(F\d{1,2})\s*\)/gi)) novos.add(m[1].toUpperCase());
    for (const m of texto.matchAll(/\b(CTRL|ALT|SHIFT)\s*\+\s*([A-Z0-9])\b/gi)) novos.add(m[1].toUpperCase() + '+' + m[2].toUpperCase());
    ATALHOS_GLOBAIS.forEach((k) => novos.delete(k));
    atalhosPagamento = novos;
  }

  function comboDoEvento(ev) {
    if (/^F\d{1,2}$/.test(ev.key)) return ev.key.toUpperCase();
    const tecla = (ev.code || '').replace(/^(Digit|Numpad|Key)/, '').toUpperCase();
    if (!tecla) return '';
    if (ev.ctrlKey && !ev.altKey) return 'CTRL+' + tecla;
    if (ev.altKey && !ev.ctrlKey) return 'ALT+' + tecla;
    if (ev.shiftKey && !ev.ctrlKey && !ev.altKey && /^F/.test(tecla)) return 'SHIFT+' + tecla;
    return '';
  }

  /** Alterna entre as abas e o layout original do CodXis (Shift+F8). */
  function alternarModo() {
    modo = modo === 'abas' ? 'padrao' : 'abas';
    if (modo === 'abas') abaAtual = 'produtos';
    garantir();
    try { window.dispatchEvent(new Event('resize')); } catch (e) { /* ignora */ }
    const campo = document.querySelector('#formNFCe [id$="tableProdutosNovoLayout:codigoProduto_input"]');
    if (campo) campo.focus();
  }

  function aoTeclar(ev) {
    // Shift+F8: capturado antes do CodXis (o F8 sozinho é "Consultar Vendas" e continua funcionando).
    if (ev.isTrusted && ev.key === 'F8' && ev.shiftKey && !ev.ctrlKey && !ev.altKey && !ev.metaKey) {
      ev.preventDefault();
      ev.stopImmediatePropagation();
      if (!bloqueioTeclado && !ev.repeat) alternarModo();
      return;
    }
    if (bloqueioTeclado) {
      // Durante a recuperação da venda, só F5/Ctrl+R passam (recarregar é seguro).
      const recarregar = ev.key === 'F5' || ((ev.ctrlKey || ev.metaKey) && /^r$/i.test(ev.key));
      if (ev.isTrusted && !recarregar) { ev.preventDefault(); ev.stopImmediatePropagation(); }
      return;
    }
    if (!ev.isTrusted) return;
    if (modo !== 'abas') return;
    const combo = comboDoEvento(ev);
    if (combo && abaAtual !== 'pagamento' && atalhosPagamento.has(combo)) ativar('pagamento');
  }

  // --------------------------------------------------------------
  // Resumo, status e avisos (na própria barra das abas)
  // --------------------------------------------------------------
  function resumo({ itens, total }) {
    if (!barra) return;
    const i = barra.querySelector('[data-info="itens"]');
    const t = barra.querySelector('[data-info="total"]');
    if (i) { i.textContent = itens ? String(itens) : ''; i.title = itens ? itens + ' item(ns) na venda' : ''; }
    if (t) t.textContent = total && itens ? total : '';
  }

  function status(tipo, quando, detalhe) {
    if (!barra) return;
    const s = barra.querySelector('.cxpdv-barra__status');
    s.className = 'cxpdv-barra__status cxpdv-barra__status--' + tipo;
    const hora = quando ? new Date(quando).toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' }) : '';
    s.textContent = {
      carregando: 'Verificando venda salva…',
      salvo: hora ? `Venda salva às ${hora}` : 'Venda salva',
      ocioso: 'Os produtos da venda ficam salvos neste computador',
      erro: 'Não foi possível salvar a venda neste computador',
      indisponivel: 'Recuperação de venda indisponível',
    }[tipo] || '';
    s.title = detalhe || '';
  }

  function limparAviso() {
    if (!barra) return;
    clearTimeout(temporizadorAviso);
    const a = barra.querySelector('.cxpdv-aviso');
    a.hidden = true;
    a.textContent = '';
    aplicarClasses();
  }

  function aviso({ tipo = 'info', texto, detalhes = [], acoes = [], fecharEm = 0 }) {
    if (!barra) return;
    limparAviso();
    const a = barra.querySelector('.cxpdv-aviso');
    a.className = 'cxpdv-aviso cxpdv-aviso--' + tipo;
    a.appendChild(el('span', { class: 'cxpdv-aviso__texto', text: texto }));

    if (detalhes.length) {
      const lista = el('ul', { class: 'cxpdv-aviso__lista', hidden: '' }, detalhes.map((d) => el('li', { text: d })));
      const ver = el('button', { type: 'button', class: 'cxpdv-aviso__botao cxpdv-aviso__botao--link', text: 'Ver itens', 'aria-expanded': 'false' });
      ver.addEventListener('click', () => {
        const abrir = lista.hidden;
        lista.hidden = !abrir;
        ver.setAttribute('aria-expanded', String(abrir));
        ver.textContent = abrir ? 'Ocultar' : 'Ver itens';
      });
      a.appendChild(ver);
      a.appendChild(lista);
    }
    acoes.forEach(({ rotulo, acao }) => {
      const b = el('button', { type: 'button', class: 'cxpdv-aviso__botao', text: rotulo });
      b.addEventListener('click', () => { try { acao(); } catch (e) { console.warn('[CodXis PDV]', e); } });
      a.appendChild(b);
    });
    const fechar = el('button', { type: 'button', class: 'cxpdv-aviso__fechar', 'aria-label': 'Fechar aviso', title: 'Fechar aviso', text: '×' });
    fechar.addEventListener('click', limparAviso);
    a.appendChild(fechar);
    a.hidden = false;
    aplicarClasses();
    if (fecharEm) temporizadorAviso = setTimeout(limparAviso, fecharEm);
  }

  let overlayEl = null;
  function overlay(texto) {
    if (!texto) {
      bloqueioTeclado = false;
      if (overlayEl) overlayEl.hidden = true;
      return;
    }
    bloqueioTeclado = true;
    if (!overlayEl) {
      overlayEl = el('div', { class: 'cxpdv-overlay', role: 'alertdialog', 'aria-modal': 'true', 'aria-live': 'assertive' }, [
        el('div', { class: 'cxpdv-overlay__caixa' }, [
          el('span', { class: 'cxpdv-overlay__texto' }),
          el('span', { class: 'cxpdv-overlay__spinner', 'aria-hidden': 'true' }),
        ]),
      ]);
      document.body.appendChild(overlayEl);
    }
    overlayEl.querySelector('.cxpdv-overlay__texto').textContent = texto;
    overlayEl.hidden = false;
  }

  function iniciar() {
    if (!garantir()) return false;
    herdarEstiloNativo();
    lerAtalhosPagamento();
    window.addEventListener('keydown', aoTeclar, true);
    // Shift+F8 também é retido no keyup/keypress, para o "Consultar Vendas" (F8) nunca disparar junto.
    const reterAtalhoModo = (ev) => {
      if (ev.isTrusted && ev.key === 'F8' && ev.shiftKey && !ev.ctrlKey && !ev.altKey && !ev.metaKey) {
        ev.preventDefault();
        ev.stopImmediatePropagation();
      }
    };
    window.addEventListener('keyup', reterAtalhoModo, true);
    window.addEventListener('keypress', reterAtalhoModo, true);
    ativar('produtos'); // a Frente de Caixa sempre abre na aba Produtos
    return true;
  }

  globalThis.CxNav = {
    iniciar,
    garantir,
    ativar,
    atualizarAtalhos: lerAtalhosPagamento,
    resumo,
    status,
    aviso,
    limparAviso,
    overlay,
    get aba() { return abaAtual; },
  };
})();
