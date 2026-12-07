/*
 * CodXis PDV — persistência do carrinho
 * --------------------------------------
 * Por que os produtos somem no F5:
 *   o carrinho do PDV fica no servidor, num bean JSF com escopo de VIEW.
 *   Cada F5 cria uma view nova e o servidor entrega um carrinho vazio.
 *   Por isso não adianta redesenhar a tabela: o servidor não saberia dos itens
 *   e a venda sairia errada.
 *
 * Estratégia:
 *   - ESPELHO: depois de cada resposta AJAX que atualiza a tabela de produtos,
 *     lemos a tabela que o servidor desenhou e gravamos no chrome.storage.local.
 *   - RESTAURAÇÃO: só no F5 / Ctrl+R. Com o carrinho do servidor vazio e uma
 *     venda salva, reinserimos cada item pelo fluxo nativo (código +
 *     quantidade + Enter, variante da grade, desconto/acréscimo pelo menu do
 *     item). O servidor recalcula preço, impostos e totais. Entrando no PDV
 *     de outro jeito (menu, nova aba), a venda só é oferecida, não restaurada.
 *   - Nada é gravado enquanto a página carrega ou restaura.
 *   - A venda salva some assim que o comprovante "Venda Finalizada" aparece
 *     (e uma marca na sessionStorage da aba impede que o "Voltar" a restaure)
 *     ou quando o próprio operador esvazia o carrinho (Cancelar Venda /
 *     exclusão do último item).
 *
 * Isolamento:
 *   chave = SHA-256(domínio + empresa ativa + operador) + "slot" da aba.
 *   O slot usa Web Locks: duas abas abertas da mesma empresa/operador nunca
 *   compartilham (nem duplicam) a mesma venda salva.
 */
(function () {
  'use strict';

  if (globalThis.CxCart) return;

  const URL_INICIO = '/sistema/pages/privado/index';
  const MAX_SLOTS = 8;

  const estado = {
    fase: 'iniciando',        // iniciando | restaurando | aguardando-decisao | ativo | indisponivel
    chave: null,
    registro: null,           // último registro gravado
    assinaturaGravada: '',
    temporizador: null,
    ui: null,                 // callbacks da navegação (status, aviso, overlay)
    pendentes: [],            // itens que não puderam ser restaurados
    venda: null,              // id da sessão de venda
    vendaFinalizada: false,   // comprovante "Venda Finalizada" aberto
    anterior: null,           // venda não finalizada achada ao entrar SEM F5 (só oferecida)
  };

  const log = (...a) => console.info('[CodXis PDV]', ...a);
  const aviso = (...a) => console.warn('[CodXis PDV]', ...a);

  // ------------------------------------------------------------------
  // RPC com a ponte (mundo da página)
  // ------------------------------------------------------------------
  function rpc(cmd, args, limiteMs = 45000) {
    return new Promise((resolve, reject) => {
      const id = 'r' + Math.random().toString(36).slice(2) + Date.now().toString(36);
      const t = setTimeout(() => { limpar(); reject(new Error('Sem resposta da página (' + cmd + ').')); }, limiteMs);
      function aoResponder(ev) {
        let m; try { m = JSON.parse(ev.detail); } catch (e) { return; }
        if (!m || m.id !== id) return;
        limpar();
        if (m.ok) resolve(m.resultado); else reject(new Error(m.erro || 'Falha'));
      }
      function limpar() { clearTimeout(t); document.removeEventListener('cxpdv:resposta', aoResponder); }
      document.addEventListener('cxpdv:resposta', aoResponder);
      document.dispatchEvent(new CustomEvent('cxpdv:pedido', { detail: JSON.stringify({ id, cmd, args }) }));
    });
  }

  async function aguardarPonte() {
    for (let i = 0; i < 50; i++) {
      try { const r = await rpc('ping', {}, 400); if (r && r.primefaces) return true; } catch (e) { /* tenta de novo */ }
      await new Promise((r) => setTimeout(r, 200));
    }
    throw new Error('Ponte com a página indisponível.');
  }

  // ------------------------------------------------------------------
  // Leitura do carrinho que o SERVIDOR desenhou
  // ------------------------------------------------------------------
  const numeroBR = (t) => {
    const n = Number(String(t || '').replace(/[^\d,.-]/g, '').replace(/\./g, '').replace(',', '.'));
    return Number.isFinite(n) ? n : 0;
  };

  function mapaColunas() {
    const ths = Array.from(document.querySelectorAll('#formNFCe [id$="tableProdutosNovoLayout"] thead th'));
    const mapa = {};
    ths.forEach((th, i) => {
      const t = (th.textContent || '').trim().toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '');
      const pos = th.cellIndex >= 0 ? th.cellIndex : i;
      if (/^qtde|^quant/.test(t) && mapa.qtd == null) mapa.qtd = pos;
      else if (/^valor unit/.test(t) && mapa.unit == null) mapa.unit = pos;
      else if (/^desconto/.test(t) && mapa.desc == null) mapa.desc = pos;
      else if (/^acrescimo/.test(t) && mapa.acr == null) mapa.acr = pos;
      else if (/^valor total/.test(t) && mapa.total == null) mapa.total = pos;
    });
    // Padrão observado: Item | Qtde | Valor unit. | Desconto | Acréscimo | Valor total | Ações
    return Object.assign({ qtd: 1, unit: 2, desc: 3, acr: 4, total: 5 }, mapa);
  }

  /** "Camiseta ... - TAM: P - COR: BRANCO - PC" -> { grade: ['P','BRANCO'], unidade: 'PC' } */
  function analisarDescricao(texto) {
    const partes = String(texto || '').split(/\s+-\s+/);
    const grade = [];
    const atributos = [];
    let unidade = '';
    if (partes.length > 1 && /^[A-Z0-9]{1,6}$/.test(partes[partes.length - 1]) && !/:/.test(partes[partes.length - 1])) {
      unidade = partes.pop();
    }
    const base = [];
    for (const p of partes) {
      const m = p.match(/^([A-ZÀ-Ú][A-ZÀ-Ú0-9 ]{0,24}):\s*(.+)$/);
      if (m && base.length) { atributos.push(m[1].trim() + ': ' + m[2].trim()); grade.push(m[2].trim()); }
      else base.push(p);
    }
    return { nome: base.join(' - '), grade, atributos, unidade };
  }

  function lerCarrinho() {
    const corpo = document.querySelector('#formNFCe [id$="tableProdutosNovoLayout_data"]');
    if (!corpo) return null; // tela ainda não montada
    const col = mapaColunas();
    const itens = [];
    for (const tr of corpo.querySelectorAll(':scope > tr[data-ri]')) {
      const c0 = tr.cells[0];
      const b = c0 && c0.querySelector('b');
      const m = b && b.textContent.match(/Cod:\s*(.+?)\s*-\s*$/);
      if (!m) continue;
      const span = c0.querySelector('span');
      const descricao = (span ? span.textContent : c0.textContent).trim();
      const info = analisarDescricao(descricao);
      const cel = (i) => (tr.cells[i] ? tr.cells[i].textContent.trim() : '');
      itens.push({
        codigo: m[1].trim(),
        descricao,
        nome: info.nome,
        grade: info.grade,
        unidade: info.unidade,
        quantidade: numeroBR(cel(col.qtd)),
        valorUnitario: numeroBR(cel(col.unit)),
        desconto: numeroBR(cel(col.desc)),
        acrescimo: numeroBR(cel(col.acr)),
        total: numeroBR(cel(col.total)),
      });
    }
    return itens;
  }

  function lerTotal() {
    const el = document.querySelector('#formNFCe [id$="totalVenda"]');
    const m = el && el.textContent.match(/-?[\d.]+,\d{2}/);
    return m ? 'R$ ' + m[0] : null;
  }

  const assinatura = (itens) => JSON.stringify((itens || []).map((i) => [i.codigo, i.descricao, i.quantidade, i.desconto, i.acrescimo]));

  // ------------------------------------------------------------------
  // Identificação dinâmica de empresa e operador (nada fixo no código)
  // ------------------------------------------------------------------
  async function sha256(texto) {
    const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(texto));
    return Array.from(new Uint8Array(buf), (b) => b.toString(16).padStart(2, '0')).join('');
  }

  async function identificarContexto() {
    const resp = await fetch(URL_INICIO, { credentials: 'same-origin', cache: 'no-store' });
    if (!resp.ok) throw new Error('HTTP ' + resp.status + ' ao identificar a empresa.');
    if (/login|logout|acesso/i.test(new URL(resp.url).pathname) && !/privado/.test(resp.url)) {
      throw new Error('Sessão expirada.');
    }
    const doc = new DOMParser().parseFromString(await resp.text(), 'text/html');

    const sel = doc.querySelector('select[id$="empresas_input"]');
    const opcao = sel && (sel.querySelector('option[selected]') || sel.options[sel.selectedIndex]);
    let empresa = opcao && opcao.value ? opcao.value + '|' + opcao.textContent.trim() : '';
    if (!empresa) {
      const rotulo = doc.querySelector('[id$="empresas_label"]');
      empresa = rotulo ? rotulo.textContent.trim() : '';
    }
    const nome = doc.getElementById('name-user');
    const tipo = doc.getElementById('type-user');
    const operador = [nome && nome.textContent.trim(), tipo && tipo.textContent.trim()].filter(Boolean).join('|');

    if (!empresa || !operador) throw new Error('Não foi possível identificar a empresa ou o operador.');
    return sha256(['cxpdv', location.host, empresa, operador].join('\n'));
  }

  function tentarTrava(nome) {
    return new Promise((resolve) => {
      navigator.locks.request(nome, { ifAvailable: true }, (trava) => {
        if (!trava) { resolve(false); return undefined; }
        resolve(true);
        return new Promise(() => {}); // mantida enquanto a página estiver aberta
      }).catch(() => resolve(false));
    });
  }

  async function reservarSlot(hash) {
    if (!navigator.locks) return 0;
    const memo = 'cxpdv:slot:' + hash.slice(0, 16);
    const preferido = Number(sessionStorage.getItem(memo));
    const ordem = [];
    if (Number.isInteger(preferido) && preferido >= 0 && preferido < MAX_SLOTS) ordem.push(preferido);
    for (let i = 0; i < MAX_SLOTS; i++) if (!ordem.includes(i)) ordem.push(i);
    for (const s of ordem) {
      if (await tentarTrava('cxpdv:' + hash + ':' + s)) {
        try { sessionStorage.setItem(memo, String(s)); } catch (e) { /* ignora */ }
        return s;
      }
    }
    throw new Error('Muitas abas da Frente de Caixa abertas.');
  }

  // ------------------------------------------------------------------
  // Intenção explícita do operador (cliques/teclas REAIS — isTrusted).
  // A venda salva só é apagada com a venda finalizada ou depois de uma
  // destas ações; os cliques que a própria extensão faz não contam.
  // ------------------------------------------------------------------
  const JANELA_INTENCAO_MS = 3 * 60 * 1000;
  const intencao = { cancelarVenda: 0, removerItem: 0 };
  const textoDe = (el) => (el && el.textContent ? el.textContent : '').replace(/\s+/g, ' ').trim();

  document.addEventListener('click', (ev) => {
    if (!ev.isTrusted || !ev.target || !ev.target.closest) return;
    // Qualquer clique no comprovante ("Voltar", imprimir…) com a venda finalizada:
    // limpa ANTES de o CodXis recarregar a página.
    if (ev.target.closest('[id$="dialogDanfe"]') && vendaFinalizadaNaTela()) aoVendaFinalizada('comprovante:clique');
    const alvo = ev.target.closest('button, a, [role="menuitem"]');
    const t = textoDe(alvo);
    if (/^cancelar venda/i.test(t)) intencao.cancelarVenda = Date.now();
    else if (/^(cancelar item|excluir|remover)\b/i.test(t)) intencao.removerItem = Date.now();
  }, true);
  document.addEventListener('keydown', (ev) => {
    if (!ev.isTrusted) return;
    if (ev.key === 'F9') intencao.cancelarVenda = Date.now();
    else if (ev.key === 'F7') intencao.removerItem = Date.now();
  }, true);

  const recente = (t) => Date.now() - t < JANELA_INTENCAO_MS;

  // ------------------------------------------------------------------
  // F5 x outras entradas no PDV
  //   - Só um recarregamento (F5 / Ctrl+R) restaura a venda automaticamente.
  //   - A marca "finalizada" (sessionStorage da aba) sobrevive ao "Voltar" do
  //     comprovante, que recarrega a página: mesmo que a remoção no
  //     chrome.storage não termine antes do recarregamento, a venda finalizada
  //     não volta. A marca some quando a próxima venda ganha o primeiro item.
  // ------------------------------------------------------------------
  const MARCA_FINALIZADA = 'cxpdv:finalizada';
  function marcarFinalizada() { try { sessionStorage.setItem(MARCA_FINALIZADA, String(Date.now())); } catch (e) { /* ignora */ } }
  function desmarcarFinalizada() { try { sessionStorage.removeItem(MARCA_FINALIZADA); } catch (e) { /* ignora */ } }
  function marcadaFinalizada() { try { return !!sessionStorage.getItem(MARCA_FINALIZADA); } catch (e) { return false; } }

  function foiRecarregamento() {
    try {
      const nav = performance.getEntriesByType('navigation')[0];
      if (nav && nav.type) return nav.type === 'reload';
    } catch (e) { /* segue */ }
    try { return performance.navigation.type === 1; } catch (e) { return false; }
  }

  // ------------------------------------------------------------------
  // Espelho (gravação) do carrinho
  // ------------------------------------------------------------------
  function novaVenda() {
    return 'v' + Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
  }

  async function gravarAgora(motivo) {
    if (estado.fase !== 'ativo' || !estado.chave) return;
    const itens = lerCarrinho();
    if (itens === null) return;
    const ui = estado.ui;
    ui && ui.resumo({ itens: itens.length, total: lerTotal() });

    // Com o comprovante aberto a tabela pode ainda mostrar os itens da venda
    // que acabou de ser finalizada: nada é gravado até ele fechar.
    if (estado.vendaFinalizada) return;

    if (itens.length === 0 && motivo !== 'finalizada' && recente(intencao.cancelarVenda)) {
      estado.pendentes = []; // Cancelar Venda descarta a venda inteira
    }

    // Carrinho esvaziado SEM venda finalizada e SEM ação de remoção do operador
    // (ex.: o sistema reiniciou a venda): a venda salva é preservada como
    // pendente e o operador decide.
    const salvos = estado.registro ? estado.registro.itens || [] : [];
    const limpezaAutorizada = motivo === 'finalizada' || motivo === 'pendentes-descartados'
      || recente(intencao.cancelarVenda) || recente(intencao.removerItem);
    if (itens.length === 0 && salvos.length && !limpezaAutorizada) {
      estado.pendentes = salvos.map((i) => Object.assign({}, i, { motivo: 'Carrinho esvaziado sem venda finalizada nem cancelamento' }))
        .concat(estado.pendentes.filter((p) => !salvos.some((s) => s.codigo === p.codigo && s.descricao === p.descricao)));
      aviso('Carrinho esvaziado sem confirmação: venda salva preservada.');
      ui && ui.aviso({
        tipo: 'alerta',
        texto: `O carrinho foi esvaziado sem venda finalizada ou cancelamento. ${salvos.length} item(ns) preservado(s).`,
        detalhes: salvos.map((s) => `${s.codigo} — ${s.nome || s.descricao} (qtd ${String(s.quantidade).replace('.', ',')})`),
        acoes: [
          { rotulo: 'Recuperar itens', acao: () => retomarPendentes() },
          { rotulo: 'Descartar', acao: () => descartarPendentes() },
        ],
      });
    }

    if (itens.length === 0 && estado.pendentes.length === 0) {
      if (estado.registro) {
        await CxStorage.remover(estado.chave).catch((e) => { aviso('Falha ao limpar a venda salva', e); });
        log('Venda salva removida (' + motivo + ').');
      }
      estado.registro = null;
      estado.venda = null;
      estado.assinaturaGravada = assinatura([]);
      ui && ui.status('ocioso');
      return;
    }

    const sig = assinatura(itens) + '|' + estado.pendentes.length;
    if (sig === estado.assinaturaGravada) return;
    if (!estado.venda) estado.venda = novaVenda();
    const registro = {
      venda: estado.venda,
      criadoEm: (estado.registro && estado.registro.criadoEm) || Date.now(),
      itens,
      pendentes: estado.pendentes,
    };
    if (itens.length) desmarcarFinalizada(); // nova venda em andamento
    try {
      estado.registro = await CxStorage.gravar(estado.chave, registro);
      estado.assinaturaGravada = sig;
      ui && ui.status('salvo', estado.registro.atualizadoEm);
    } catch (e) {
      aviso('Falha ao salvar a venda', e);
      ui && ui.status('erro');
    }
  }

  function agendarGravacao(motivo) {
    clearTimeout(estado.temporizador);
    estado.temporizador = setTimeout(() => { gravarAgora(motivo); }, 120);
  }

  function vendaFinalizadaNaTela() {
    const dlg = document.querySelector('#formNFCe [id$="dialogDanfe"]');
    if (!dlg) return false;
    const cs = getComputedStyle(dlg);
    if (cs.display === 'none' || cs.visibility === 'hidden') return false;
    const texto = dlg.textContent || '';
    if (/rejei|n[ãa]o autorizad/i.test(texto)) return false;
    return /finalizad[ao]|sucesso|autorizad/i.test(texto);
  }

  /**
   * Comprovante "Venda Finalizada" na tela: a venda salva é apagada na hora,
   * sem depender de a tabela de produtos já ter sido redesenhada vazia.
   */
  function aoVendaFinalizada(origem) {
    marcarFinalizada();
    if (estado.vendaFinalizada) return;
    estado.vendaFinalizada = true;
    log('Venda finalizada (' + origem + '): limpando a venda salva.');
    clearTimeout(estado.temporizador);
    estado.pendentes = [];
    estado.anterior = null;
    estado.ui && estado.ui.limparAviso();
    if (estado.chave) CxStorage.remover(estado.chave).catch((e) => { aviso('Falha ao limpar a venda salva', e); });
    estado.registro = null;
    estado.venda = null;
    estado.assinaturaGravada = assinatura([]);
    estado.ui && estado.ui.status('ocioso');
  }

  /** Acompanha o comprovante (aparece por AJAX/JS do CodXis, às vezes depois da resposta). */
  function vigiarFinalizacao() {
    setInterval(() => {
      if (vendaFinalizadaNaTela()) aoVendaFinalizada('comprovante');
      else if (estado.vendaFinalizada) {
        // Comprovante fechado sem recarregar: a próxima atualização da tabela volta a ser salva.
        estado.vendaFinalizada = false;
      }
    }, 300);
  }

  /** Chamado a cada resposta AJAX do JSF. */
  function aoAjax(info) {
    if (vendaFinalizadaNaTela()) { aoVendaFinalizada('ajax'); return; }
    if (estado.fase !== 'ativo') return;
    const atualizouTabela = (info.atualizados || []).some((id) => /tableProdutosNovoLayout$/.test(id));
    const itens = lerCarrinho() || [];

    if (atualizouTabela) agendarGravacao('ajax:' + (info.fonte || ''));
    else estado.ui && estado.ui.resumo({ itens: itens.length, total: lerTotal() });
  }

  // ------------------------------------------------------------------
  // Restauração
  // ------------------------------------------------------------------
  async function restaurarItens(itens) {
    const ui = estado.ui;
    const falhas = [];
    const avisosPreco = [];
    let interrompido = false;

    for (let i = 0; i < itens.length; i++) {
      const it = itens[i];
      ui && ui.overlay(`Recuperando a venda… ${i + 1} de ${itens.length}`);
      let r;
      try {
        r = await rpc('inserirItem', { codigo: it.codigo, quantidade: it.quantidade, grade: it.grade || [] });
      } catch (e) { r = { ok: false, motivo: e.message }; }

      if (!r.ok) {
        falhas.push(Object.assign({}, it, { motivo: r.motivo }));
        if (r.exigeOperador) { interrompido = true; falhas.push(...itens.slice(i + 1).map((x) => Object.assign({}, x, { motivo: 'Aguardando restauração' }))); break; }
        continue;
      }

      const ajustes = [];
      if (it.desconto > 0) ajustes.push(['desconto', it.desconto]);
      if (it.acrescimo > 0) ajustes.push(['acrescimo', it.acrescimo]);
      if (r.agrupado && ajustes.length) {
        falhas.push(Object.assign({}, it, { motivo: 'Item somado a outro igual: confira desconto/acréscimo.' }));
        continue;
      }
      for (const [acao, valor] of ajustes) {
        let a;
        try { a = await rpc('ajustarItem', { indice: r.indice, acao, valor }); } catch (e) { a = { ok: false, motivo: e.message }; }
        if (!a.ok) {
          falhas.push(Object.assign({}, it, { motivo: (acao === 'desconto' ? 'Desconto' : 'Acréscimo') + ' não reaplicado: ' + a.motivo }));
          if (a.exigeOperador) { interrompido = true; break; }
        }
      }
      if (interrompido) { falhas.push(...itens.slice(i + 1).map((x) => Object.assign({}, x, { motivo: 'Aguardando restauração' }))); break; }

      // Preço diferente do salvo: NÃO alteramos (regra financeira do sistema); só avisamos.
      const atual = (lerCarrinho() || [])[r.indice];
      if (atual && it.valorUnitario && Math.abs(atual.valorUnitario - it.valorUnitario) > 0.004) {
        avisosPreco.push(`${it.codigo} ${it.nome || it.descricao}: preço atual ${atual.valorUnitario.toFixed(2).replace('.', ',')} (salvo ${it.valorUnitario.toFixed(2).replace('.', ',')})`);
      }
    }
    try { await rpc('aguardarOcioso'); } catch (e) { /* segue */ }
    return { falhas, avisosPreco, interrompido };
  }

  async function executarRestauracao(itens, { acrescentar = false } = {}) {
    const ui = estado.ui;
    estado.fase = 'restaurando';
    ui && ui.overlay('Recuperando a venda…');
    ui && ui.ativar('produtos');
    let resultado;
    try {
      resultado = await restaurarItens(itens);
    } catch (e) {
      // Erro inesperado: nada da venda salva se perde; tudo fica como pendente.
      aviso('Falha durante a recuperação:', e);
      resultado = { falhas: itens.map((it) => Object.assign({}, it, { motivo: 'Erro na recuperação: ' + e.message })), avisosPreco: [], interrompido: false };
    } finally {
      ui && ui.overlay(null);
    }
    estado.pendentes = resultado.falhas.map((f) => ({
      codigo: f.codigo, descricao: f.descricao, nome: f.nome, grade: f.grade, unidade: f.unidade,
      quantidade: f.quantidade, valorUnitario: f.valorUnitario, desconto: f.desconto, acrescimo: f.acrescimo,
      total: f.total, motivo: f.motivo,
    }));
    estado.fase = 'ativo';
    await gravarAgora(acrescentar ? 'restauracao-acrescentada' : 'restauracao');

    const ok = itens.length - new Set(resultado.falhas.map((f) => f.codigo + '|' + f.descricao)).size;
    log(`Restauração concluída: ${ok}/${itens.length} item(ns).`);
    mostrarResultado(ok, itens.length, resultado);
  }

  function mostrarResultado(ok, total, { falhas, avisosPreco, interrompido }) {
    const ui = estado.ui;
    if (!ui) return;
    const detalhes = [];
    falhas.forEach((f) => detalhes.push(`${f.codigo} — ${f.nome || f.descricao} (qtd ${String(f.quantidade).replace('.', ',')}): ${f.motivo}`));
    avisosPreco.forEach((p) => detalhes.push('Preço alterado no cadastro — ' + p));

    if (interrompido) {
      ui.aviso({
        tipo: 'alerta',
        texto: `Recuperação pausada: o sistema pediu uma confirmação. Conclua a janela aberta e continue.`,
        detalhes,
        acoes: [{ rotulo: 'Continuar recuperação', acao: () => retomarPendentes() }, { rotulo: 'Descartar pendentes', acao: () => descartarPendentes() }],
      });
    } else if (falhas.length) {
      ui.aviso({
        tipo: 'alerta',
        texto: `Venda recuperada parcialmente: ${ok} de ${total} item(ns). Confira os itens pendentes.`,
        detalhes,
        acoes: [{ rotulo: 'Tentar novamente', acao: () => retomarPendentes() }, { rotulo: 'Descartar pendentes', acao: () => descartarPendentes() }],
      });
    } else {
      ui.aviso({
        tipo: avisosPreco.length ? 'alerta' : 'info',
        texto: `Venda recuperada: ${total} item(ns) restaurado(s).` + (avisosPreco.length ? ' Há preço alterado no cadastro.' : ''),
        detalhes,
        acoes: [],
        fecharEm: avisosPreco.length ? 0 : 6000,
      });
    }
  }

  async function retomarPendentes() {
    if (estado.fase !== 'ativo' || !estado.pendentes.length) return;
    const itens = estado.pendentes.slice();
    estado.pendentes = [];
    estado.ui && estado.ui.limparAviso();
    await executarRestauracao(itens, { acrescentar: true });
  }

  async function descartarPendentes() {
    estado.pendentes = [];
    estado.ui && estado.ui.limparAviso();
    estado.assinaturaGravada = '';
    await gravarAgora('pendentes-descartados');
  }

  /** Venda não finalizada achada ao entrar sem F5: o operador decide. */
  function oferecerAnterior() {
    const itens = estado.anterior;
    if (!itens || !itens.length || !estado.ui) return;
    estado.ui.aviso({
      tipo: 'alerta',
      texto: `Há uma venda anterior não finalizada com ${itens.length} item(ns). Ela não foi recuperada automaticamente.`,
      detalhes: itens.map((s) => `${s.codigo} — ${s.nome || s.descricao} (qtd ${String(s.quantidade).replace('.', ',')})`),
      acoes: [
        { rotulo: 'Recuperar itens', acao: async () => {
          const lista = estado.anterior;
          estado.anterior = null;
          estado.ui.limparAviso();
          if (estado.fase === 'ativo' && lista && lista.length) await executarRestauracao(lista, { acrescentar: true });
        } },
        { rotulo: 'Descartar', acao: () => { estado.anterior = null; estado.ui.limparAviso(); } },
      ],
    });
  }

  // ------------------------------------------------------------------
  // Inicialização
  // ------------------------------------------------------------------
  async function iniciar(ui) {
    estado.ui = ui;
    vigiarFinalizacao();
    ui.status('carregando');
    ui.overlay('Carregando a venda…');
    try {
      await aguardarPonte();
      const hash = await identificarContexto();
      const slot = await reservarSlot(hash);
      estado.chave = hash + ':' + slot;

      let { registro, invalido } = await CxStorage.ler(estado.chave);
      if (invalido) {
        aviso('Venda salva em formato inválido: guardada para conferência e ignorada.');
        await CxStorage.arquivarInvalido(estado.chave);
      }

      if (registro && marcadaFinalizada()) {
        // A última venda desta aba foi finalizada (ex.: "Voltar" do comprovante).
        log('Última venda finalizada: a venda salva não é restaurada.');
        await CxStorage.remover(estado.chave).catch((e) => { aviso('Falha ao limpar a venda salva', e); });
        registro = null;
      } else if (registro && !foiRecarregamento()) {
        // Entrou no PDV sem F5 (menu, nova aba, navegador reaberto): não restaura
        // sozinho. A venda sai do armazenamento e fica só oferecida nesta página.
        estado.anterior = registro.itens.concat(registro.pendentes || []);
        await CxStorage.remover(estado.chave).catch((e) => { aviso('Falha ao limpar a venda salva', e); });
        log('Entrada sem F5: venda salva não restaurada automaticamente.');
        registro = null;
      }

      await rpc('aguardarOcioso').catch(() => {});
      const vivos = lerCarrinho() || [];

      const salvos = registro ? registro.itens.concat(registro.pendentes || []) : [];
      if (registro) { estado.venda = registro.venda || null; estado.registro = registro; }

      if (!salvos.length) {
        estado.fase = 'ativo';
        ui.overlay(null);
        await gravarAgora('inicio');
        ui.status(vivos.length ? 'salvo' : 'ocioso', Date.now());
        oferecerAnterior();
        return;
      }

      if (vivos.length === 0) {
        ui.overlay(null);
        await executarRestauracao(salvos);
        return;
      }

      // O servidor já tem itens nesta view (ex.: página restaurada do cache).
      if (assinatura(vivos) === assinatura(registro.itens) && !(registro.pendentes || []).length) {
        estado.fase = 'ativo';
        estado.assinaturaGravada = '';
        ui.overlay(null);
        await gravarAgora('inicio');
        return;
      }

      // Conflito raro: há itens na tela e uma venda salva diferente.
      // Não decidimos sozinhos para não duplicar nem perder itens.
      estado.fase = 'aguardando-decisao';
      ui.overlay(null);
      ui.aviso({
        tipo: 'alerta',
        texto: `Existe uma venda salva com ${salvos.length} item(ns) diferente da que está na tela.`,
        detalhes: salvos.map((s) => `${s.codigo} — ${s.nome || s.descricao} (qtd ${String(s.quantidade).replace('.', ',')})`),
        acoes: [
          { rotulo: 'Acrescentar itens salvos', acao: async () => { ui.limparAviso(); estado.registro = null; await executarRestauracao(salvos, { acrescentar: true }); } },
          { rotulo: 'Manter só a tela', acao: async () => { ui.limparAviso(); estado.fase = 'ativo'; estado.assinaturaGravada = ''; estado.pendentes = []; await gravarAgora('decisao-manter-tela'); } },
        ],
      });
    } catch (e) {
      aviso('Persistência desativada nesta página:', e);
      estado.fase = 'indisponivel';
      ui.overlay(null);
      ui.status('indisponivel', null, e.message);
    }
  }

  globalThis.CxCart = {
    iniciar,
    aoAjax,
    lerCarrinho,
    lerTotal,
    get fase() { return estado.fase; },
    // usado pelos testes
    _analisarDescricao: analisarDescricao,
  };
})();
