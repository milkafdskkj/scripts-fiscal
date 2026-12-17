// ==UserScript==
// @name         NF-e SEFAZ-GO - Requisição em massa por Inscrição Estadual
// @namespace    fiscal04
// @version      1.16
// @description  Pedidos de Entrada/Saída do mês para uma lista de IEs e download em massa pelo Histórico
// @match        https://nfeweb.sefaz.go.gov.br/*
// @exclude      https://nfeweb.sefaz.go.gov.br/*consulta-publica*
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        GM_deleteValue
// @updateURL    https://raw.githubusercontent.com/milkafdskkj/scripts-fiscal/main/nfe-sefaz-massa.user.js
// @downloadURL  https://raw.githubusercontent.com/milkafdskkj/scripts-fiscal/main/nfe-sefaz-massa.user.js
// ==/UserScript==

(function () {
  'use strict';

  // Ignora iframes pequenos (rastreadores etc.)
  if (window !== window.top && (window.innerWidth < 400 || window.innerHeight < 300)) return;

  /* =====================  CONFIG  ===================== */
  const CFG = {
    // Tela de consulta
    campoIE: '#cmpNumIeDest',
    campoDataIni: '#cmpDataInicial',
    campoDataFim: '#cmpDataFinal',            // id presumido (confirmado pelo funcionamento)
    botaoPesquisar: '#btnPesquisar',
    selectCanceladas: '#cmpExbNotasCanceladas',
    valorCanceladasSim: '2',                  // 1 = Não, 2 = Sim
    // Resultado / download
    botaoBaixarTodos: '.btn-download-all',
    radioDownload: 'input[name="downloadOption"]',
    textoRadioDownload: /documentos\s+e\s+eventos/i,
    botaoBaixarModal: '#dnwld-all-btn-ok',
    textoNovaConsulta: /nova consulta/i,
    textoHistorico: /hist[óo]rico de downloads/i,
    // Tempos (ms)
    esperaCurta: 400,
    esperaFormulario: 1000,
    esperaPagina: 2000,
    esperaAposBaixar: 2500,
    esperaEntreDownloads: 1200,
    esperaHistorico: 30000,                   // se houver pedidos ainda sem botão de download: espera e atualiza
    maxRodadasHistorico: 20,
    timeoutElemento: 15000,
    timeoutResultado: 45000,
    maxTentativas: 3,            // vezes que a mesma IE/tipo pode ser pesquisada antes de virar falha
    timeoutCloudflare: 90000,
  };
  /* ==================================================== */

  const TIPOS = { '0': 'Entrada', '1': 'Saída' };
  /* Lista de empresas (IE -> razão social; usada no relatório e na lista do painel).
     NÃO fica no código: cada navegador guarda a sua, cadastrada no botão "Empresas" do painel. */
  const KEY_EMP = 'nfe_massa_empresas';
  let EMPRESAS = GM_getValue(KEY_EMP, null) || {};
  const nomeEmpresa = (ie) => EMPRESAS[String(ie).replace(/\D/g, '').replace(/^0+/, '')] || '';
  const KEY = 'nfe_massa_estado';
  const KEY_H = 'nfe_massa_hist';
  const KEY_POS = 'nfe_massa_pos';
  const KEY_MIN = 'nfe_massa_min';
  const KEY_LOG = 'nfe_massa_log';
  const KEY_REQ = 'nfe_massa_solicitadas';
  const KEY_SIZE = 'nfe_massa_tam';
  const KEY_REL = 'nfe_massa_relatorio';
  const KEY_TIPOS = 'nfe_massa_tipos';     // último Entradas/Saídas escolhido
  const KEY_ULT = 'nfe_massa_ultima';      // resultado da última rodada (lista do painel)
  const KEY_URL = 'nfe_massa_url_consulta'; // endereço da tela de consulta (para voltar a ela de qualquer tela)

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const $ = (s, root = document) => root.querySelector(s);
  const $$ = (s, root = document) => [...root.querySelectorAll(s)];
  const soDigitos = (s) => s.replace(/\D+/g, '');
  const dd = (n) => String(n).padStart(2, '0');
  const visivel = (el) => !!el && !!(el.offsetWidth || el.offsetHeight || el.getClientRects().length);

  class Cancelado extends Error {}
  let rodando = false;     // há um laço em execução nesta página
  let cancelar = false;    // pedido de parada
  let modo = null;         // 'main' | 'hist'

  /* ------------------------------ estado ------------------------------ */
  const getEstado = () => GM_getValue(KEY, null);
  const setEstado = (e) => GM_setValue(KEY, e);
  const limparEstado = () => GM_deleteValue(KEY);
  const getHist = () => GM_getValue(KEY_H, null);
  const setHist = (h) => GM_setValue(KEY_H, h);
  const limparHist = () => GM_deleteValue(KEY_H);

  function checar() {
    if (cancelar) throw new Cancelado('Cancelado');
    const s = modo === 'hist' ? getHist() : getEstado();
    if (!s || s.status !== 'rodando') throw new Cancelado('Cancelado');
  }
  const pausa = async (ms) => { await sleep(ms); checar(); };

  // Toda gravação do laço passa por aqui: relê o estado atual e nunca "ressuscita" um estado parado
  function salvar(mutador) {
    const e = getEstado();
    if (!e || e.status !== 'rodando') throw new Cancelado('Cancelado');
    mutador(e);
    setEstado(e);
    mostrarFila(e);
    atualizarUI();
    return e;
  }
  function salvarH(mutador) {
    const h = getHist();
    if (!h || h.status !== 'rodando') throw new Cancelado('Cancelado');
    mutador(h);
    setHist(h);
    return h;
  }

  // Guarda o resultado de cada IE por tipo (ok | vazio | duplicado | falha) para o relatório final.
  // Chamado dentro de avancar(), enquanto fila[0] e req ainda apontam para o pedido atual.
  function marcar(s, status) {
    const ie = s.fila[0], v = s.tipos[s.req];
    s.res = s.res || {};
    (s.res[ie] = s.res[ie] || {})[v] = status;
  }

  function avancar(s, status) {
    if (status) marcar(s, status);
    s.req += 1;
    s.tentativa = null;
    if (s.req >= s.tipos.length) { s.fila.shift(); s.req = 0; }
  }
  function registrarFalha(s, ie, nome) {
    (s.falhas = s.falhas || []).push(`${ie} (${nome})`);
    s.falhasIE = s.falhasIE || [];
    if (!s.falhasIE.includes(ie)) s.falhasIE.push(ie);
  }

  async function waitFor(fn, nome, timeout = CFG.timeoutElemento) {
    const t0 = Date.now();
    while (Date.now() - t0 < timeout) {
      checar();
      const el = fn();
      if (el) return el;
      await sleep(150);
    }
    throw new Error('Não encontrou: ' + nome);
  }

  function setValor(el, valor) {
    el.focus();
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
    setter.call(el, valor);
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
  }

  function marcarRadio(r) {
    r.click();
    if (!r.checked) {
      r.checked = true;
      r.dispatchEvent(new Event('input', { bubbles: true }));
      r.dispatchEvent(new Event('change', { bubbles: true }));
    }
  }

  /* ------------------------------ período ------------------------------ */
  const periodoDe = (e) => ({ ano: e.ano, mes: e.mes, ultimo: new Date(e.ano, e.mes + 1, 0).getDate() });
  const fmtData = (dia, per) => `${dd(dia)}/${dd(per.mes + 1)}/${per.ano}`;
  const fmt8 = (dia, per) => `${dd(dia)}${dd(per.mes + 1)}${per.ano}`;

  // "10" ou "10/2026". Sem ano: usa o ano corrente, ou o anterior se o mês ainda não chegou
  function lerPeriodo() {
    const txt = ($('#nfe-mes').value || '').trim();
    const m = txt.match(/^(\d{1,2})(?:\D+(\d{4}))?$/);
    if (!m) return null;
    const mes = Number(m[1]);
    if (mes < 1 || mes > 12) return null;
    const hoje = new Date();
    const ano = m[2] ? Number(m[2]) : (mes > hoje.getMonth() + 1 ? hoje.getFullYear() - 1 : hoje.getFullYear());
    return { ano, mes: mes - 1, ultimo: new Date(ano, mes, 0).getDate() };
  }

  const mesAnteriorPadrao = () => {
    const h = new Date();
    return dd(new Date(h.getFullYear(), h.getMonth() - 1, 1).getMonth() + 1);
  };

  /* ------------------------------ IEs solicitadas (filtro do download) ------------------------------ */
  const normIE = (s) => String(s).replace(/\D/g, '').replace(/^0+/, '');
  const chavePeriodo = (per) => `${dd(per.mes + 1)}${per.ano}`;

  // Guarda as IEs pedidas no mês (acumula entre rodadas do mesmo mês; muda de mês = recomeça)
  function registrarSolicitadas(per, lista) {
    const atual = GM_getValue(KEY_REQ, null);
    const chave = chavePeriodo(per);
    const ies = atual && atual.chave === chave ? atual.ies : [];
    const ja = new Set(ies.map(normIE));
    lista.forEach((ie) => { if (!ja.has(normIE(ie))) { ies.push(ie); ja.add(normIE(ie)); } });
    GM_setValue(KEY_REQ, { chave, ies });
  }

  function solicitadasDoPeriodo(per) {
    const a = GM_getValue(KEY_REQ, null);
    return a && a.chave === chavePeriodo(per) ? a.ies : [];
  }

  /* ------------------------------ calendário / datas ------------------------------ */
  const calendarioVisivel = () => {
    const c = $('#ui-datepicker-div');
    return c && getComputedStyle(c).display !== 'none' ? c : null;
  };

  // Confere se o calendário na tela está ancorado no campo que queremos (o calendário é um só e muda de dono)
  const calendarioDoCampo = (cal, campo) => {
    const a = cal.getBoundingClientRect();
    const b = campo.getBoundingClientRect();
    return Math.abs(a.left - b.left) < 80 && a.top >= b.top - 5;
  };

  async function fecharCalendario() {
    document.body.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
    const t0 = Date.now();
    while (calendarioVisivel() && Date.now() - t0 < 1500) await pausa(100);
  }

  async function abrirCalendario(campo, rotulo) {
    await waitFor(() => campo.classList.contains('hasDatepicker') || null, 'calendário inicializado em ' + rotulo, 8000)
      .catch((err) => { if (err instanceof Cancelado) throw err; });

    const aberto0 = calendarioVisivel();
    if (aberto0) {
      if (calendarioDoCampo(aberto0, campo)) return aberto0;
      await fecharCalendario();
    }

    const acoes = [
      () => { campo.blur(); campo.focus(); },
      () => campo.click(),
      () => { campo.blur(); campo.focus(); },
      () => campo.click(),
    ];
    for (const acao of acoes) {
      const aberto = calendarioVisivel();
      if (aberto) return aberto;
      acao();
      const t0 = Date.now();
      while (Date.now() - t0 < 900) {
        const c = calendarioVisivel();
        if (c) return c;
        await pausa(100);
      }
    }
    throw new Error('Não encontrou: calendário de ' + rotulo);
  }

  // Aceita qualquer formato comum (01/10/2026, 1/10/2026, 01/10/26, 01102026, 2026-10-01...)
  function dataConfere(v, dia, per) {
    const d = String(v).replace(/\D/g, '');
    const yyyy = String(per.ano);
    return [fmt8(dia, per), `${dd(dia)}${dd(per.mes + 1)}${yyyy.slice(2)}`, `${dia}${per.mes + 1}${yyyy}`, `${yyyy}${dd(per.mes + 1)}${dd(dia)}`].includes(d);
  }

  const DIAS = 'td[data-handler="selectDay"]:not(.ui-datepicker-other-month)';

  async function clicarDiaNoCalendario(campo, dia, per, rotulo) {
    const cal = await abrirCalendario(campo, rotulo);
    const celula = await waitFor(() => $(DIAS, cal), 'dias do calendário');
    const atual = Number(celula.dataset.year) * 12 + Number(celula.dataset.month);
    const diff = per.ano * 12 + per.mes - atual;
    for (let i = 0; i < Math.abs(diff); i++) {
      const btn = $(diff < 0 ? '.ui-datepicker-prev' : '.ui-datepicker-next', cal);
      if (!btn) throw new Error('Botão de mês do calendário não encontrado');
      btn.click();
      await pausa(250);
    }
    const link = await waitFor(
      () => $$(DIAS + ' a', cal).find((a) => a.textContent.trim() === String(dia)),
      'dia ' + dia + ' no calendário'
    );
    link.click();
    return link;
  }

  // Define uma data digitando direto no campo (método que sempre funcionou);
  // o calendário fica só como reserva, caso a digitação não seja aceita
  async function definirData(seletor, dia, per, rotulo) {
    const campo = await waitFor(() => $(seletor), rotulo);
    if (dataConfere(campo.value, dia, per)) return;

    setValor(campo, fmtData(dia, per));
    campo.blur();
    await fecharCalendario();
    await pausa(CFG.esperaCurta);
    if (dataConfere(campo.value, dia, per)) { log(`${rotulo}: ${campo.value}`); return; }

    log(`${rotulo}: digitação não aceita ("${campo.value}"), tentando pelo calendário`);
    try {
      await clicarDiaNoCalendario(campo, dia, per, rotulo);
    } catch (err) {
      if (err instanceof Cancelado) throw err;
    }
    await pausa(750);
    if (dataConfere(campo.value, dia, per)) { log(`${rotulo}: ${campo.value} (calendário)`); return; }
    throw new Error(`${rotulo} ficou "${campo.value}" (esperado ${fmtData(dia, per)})`);
  }


  // Ordem importa: o site mantém a data inicial perto da final (padrão = hoje menos 30 dias).
  // Fixando a FINAL primeiro, a inicial do dia 1 cabe na janela. As duas são conferidas no fim.
  async function definirPeriodo(per) {
    for (let rodada = 1; rodada <= 3; rodada++) {
      await definirData(CFG.campoDataFim, per.ultimo, per, 'Data final');
      await definirData(CFG.campoDataIni, 1, per, 'Data inicial');
      await pausa(300);
      if (periodoOk(per)) return;
      const i = $(CFG.campoDataIni), f = $(CFG.campoDataFim);
      log(`Datas divergentes: "${i && i.value}" a "${f && f.value}" (rodada ${rodada}/3)`);
    }
    throw new Error('Não consegui fixar o período ' + fmtData(1, per) + ' a ' + fmtData(per.ultimo, per));
  }

  function periodoOk(per) {
    const i = $(CFG.campoDataIni), f = $(CFG.campoDataFim);
    return !!i && !!f && dataConfere(i.value, 1, per) && dataConfere(f.value, per.ultimo, per);
  }

  /* ------------------------------ consulta e download ------------------------------ */
  const btnTodos = () => { const b = $(CFG.botaoBaixarTodos); return visivel(b) ? b : null; };
  const btnModal = () => { const b = $(CFG.botaoBaixarModal); return visivel(b) ? b : null; };
  const btnNova = () => $$('button').find((b) => visivel(b) && CFG.textoNovaConsulta.test(b.textContent));
  const btnHistorico = () => $$('button, a').find((b) => visivel(b) && CFG.textoHistorico.test(b.textContent));

  // Telas que só têm "Voltar" (history.go(-1)): mensagem de erro, "sem resultados" etc.
  const btnVoltar = () => $$('button').find((b) => visivel(b) && /^voltar$/i.test(b.textContent.trim()) &&
    /history\.go|progress-on-click/.test((b.getAttribute('onclick') || '') + ' ' + b.className));
  const telaDeErro = () => !!btnVoltar() && !$(CFG.campoIE) && !btnNova() && !btnTodos();

  // Texto da mensagem que está junto do botão "Voltar" (sem o menu lateral do site)
  function mensagemDaTela() {
    const b = btnVoltar();
    let cur = b && b.parentElement;
    for (let i = 0; i < 4 && cur && cur !== document.body; i++, cur = cur.parentElement) {
      const t = (cur.innerText || '').replace(/\s+/g, ' ').replace(/voltar/gi, '').trim();
      if (t.length > 15) return t.slice(0, 160);
    }
    return (document.body.innerText || '').replace(/\s+/g, ' ').trim().slice(0, 160);
  }
  const RE_IE_INVALIDA = /inscri[çc][ãa]o\s+estadual\s+inv[áa]lida/i;
  const RE_SEM_RESULTADOS = /sem\s+resultados?/i;
  const RE_DUPLICADO = /j[aá]\s+existe\s+um\s+arquivo\s+com\s+os\s+mesmos\s+par[aâ]metros/i;
  const PAINEIS = '#nfe-box, #nfe-rel, #nfe-emp';
  // Elementos visíveis do SITE com o texto procurado. O painel do script fica de fora: com o Log aberto,
  // as linhas "Sem resultados: ..." de empresas anteriores eram lidas como se fossem a resposta do site.
  // A mensagem pode vir quebrada em tags (<b>Sem</b> Resultados), por isso também testa o elemento pai.
  function textosDoSite(re) {
    const achados = [];
    const w = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    let n;
    while ((n = w.nextNode())) {
      let el = n.parentElement;
      if (!el || el.closest(PAINEIS) || /^(SCRIPT|STYLE|TEXTAREA|NOSCRIPT)$/.test(el.tagName)) continue;
      if (!re.test(n.nodeValue || '')) {
        if (!el.parentElement || !re.test(el.parentElement.innerText || '')) continue;
        el = el.parentElement;
      }
      if (visivel(el) && !achados.includes(el)) achados.push(el);
    }
    return achados;
  }
  const textoNovo = (re) => textosDoSite(re).some((el) => !el.hasAttribute('data-nfe-velho'));
  const textosIEInvalida = () => textosDoSite(RE_IE_INVALIDA);
  const ieInvalida = () => textoNovo(RE_IE_INVALIDA);
  const semResultados = () => textoNovo(RE_SEM_RESULTADOS);
  const erroDuplicado = () => textoNovo(RE_DUPLICADO);
  // marca mensagens que já estavam na tela, para não confundir com o resultado da próxima pesquisa
  const marcarMensagensVelhas = () => [RE_IE_INVALIDA, RE_SEM_RESULTADOS, RE_DUPLICADO]
    .forEach((re) => textosDoSite(re).forEach((el) => el.setAttribute('data-nfe-velho', '1')));

  // Texto que acompanha um radio (label que o envolve, texto ao lado ou label[for])
  function textoDoRadio(r) {
    const lab = r.closest('label');
    if (lab) return lab.textContent;
    let t = '';
    let n = r.nextSibling;
    while (n && !(n.nodeType === 1 && n.tagName === 'INPUT')) { t += n.textContent; n = n.nextSibling; }
    if (t.trim()) return t;
    const porFor = r.id && $(`label[for="${r.id}"]`);
    if (porFor) return porFor.textContent;
    return r.parentElement ? r.parentElement.textContent : '';
  }

  // Só radios visíveis (modal aberto); value 0 = "Baixar documentos e eventos"
  const acharRadioDownload = () => {
    const visiveis = $$(CFG.radioDownload).filter(visivel);
    return visiveis.find((r) => CFG.textoRadioDownload.test(textoDoRadio(r))) || visiveis.find((r) => r.value === '0');
  };

  const ehDocEventos = (r) => CFG.textoRadioDownload.test(textoDoRadio(r)) || r.value === '0';
  const radioMarcado = () => $$(CFG.radioDownload).filter(visivel).find((r) => r.checked);
  const docEventosMarcado = () => { const r = radioMarcado(); return !!r && ehDocEventos(r); };

  // Marca "Baixar documentos e eventos" e confere que CONTINUA marcado: o modal pode ser redesenhado
  // quando o "N° notas" carrega, voltando para "Baixar somente documentos" (o padrão do site)
  async function garantirDocumentosEEventos() {
    for (let i = 0; i < 6; i++) {
      const radio = await waitFor(acharRadioDownload, 'opção "Baixar documentos e eventos"');   // sempre busca de novo
      if (!radio.checked) marcarRadio(radio);
      await pausa(350);
      if (!docEventosMarcado()) continue;
      await pausa(500);                       // estabilidade: confere outra vez depois de um instante
      if (docEventosMarcado()) return;
    }
    throw new Error('Não consegui manter "Baixar documentos e eventos" marcado');
  }

  /* ------------------------------ Cloudflare ------------------------------ */
  const CF_WIDGET = '.cf-turnstile, input[name="cf-turnstile-response"], iframe[src*="challenges.cloudflare.com"]';
  let cfVisto = false;                        // já vi o widget nesta página?

  // Token da verificação (vazio enquanto o Cloudflare ainda não confirmou)
  const tokenCF = () => {
    const i = $$('input[name="cf-turnstile-response"]').find((x) => x.value && x.value.length > 20);
    return i ? i.value : '';
  };

  // Desafio de página inteira ("Just a moment..."): a página do serviço ainda nem carregou
  const desafioCF = () => /just a moment|um momento|attention required|checking your browser/i.test(document.title || '') ||
    !!$('#challenge-running, #challenge-stage, #cf-challenge-running, .cf-browser-verification, #challenge-form, #cf-please-wait');

  // Espera o Cloudflare confirmar sozinho (desafio da página e/ou widget Turnstile).
  // folga = quanto esperar o widget aparecer (0 = só confere se já está na tela)
  async function aguardarCloudflare({ folga = 2000 } = {}) {
    const esperar = async (cond, nome) => {
      try {
        await waitFor(cond, nome, CFG.timeoutCloudflare);
      } catch (err) {
        if (err instanceof Cancelado) throw err;
        throw new Error('O Cloudflare não confirmou a tempo (se aparecer a caixinha, clique nela)');
      }
    };

    if (desafioCF()) {
      log('Cloudflare verificando a página...');
      await esperar(() => !desafioCF(), 'desafio do Cloudflare');
      await pausa(CFG.esperaPagina);
    }

    const t0 = Date.now();
    while (!$(CF_WIDGET) && Date.now() - t0 < folga) await pausa(200);
    if (!$(CF_WIDGET)) return;
    cfVisto = true;
    if (tokenCF()) return;

    log('Aguardando verificação do Cloudflare...');
    await esperar(tokenCF, 'verificação do Cloudflare');
    log('Cloudflare verificado');
    await pausa(CFG.esperaCurta);
  }

  // Depois de usar o token (clique de download), o widget pode se renovar: se renovar, espera o novo;
  // se não mudar em 3 s, entende que o token continua valendo e segue
  async function aguardarRenovacaoCF(tokenAntes) {
    if (!tokenAntes) return;
    const t0 = Date.now();
    while (Date.now() - t0 < 3000) {
      if (tokenCF() !== tokenAntes) { await aguardarCloudflare({ folga: 0 }); return; }
      await pausa(200);
    }
  }

  // "Exibir notas canceladas" = Sim (confere o valor de verdade; é chamado de novo logo antes de pesquisar)
  async function garantirCanceladasSim() {
    const sel = await waitFor(() => $(CFG.selectCanceladas), 'select de notas canceladas');
    if (sel.value !== CFG.valorCanceladasSim) {
      sel.value = CFG.valorCanceladasSim;
      sel.dispatchEvent(new Event('input', { bubbles: true }));
      sel.dispatchEvent(new Event('change', { bubbles: true }));
      await pausa(200);
    }
    if (sel.value !== CFG.valorCanceladasSim) throw new Error('Não consegui marcar "Exibir notas canceladas" = Sim');
  }

  async function preparar(ie, valorTipo, nomeTipo, per) {
    const campoIE = await waitFor(() => $(CFG.campoIE), 'campo da IE');
    await pausa(CFG.esperaFormulario);
    setValor(campoIE, ie);
    await pausa(CFG.esperaCurta);

    await definirPeriodo(per);

    await garantirCanceladasSim();

    const radio = await waitFor(() => $(`input[name="cmpTipoNota"][value="${valorTipo}"]`), 'radio ' + nomeTipo);
    marcarRadio(radio);
    await pausa(CFG.esperaCurta);
    if (!radio.checked) throw new Error('Radio ' + nomeTipo + ' não marcou');
  }

  let voltasSeguidas = 0;

  async function faseConsulta(e) {
    const ie = e.fila[0];
    const valor = e.tipos[e.req];
    const nome = TIPOS[valor];
    const per = periodoDe(e);

    // Se ainda estamos numa tela de resultado/erro, volta por "Nova Consulta" ou, na falta dela, por "Voltar"
    if ($(CFG.campoIE)) {
      voltasSeguidas = 0;
      GM_setValue(KEY_URL, location.href);
    } else {
      const nc = btnNova() || btnVoltar();
      if (nc && voltasSeguidas++ < 3) {
        log('Voltando para a consulta...');
        nc.click();
        await pausa(CFG.esperaPagina);
        return;
      }
      const url = GM_getValue(KEY_URL, '');
      if (!nc && url && location.href !== url) {
        log('Abrindo a tela de consulta...');
        location.href = url;                  // a página troca e o script retoma sozinho
        await pausa(15000);
        return;
      }
      if (!nc) throw new Error('Abra a tela "Consulta de Notas Recebidas" e clique em Iniciar');
    }

    const feito = e.res && e.res[ie] && e.res[ie][valor];
    if (feito && feito !== 'falha') {
      log(`IE ${ie} - ${nome} já feito nesta rodada (${feito}), pulando`);
      salvar((s) => { avancar(s, feito); s.fase = 'consulta'; });
      return;
    }

    // Trava de segurança: a mesma IE/tipo não pode ser pesquisada sem parar
    const chave = ie + '|' + valor;
    const tent = salvar((s) => {
      if (!s.tentativa || s.tentativa.chave !== chave) s.tentativa = { chave, n: 0 };
      s.tentativa.n += 1;
    }).tentativa.n;
    if (tent > CFG.maxTentativas) {
      log(`IE ${ie} (${nome}) pesquisada ${CFG.maxTentativas} vezes sem resposta reconhecida - marcando como falha e seguindo`);
      salvar((s) => { registrarFalha(s, ie, nome); avancar(s, 'falha'); s.fase = 'consulta'; });
      return;
    }

    log(`(${e.total - e.fila.length + 1}/${e.total}) IE ${ie} - ${nome}` + (tent > 1 ? ` (tentativa ${tent})` : ''));
    await preparar(ie, valor, nome, per);
    const pesquisar = await waitFor(() => { const b = $(CFG.botaoPesquisar); return visivel(b) ? b : null; }, 'botão Pesquisar');
    await aguardarCloudflare();
    await waitFor(() => !pesquisar.disabled, 'botão Pesquisar habilitado', CFG.timeoutCloudflare);
    if (!periodoOk(per)) throw new Error('As datas mudaram antes de pesquisar (esperado ' + fmtData(1, per) + ' a ' + fmtData(per.ultimo, per) + ')');
    await garantirCanceladasSim();            // o site pode ter voltado para "Não": confere de novo
    const tipoMarcado = $('input[name="cmpTipoNota"]:checked');
    if (!tipoMarcado || tipoMarcado.value !== valor) throw new Error(`O tipo ${nome} mudou antes de pesquisar`);
    salvar((s) => { s.fase = 'baixar'; });   // marca antes do clique: se a página recarregar, retoma daqui
    marcarMensagensVelhas();
    pesquisar.click();
    await pausa(CFG.esperaCurta);
  }

  async function faseBaixar(e) {
    const ie = e.fila[0];
    const nome = TIPOS[e.tipos[e.req]];

    // Espera o resultado: ou "Baixar todos os arquivos", ou "Sem Resultados!"
    let achou;
    try {
      achou = await waitFor(() => (ieInvalida() ? 'invalida' : btnTodos() ? 'arquivos' : semResultados() ? 'vazio' : telaDeErro() ? 'erro' : null), 'resultado da pesquisa', CFG.timeoutResultado);
    } catch (err) {
      if (err instanceof Cancelado) throw err;
      log(`Nem arquivos nem "Sem Resultados" para ${ie} (${nome}) - seguindo`);
      salvar((s) => { registrarFalha(s, ie, nome); avancar(s, 'falha'); s.fase = 'consulta'; });
      return;
    }

    if (achou === 'invalida') {
      log(`Inscrição Estadual inválida no site: ${ie} (${nome})`);
      salvar((s) => { (s.invalidas = s.invalidas || []).push(`${ie} (${nome})`); avancar(s, 'invalida'); s.fase = 'consulta'; });
      return;
    }

    if (achou === 'vazio') {
      log(`Sem resultados: ${ie} (${nome})`);
      salvar((s) => { (s.vazios = s.vazios || []).push(`${ie} (${nome})`); avancar(s, 'vazio'); s.fase = 'consulta'; });
      return;
    }

    if (achou === 'erro') {
      if (erroDuplicado()) {
        log(`Pedido já em processamento: ${ie} (${nome}) - segue para o próximo`);
        salvar((s) => { (s.duplicados = s.duplicados || []).push(`${ie} (${nome})`); avancar(s, 'duplicado'); s.fase = 'consulta'; });
      } else {
        log(`Tela de erro em ${ie} (${nome}): "${mensagemDaTela()}"`);
        salvar((s) => { registrarFalha(s, ie, nome); avancar(s, 'falha'); s.fase = 'consulta'; });
      }
      return;                                 // a consulta seguinte volta pelo botão "Voltar"
    }

    btnTodos().click();
    log('1/3 "Baixar todos os arquivos" clicado');

    await pausa(CFG.esperaCurta);
    await garantirDocumentosEEventos();
    log('2/3 Marcada: ' + textoDoRadio(radioMarcado()).trim().replace(/\s+/g, ' '));

    const ok = await waitFor(btnModal, 'botão Baixar do modal');
    if (!docEventosMarcado()) await garantirDocumentosEEventos();   // última conferência antes de confirmar
    salvar((s) => { s.fase = 'nova'; });
    ok.click();
    log('3/3 "Baixar" confirmado');
    await pausa(CFG.esperaCurta);
  }

  async function faseNova() {
    await pausa(CFG.esperaAposBaixar);
    const alvo = await waitFor(() => (erroDuplicado() ? 'duplicado' : telaDeErro() ? 'erro' : btnNova()), 'Nova Consulta', CFG.timeoutResultado);

    if (alvo === 'duplicado') {
      const atual = getEstado();
      const rotulo = `${atual.fila[0]} (${TIPOS[atual.tipos[atual.req]]})`;
      log(`Já existe pedido igual em processamento: ${rotulo} - segue para o próximo`);
      salvar((s) => { (s.duplicados = s.duplicados || []).push(rotulo); avancar(s, 'duplicado'); s.fase = 'consulta'; });
      return;
    }

    if (alvo === 'erro') {
      const atual = getEstado();
      const ie = atual.fila[0];
      const nome = TIPOS[atual.tipos[atual.req]];
      log(`Tela de erro depois de pedir ${ie} (${nome}): "${mensagemDaTela()}"`);
      salvar((s) => { registrarFalha(s, ie, nome); avancar(s, 'falha'); s.fase = 'consulta'; });
      return;
    }

    const e = salvar((s) => { avancar(s, 'ok'); s.fase = 'consulta'; });
    if (!e.fila.length) return;               // acabou: fica na página de requisições
    alvo.click();
    log('4/4 "Nova Consulta" clicado');
    await pausa(CFG.esperaPagina);
  }

  // A fase salva ('baixar' / 'nova') só vale na tela de resultado. Se o processo foi parado e a página
  // recarregada, ou o usuário mudou de tela, a fase antiga deixava o script esperando um botão que não existe.
  // O "Sem Resultados!" e o "IE inválida" aparecem na própria tela do formulário. Antes (v1.11 a v1.15),
  // ter o campo da IE na tela fazia o script achar que a pesquisa não tinha sido feita: ele refazia a
  // mesma IE, recebia "Sem Resultados" de novo, a página recarregava e o ciclo se repetia.
  async function ajustarFaseATela() {
    const e = getEstado();
    if (!e || !e.fila.length || e.fase === 'consulta') return;
    const temResultado = () => !!btnTodos() || !!btnModal() || !!btnNova() || semResultados() || erroDuplicado() || ieInvalida() || telaDeErro();
    // dá um tempo para a resposta terminar de aparecer depois do recarregamento
    const t0 = Date.now();
    while (!temResultado() && Date.now() - t0 < 5000) { checar(); await sleep(250); }
    if (temResultado()) return;                      // a resposta está na tela: segue de onde parou
    const nome = TIPOS[e.tipos[e.req]];
    if (e.fase === 'nova') {
      // o "Baixar" do modal já tinha sido clicado: o pedido foi feito, segue para o próximo
      salvar((s) => { avancar(s, 'ok'); s.fase = 'consulta'; });
      log(`Retomando: pedido de ${e.fila[0]} (${nome}) já tinha sido enviado, seguindo para o próximo`);
    } else {
      salvar((s) => { s.fase = 'consulta'; });
      log(`Retomando: refazendo a pesquisa de ${e.fila[0]} (${nome})`);
    }
  }

  async function executar() {
    if (rodando) return;
    rodando = true;
    cancelar = false;
    modo = 'main';
    try {
      await ajustarFaseATela();
      while (true) {
        checar();
        const e = getEstado();
        if (!e.fila.length) {
          const vazios = e.vazios || [], dups = e.duplicados || [], falhas = e.falhas || [];
          log(`Pedidos concluídos. Sem movimento: ${vazios.length}` + (vazios.length ? ' (' + vazios.join(', ') + ')' : ''));
          if (dups.length) log('Já estavam em processamento: ' + dups.join(', '));
          if (falhas.length) log('Falhas (continuam na lista): ' + falhas.join(', '));
          GM_setValue(KEY_ULT, { res: e.res || {}, tipos: e.tipos, ano: e.ano, mes: e.mes, fila: [] });
          const texto = montarRelatorio(e, false);
          GM_setValue(KEY_REL, { texto, quando: Date.now() });
          mostrarRelatorio(texto);
          log('Relatório final pronto (botão "Relatório" abre de novo).');
          log('Quando os arquivos estiverem prontos, clique em "Baixar todos".');
          const restantes = e.falhasIE || [];
          limparEstado();
          $('#nfe-ies').value = restantes.join('\n');
          break;
        }
        if (e.fase === 'baixar') await faseBaixar(e);
        else if (e.fase === 'nova') await faseNova();
        else await faseConsulta(e);
      }
    } catch (err) {
      if (!(err instanceof Cancelado)) {
        const e = getEstado();
        if (e && e.status === 'rodando') { e.status = 'pausado'; setEstado(e); }
        log('Pausei: ' + err.message + '. Corrija a tela e clique em Iniciar para continuar.');
      }
    } finally {
      rodando = false;
      cancelar = false;
      modo = null;
      atualizarUI();
    }
  }

  /* ------------------------------ Baixar todos (Histórico) ------------------------------ */
  let tentativasNova = 0;
  const reNome = /(\d{6,14})_(\d{8})_(\d{8})_(\d+)/;
  const rotuloDe = (el) => [el.innerText, el.value, el.title, el.getAttribute('aria-label'), el.getAttribute('href')].filter(Boolean).join(' ');

  const controleOk = (c) => visivel(c) && !c.disabled && !c.classList.contains('bottom-btn-fixed') &&
    (/baixar|download|\.zip|\.xml/i.test(rotuloDe(c)) || !!c.querySelector('[class*="download"], [class*="fa-down"], [class*="glyphicon-save"]') || /download/i.test(c.className));

  // Todos os textos da tela no formato IE_DDMMAAAA_DDMMAAAA_ID
  function acharPedidos() {
    const achados = [];
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    let n;
    while ((n = walker.nextNode())) {
      const m = reNome.exec(n.nodeValue || '');
      const el = n.parentElement;
      if (!m || !el || !visivel(el) || el.closest('#nfe-box')) continue;
      achados.push({ el, nome: m[0], ie: m[1], ini: m[2], fim: m[3], id: m[4] });
    }
    return achados;
  }

  // Controle de download da linha daquele pedido (sobe só enquanto o bloco tiver um único pedido)
  function controleDoPedido(el) {
    const proprio = el.closest('a, button');
    if (proprio && controleOk(proprio)) return proprio;
    let cur = el;
    for (let i = 0; i < 8 && cur && cur !== document.body; i++, cur = cur.parentElement) {
      const nomes = new Set((cur.innerText || '').match(/\d{6,14}_\d{8}_\d{8}_\d+/g) || []);
      if (nomes.size > 1) return null;        // subiu demais: já pegou outra linha
      const c = $$('a, button, input[type="button"], input[type="submit"]', cur).filter(controleOk);
      if (c.length) return c[0];
    }
    return null;
  }

  const btnProxima = () => $$('a, button').find((b) => visivel(b) && !b.disabled &&
    !/disabled/i.test((b.className || '') + ' ' + ((b.parentElement && b.parentElement.className) || '')) &&
    /^(pr[oó]xim[ao]?|next|›|»)$/i.test((b.textContent || '').trim()));

  async function histIr() {
    const b = btnHistorico();
    if (!b) {
      const nc = btnNova();
      if (nc && !$(CFG.campoIE) && tentativasNova++ < 3) {
        log('Voltando para achar o Histórico...');
        nc.click();
        await pausa(CFG.esperaPagina);
        return;
      }
      if ($(CFG.campoIE) || nc) throw new Error('Não achei o botão "Histórico de Downloads de XMLs"');
      log('Sem botão de Histórico aqui: assumindo que já estou na tela do histórico');
      salvarH((h) => { h.fase = 'baixar'; });
      return;
    }
    salvarH((h) => { h.fase = 'baixar'; h.rodadas = 0; });   // marca antes do clique (a página muda)
    log('Abrindo o Histórico de Downloads de XMLs...');
    b.click();
    await pausa(CFG.esperaPagina);
  }

  async function histBaixar() {
    await pausa(CFG.esperaPagina);
    await aguardarCloudflare();               // o histórico só libera a lista/os downloads depois do Cloudflare
    const h0 = getHist();
    const baixados = new Set(h0.baixados || []);

    await waitFor(() => (acharPedidos().length ? true : null), 'pedidos no histórico', 10000)
      .catch((err) => { if (err instanceof Cancelado) throw err; });
    const todos = acharPedidos();
    if (!todos.length) log('Não vi nenhum nome no padrão IE_DDMMAAAA_DDMMAAAA_ID nesta tela');

    // Só o mês inteiro (dia 1 ao último dia) E só as IEs que foram pedidas (o nome começa pela IE)
    const ies = new Set((h0.ies || []).map(normIE));
    const noPeriodo = (x) => x.ini === h0.ini && x.fim === h0.fim;
    const doMes = todos.filter((x) => noPeriodo(x) && ies.has(normIE(x.ie)));
    const ignPeriodo = todos.filter((x) => !noPeriodo(x)).map((x) => x.nome);
    const ignLista = todos.filter((x) => noPeriodo(x) && !ies.has(normIE(x.ie))).map((x) => x.nome);
    salvarH((s) => {
      s.ignPeriodo = [...new Set([...(s.ignPeriodo || []), ...ignPeriodo])];
      s.ignLista = [...new Set([...(s.ignLista || []), ...ignLista])];
      s.vistas = [...new Set([...(s.vistas || []), ...doMes.map((x) => normIE(x.ie))])];
    });

    let semControle = 0;
    for (const x of doMes) {
      checar();
      if (baixados.has(x.nome)) continue;
      await aguardarCloudflare({ folga: cfVisto ? 1000 : 0 });   // espera a verificação antes de CADA download
      const atual = acharPedidos().find((p) => p.nome === x.nome) || x;   // a tela pode ter sido redesenhada
      const c = controleDoPedido(atual.el);
      if (!c) {
        semControle++;
        const h = getHist();
        if (!h.avisouSemControle) {
          salvarH((s) => { s.avisouSemControle = true; });
          const bloco = (x.el.closest('tr, li') || x.el.parentElement || x.el).outerHTML || '';
          console.log('[NFe massa] pedido sem botão de download reconhecido:', bloco);
          log(`Sem botão de download reconhecido em ${x.nome} (HTML da linha no console, F12)`);
        }
        continue;
      }
      const tokenUsado = tokenCF();
      baixados.add(x.nome);
      salvarH((s) => { s.baixados = [...baixados]; });
      c.click();
      log(`Baixando ${x.nome}`);
      await pausa(CFG.esperaEntreDownloads);
      await aguardarRenovacaoCF(tokenUsado);
    }

    const h1 = getHist();
    const rodadas = h1.rodadas || 0;

    // Pedidos do mês ainda sem botão (em processamento): espera e atualiza a página
    if (semControle > 0 && rodadas < CFG.maxRodadasHistorico) {
      salvarH((s) => { s.rodadas = rodadas + 1; });
      log(`${semControle} pedido(s) ainda sem botão de download; atualizando em ${CFG.esperaHistorico / 1000}s (${rodadas + 1}/${CFG.maxRodadasHistorico})`);
      await pausa(CFG.esperaHistorico);
      location.reload();                      // a página recarrega e o script retoma sozinho
      await pausa(10000);
      return null;
    }

    // Próxima página da lista, se houver
    const prox = btnProxima();
    if (prox && (h1.paginas || 0) < 40) {
      salvarH((s) => { s.paginas = (s.paginas || 0) + 1; });
      log('Próxima página do histórico...');
      prox.click();
      await pausa(CFG.esperaPagina);
      return null;
    }

    const hf = getHist();
    const vistas = new Set(hf.vistas || []);
    const faltando = (hf.ies || []).filter((ie) => !vistas.has(ie));
    log(`Histórico concluído: ${baixados.size} baixados | ${(hf.ignLista || []).length} de outras IEs ignorados | ${(hf.ignPeriodo || []).length} de outro período ignorados` + (semControle ? ` | ${semControle} sem botão` : ''));
    if (faltando.length) log(`IEs pedidas sem arquivo no histórico (${faltando.length}): ${faltando.join(', ')}`);
    limparHist();
    return 'fim';
  }

  async function executarHist() {
    if (rodando) return;
    rodando = true;
    cancelar = false;
    modo = 'hist';
    try {
      while (true) {
        checar();
        const h = getHist();
        if (h.fase === 'ir') await histIr();
        else if (await histBaixar() === 'fim') break;
      }
    } catch (err) {
      if (!(err instanceof Cancelado)) {
        const h = getHist();
        if (h && h.status === 'rodando') { h.status = 'pausado'; setHist(h); }
        log('Pausei o histórico: ' + err.message + '. Clique em Baixar de novo para continuar (os já baixados são pulados).');
      }
    } finally {
      rodando = false;
      cancelar = false;
      modo = null;
      atualizarUI();
    }
  }

  /* ------------------------------ relatório final ------------------------------ */
  // Lista as IEs que não retornaram Entrada e/ou Saída ("Sem Resultados!"). Falhas e pedidos duplicados
  // ficam em blocos separados: neles não dá para afirmar que a empresa não teve movimento.
  function montarRelatorio(e, parcial) {
    const per = periodoDe(e);
    const res = e.res || {};
    const ies = Object.keys(res);
    const agora = new Date();
    const dataHora = `${fmtData(agora.getDate(), { mes: agora.getMonth(), ano: agora.getFullYear() })} ${agora.toLocaleTimeString('pt-BR')}`;

    const sem = {};                           // chave = tipos sem retorno ('0', '1' ou '01')
    const falhas = [], dups = [], invalidas = [];
    let completos = 0;
    ies.forEach((ie) => {
      const r = res[ie];
      const vazios = e.tipos.filter((v) => r[v] === 'vazio');
      const falhou = e.tipos.filter((v) => r[v] === 'falha').map((v) => TIPOS[v]);
      const dup = e.tipos.filter((v) => r[v] === 'duplicado').map((v) => TIPOS[v]);
      if (vazios.length) (sem[vazios.join('')] = sem[vazios.join('')] || []).push({ ie });
      if (falhou.length) falhas.push({ ie, extra: falhou.join(' e ') });
      if (dup.length) dups.push({ ie, extra: dup.join(' e ') });
      const inv = e.tipos.filter((v) => r[v] === 'invalida').map((v) => TIPOS[v]);
      if (inv.length) invalidas.push({ ie, extra: inv.join(' e ') });
      if (e.tipos.every((v) => r[v] === 'ok')) completos++;
    });

    const L = [];
    L.push(`RELATÓRIO NF-e${parcial ? ' (PARCIAL)' : ''} - ${dd(per.mes + 1)}/${per.ano} (${fmtData(1, per)} a ${fmtData(per.ultimo, per)})`);
    L.push(`Gerado em ${dataHora}`);
    L.push(`IEs processadas: ${ies.length} | Tipos pedidos: ${e.tipos.map((v) => TIPOS[v]).join(' e ')}`);
    if (parcial && e.fila.length) L.push(`Ainda na fila: ${e.fila.length}`);
    L.push(`Com retorno completo: ${completos}`);

    // "RAZÃO SOCIAL / IE" em ordem alfabética; as sem cadastro na lista de empresas vão para o fim, por IE
    const fmtItem = (x) => `${nomeEmpresa(x.ie) || '(razão social não cadastrada)'} / ${x.ie}${x.extra ? ` (${x.extra})` : ''}`;
    const ordenar = (arr) => [...arr].sort((a, b) => {
      const na = nomeEmpresa(a.ie), nb = nomeEmpresa(b.ie);
      if (!na !== !nb) return na ? -1 : 1;
      return (na || a.ie).localeCompare(nb || b.ie, 'pt-BR');
    });
    const bloco = (titulo, itens, sempre) => {
      if (!itens.length && !sempre) return;
      L.push('', `${titulo} (${itens.length}):`);
      if (itens.length) L.push(...ordenar(itens).map(fmtItem)); else L.push('nenhuma');
    };
    if (e.tipos.length > 1) {
      bloco('SÓ SEM ENTRADA', sem['0'] || [], true);
      bloco('SÓ SEM SAÍDA', sem['1'] || [], true);
      bloco('SEM ENTRADA E SEM SAÍDA', sem['01'] || [], true);
    } else {
      const v = e.tipos[0];
      bloco(`SEM ${TIPOS[v].toUpperCase()}`, sem[v] || [], true);
    }
    bloco('INSCRIÇÃO ESTADUAL INVÁLIDA NO SITE - consulta recusada pela SEFAZ', invalidas);
    bloco('FALHAS - não confirmado, vale tentar de novo', falhas);
    bloco('JÁ ESTAVAM EM PROCESSAMENTO - pedido igual anterior, os arquivos saem no Histórico', dups);
    return L.join('\n');
  }

  function mostrarRelatorio(texto) {
    let ov = $('#nfe-rel');
    if (!ov) {
      ov = document.createElement('div');
      ov.id = 'nfe-rel';
      ov.innerHTML = `
        <div class="nfe-rel-box">
          <div class="nfe-rel-t">Relatório final</div>
          <textarea id="nfe-rel-txt" readonly></textarea>
          <div class="nfe-rel-b">
            <button class="nfe-b" id="nfe-rel-copiar">Copiar</button>
            <button class="nfe-b" id="nfe-rel-salvar">Salvar .txt</button>
            <button class="nfe-b" id="nfe-rel-fechar">Fechar</button>
          </div>
        </div>`;
      document.body.appendChild(ov);
      const fechar = () => { ov.style.display = 'none'; };
      $('#nfe-rel-fechar').onclick = fechar;
      ov.addEventListener('mousedown', (ev) => { if (ev.target === ov) fechar(); });
      document.addEventListener('keydown', (ev) => { if (ev.key === 'Escape' && ov.style.display !== 'none') fechar(); });

      $('#nfe-rel-copiar').onclick = async () => {
        const t = $('#nfe-rel-txt');
        try {
          await navigator.clipboard.writeText(t.value);
        } catch (err) {
          t.select();
          document.execCommand('copy');
        }
        log('Relatório copiado.');
      };
      $('#nfe-rel-salvar').onclick = () => {
        const t = $('#nfe-rel-txt').value;
        const m = t.match(/(\d{2})\/(\d{4})/);
        const blob = new Blob(['﻿' + t], { type: 'text/plain;charset=utf-8' });
        const a = document.createElement('a');
        a.href = URL.createObjectURL(blob);
        a.download = `Relatorio NFe ${m ? m[1] + m[2] : ''}.txt`.replace(/\s+\./, '.');
        document.body.appendChild(a);
        a.click();
        a.remove();
        setTimeout(() => URL.revokeObjectURL(a.href), 3000);
        log('Relatório salvo em .txt (pasta Downloads).');
      };
    }
    $('#nfe-rel-txt').value = texto;
    ov.style.display = 'flex';
  }

  /* ----------------------------- Lista de empresas ----------------------------- */
  // Aceita, uma por linha: "IE;RAZÃO SOCIAL", "IE<Tab>RAZÃO" (copiado do Excel), "RAZÃO;IE",
  // e também o formato antigo do código: "101234567": "EMPRESA EXEMPLO LTDA",
  // Linhas vazias ou começando com # ou // são ignoradas.
  function lerEmpresas(texto) {
    const mapa = {}, ruins = [];
    String(texto || '').split(/\r?\n/).forEach((bruta, i) => {
      const l = bruta.replace(/^\uFEFF/, '').trim();
      if (!l || l.startsWith('#') || l.startsWith('//')) return;
      let m = l.match(/^["']?([\d.\-\/ ]*\d)["']?\s*[;:\t|=,]\s*["']?(.*?)["']?\s*,?$/);
      let ie, nome;
      if (m) { ie = m[1]; nome = m[2]; }
      else if ((m = l.match(/^["']?(.+?)["']?\s*[;\t|]\s*["']?([\d.\-\/ ]*\d)["']?\s*,?$/))) { nome = m[1]; ie = m[2]; }
      ie = (ie || '').replace(/\D/g, '').replace(/^0+/, '');
      nome = (nome || '').replace(/\\"/g, '"').replace(/\s+/g, ' ').trim();
      if (ie.length < 6 || ie.length > 14 || !nome) { ruins.push(i + 1); return; }
      mapa[ie] = nome;
    });
    return { mapa, ruins };
  }

  const textoEmpresas = (mapa) => Object.keys(mapa)
    .sort((a, b) => mapa[a].localeCompare(mapa[b], 'pt-BR'))
    .map((ie) => `${ie};${mapa[ie]}`).join('\n');

  function atualizarBotaoEmpresas() {
    const b = $('#nfe-empbtn');
    if (!b) return;
    const n = Object.keys(EMPRESAS).length;
    b.classList.toggle('nfe-aviso', !n);
    b.title = n ? `Empresas (${n})` : 'Empresas: nenhuma cadastrada';
  }

  function mostrarEmpresas() {
    let ov = $('#nfe-emp');
    if (!ov) {
      ov = document.createElement('div');
      ov.id = 'nfe-emp';
      ov.innerHTML = `
        <div class="nfe-rel-box">
          <div class="nfe-rel-t">Lista de empresas</div>
          <div class="nfe-emp-dica">Uma por linha: IE;RAZÃO SOCIAL</div>
          <textarea id="nfe-emp-txt" spellcheck="false" placeholder="101234567;EMPRESA EXEMPLO LTDA"></textarea>
          <input type="file" id="nfe-emp-arq" accept=".txt,.csv,text/plain" style="display:none">
          <div class="nfe-rel-b">
            <span id="nfe-emp-st"></span>
            <button class="nfe-b" id="nfe-emp-abrir">Abrir arquivo</button>
            <button class="nfe-b" id="nfe-emp-exp">Exportar .txt</button>
            <button class="nfe-b nfe-pri" id="nfe-emp-salvar">Salvar</button>
            <button class="nfe-b" id="nfe-emp-fechar">Fechar</button>
          </div>
        </div>`;
      document.body.appendChild(ov);
      const txt = $('#nfe-emp-txt'), st = $('#nfe-emp-st');
      const aviso = (msg, cor) => { st.textContent = msg; st.className = cor ? 'nfe-c-' + cor : ''; };
      const fechar = () => { ov.style.display = 'none'; };
      $('#nfe-emp-fechar').onclick = fechar;
      ov.addEventListener('mousedown', (ev) => { if (ev.target === ov) fechar(); });
      document.addEventListener('keydown', (ev) => { if (ev.key === 'Escape' && ov.style.display !== 'none') fechar(); });
      txt.addEventListener('input', () => {
        const r = lerEmpresas(txt.value);
        aviso(`${Object.keys(r.mapa).length} empresa(s)` + (r.ruins.length ? ` · ${r.ruins.length} linha(s) não entendida(s)` : '') + ' · não salvo', r.ruins.length ? 'r' : '');
      });
      $('#nfe-emp-abrir').onclick = () => $('#nfe-emp-arq').click();
      $('#nfe-emp-arq').addEventListener('change', (ev) => {
        const f = ev.target.files && ev.target.files[0];
        if (!f) return;
        const rd = new FileReader();
        rd.onload = () => {
          let t = String(rd.result || '');
          if (t.includes('\uFFFD')) {            // não era UTF-8: relê como Windows-1252 (padrão do Excel/Bloco de Notas antigo)
            const r2 = new FileReader();
            r2.onload = () => { txt.value = String(r2.result || ''); txt.dispatchEvent(new Event('input')); };
            r2.readAsText(f, 'windows-1252');
          } else { txt.value = t; txt.dispatchEvent(new Event('input')); }
          ev.target.value = '';
        };
        rd.readAsText(f, 'utf-8');
      });
      $('#nfe-emp-salvar').onclick = () => {
        const r = lerEmpresas(txt.value);
        if (r.ruins.length) {
          return aviso(`Não salvei: não entendi a(s) linha(s) ${r.ruins.slice(0, 8).join(', ')}${r.ruins.length > 8 ? '...' : ''}. Use IE;RAZÃO SOCIAL.`, 'r');
        }
        EMPRESAS = r.mapa;
        GM_setValue(KEY_EMP, EMPRESAS);
        txt.value = textoEmpresas(EMPRESAS);
        const n = Object.keys(EMPRESAS).length;
        aviso(n ? `Salvo: ${n} empresa(s).` : 'Lista apagada.', 'g');
        log(`Lista de empresas salva: ${n} empresa(s).`);
        atualizarBotaoEmpresas();
        atualizarUI();
      };
      $('#nfe-emp-exp').onclick = () => {
        const blob = new Blob(['\uFEFF' + textoEmpresas(lerEmpresas(txt.value).mapa).replace(/\n/g, '\r\n') + '\r\n'], { type: 'text/plain;charset=utf-8' });
        const a = document.createElement('a');
        a.href = URL.createObjectURL(blob);
        a.download = 'empresas-nfe.txt';
        document.body.appendChild(a);
        a.click();
        a.remove();
        setTimeout(() => URL.revokeObjectURL(a.href), 3000);
        aviso('Exportado para a pasta Downloads.', 'g');
      };
    }
    EMPRESAS = GM_getValue(KEY_EMP, null) || {};   // pode ter sido salva em outra aba
    $('#nfe-emp-txt').value = textoEmpresas(EMPRESAS);
    const n = Object.keys(EMPRESAS).length;
    $('#nfe-emp-st').textContent = n ? `${n} empresa(s) cadastrada(s).` : 'Nenhuma empresa cadastrada ainda.';
    $('#nfe-emp-st').className = '';
    ov.style.display = 'flex';
    $('#nfe-emp-txt').focus();
  }

  /* ------------------------------------ UI ------------------------------------ */
  function desenharLog(linha) {
    const l = $('#nfe-log');
    if (!l) return;
    const d = document.createElement('div');
    d.textContent = linha;
    l.appendChild(d);
    l.scrollTop = l.scrollHeight;
    const u = $('#nfe-ult');
    if (u) u.textContent = linha;
  }

  function log(msg) {
    const linha = new Date().toLocaleTimeString('pt-BR') + ' ' + msg;
    const hist = GM_getValue(KEY_LOG, []);
    hist.push(linha);
    while (hist.length > 40) hist.shift();
    GM_setValue(KEY_LOG, hist);
    desenharLog(linha);
    console.log('[NFe massa]', msg);
  }

  function mostrarFila(e) {
    const ta = $('#nfe-ies');
    if (!ta || !e) return;
    const lista = [...e.fila];
    (e.falhasIE || []).forEach((x) => { if (!lista.includes(x)) lista.push(x); });
    ta.value = lista.join('\n');
  }

  const lerLista = () => [...new Set($('#nfe-ies').value.split('\n').map(soDigitos).filter(Boolean))];

  function atualizarPeriodo() {
    const per = lerPeriodo();
    $('#nfe-per').textContent = per ? `${fmtData(1, per)} a ${fmtData(per.ultimo, per)}` : 'mês inválido (01 a 12)';
  }

  // Caixas Entradas/Saídas = exatamente os tipos da rodada (ou a última escolha)
  function aplicarTipos(tipos) {
    $('#nfe-ent').checked = tipos.includes('0');
    $('#nfe-sai').checked = tipos.includes('1');
  }
  const tiposMarcados = () => [$('#nfe-ent').checked && '0', $('#nfe-sai').checked && '1'].filter(Boolean);

  const ROTULO = {
    ok: (t) => `${t} ✓`,
    vazio: (t) => `sem ${t}`,
    duplicado: (t) => `${t} em processamento`,
    invalida: (t) => `${t}: IE inválida`,
    falha: (t) => `${t} falhou`,
  };

  // Lista de empresas da rodada (em andamento/pausada) ou da última rodada concluída
  function renderLista() {
    const ul = $('#nfe-lista');
    if (!ul) return;
    const e = getEstado();
    const fonte = e && e.res ? { res: e.res, tipos: e.tipos, fila: e.fila, req: e.req, ativa: e.status === 'rodando' } : GM_getValue(KEY_ULT, null);
    const rolagem = ul.scrollTop;
    ul.textContent = '';
    if (!fonte) {
      ul.innerHTML = '<div class="nfe-vazio">Nenhuma rodada ainda.</div>';
      return { proc: 0, comp: 0, sem: 0, falha: 0, pend: 0 };
    }
    const res = fonte.res || {};
    const ordem = [...Object.keys(res)];
    (fonte.fila || []).forEach((ie) => { if (!ordem.includes(ie)) ordem.push(ie); });
    const cont = { proc: 0, comp: 0, sem: 0, falha: 0, pend: 0, inv: 0 };

    ordem.forEach((ie, idx) => {
      const r = res[ie] || {};
      const feitos = fonte.tipos.filter((v) => r[v]);
      const atual = fonte.ativa && fonte.fila && fonte.fila[0] === ie;
      const COR = { ok: 'g', vazio: 'a', duplicado: 'a', invalida: 'a', falha: 'r' };
      let cls = 'p', partes = [];
      if (!feitos.length) {
        partes.push({ t: atual ? 'consultando...' : 'pendente', c: 'p' });
        cont.pend++;
      } else {
        partes = fonte.tipos.map((v) => (r[v] ? { t: ROTULO[r[v]](TIPOS[v]), c: COR[r[v]] || 'p' } : { t: atual ? `${TIPOS[v]} consultando...` : `${TIPOS[v]} pendente`, c: 'p' }));
        const st = feitos.map((v) => r[v]);
        if (feitos.length < fonte.tipos.length) { cls = 'p'; cont.pend++; }
        else {
          cont.proc++;
          if (st.includes('falha')) { cls = 'r'; cont.falha++; }
          else if (st.includes('invalida')) { cls = 'a'; cont.inv++; }
          else if (st.includes('vazio') || st.includes('duplicado')) { cls = 'a'; if (st.includes('vazio')) cont.sem++; }
          else { cls = 'g'; cont.comp++; }
        }
      }
      const li = document.createElement('div');
      li.className = 'nfe-it' + (atual ? ' nfe-atual' : '');
      const n = document.createElement('div');
      n.className = 'nfe-n';
      n.textContent = nomeEmpresa(ie) || ie;
      const sub = document.createElement('div');
      sub.className = 'nfe-s';
      const ieSpan = document.createElement('span');
      ieSpan.textContent = ie + ' ';
      sub.append(ieSpan);
      partes.forEach((pt, i) => {
        if (i) sub.append(document.createTextNode(', '));
        const sp = document.createElement('span');
        sp.className = 'nfe-c-' + pt.c;
        sp.textContent = pt.t;
        sub.append(sp);
      });
      li.append(n, sub);
      ul.appendChild(li);
    });
    ul.scrollTop = rolagem;                   // lista parada: só o usuário rola
    return cont;
  }

  function atualizarUI() {
    if (!$('#nfe-box')) return;
    const e = getEstado(), h = getHist();
    const rodE = !!e && e.status === 'rodando';
    const rodH = !!h && h.status === 'rodando';
    const trava = rodE || rodH;
    $('#nfe-iniciar').disabled = trava;
    $('#nfe-parar').disabled = !trava;
    $('#nfe-todos').disabled = trava;
    $('#nfe-listados').disabled = trava;
    $('#nfe-limpar').disabled = trava;
    $('#nfe-ies').readOnly = trava;
    ['#nfe-ent', '#nfe-sai', '#nfe-mes'].forEach((s) => { $(s).disabled = trava; });
    if (rodE && e.tipos) aplicarTipos(e.tipos);   // rodando: as caixas mostram o que está sendo pedido (pausado, o usuário pode mudar)

    const c = renderLista() || {};
    let txt;
    if (rodH) txt = 'Histórico: baixando...';
    else if (rodE) txt = `Rodando · ${e.fila.length} na fila`;
    else if (e && e.status === 'pausado') txt = `Pausado · ${e.fila.length} na fila`;
    else if (h && h.status === 'pausado') txt = 'Histórico pausado';
    else txt = `${lerLista().length} IE(s) na caixa`;
    const fonte = e || GM_getValue(KEY_ULT, null);
    const resumo = fonte && (c.proc || c.pend)
      ? `${e ? 'Rodada' : 'Última rodada'} ${dd(fonte.mes + 1)}/${fonte.ano}: ${c.proc} processadas (${c.comp} completas), ${c.sem} sem movimento, ${c.falha} falharam${c.inv ? `, ${c.inv} com IE inválida` : ''}, ${c.pend} pendentes.`
      : '';
    const st = $('#nfe-st');
    st.textContent = txt + (resumo ? ' — ' + resumo : '');
    const ult = document.createElement('span');
    ult.id = 'nfe-ult';
    const hl = GM_getValue(KEY_LOG, []);
    ult.textContent = hl.length ? hl[hl.length - 1] : '';
    st.appendChild(ult);
    $('#nfe-mini').textContent = trava ? txt : '';
  }

  function tornarMovel(box, alca) {
    let ox = 0, oy = 0, arrastando = false;
    alca.addEventListener('mousedown', (ev) => {
      if (ev.target.closest('button')) return;
      arrastando = true;
      const r = box.getBoundingClientRect();
      ox = ev.clientX - r.left;
      oy = ev.clientY - r.top;
      box.style.right = 'auto';
      ev.preventDefault();
    });
    document.addEventListener('mousemove', (ev) => {
      if (!arrastando) return;
      box.style.left = Math.min(Math.max(0, ev.clientX - ox), window.innerWidth - 60) + 'px';
      box.style.top = Math.min(Math.max(0, ev.clientY - oy), window.innerHeight - 30) + 'px';
    });
    document.addEventListener('mouseup', () => {
      if (!arrastando) return;
      arrastando = false;
      GM_setValue(KEY_POS, { left: box.style.left, top: box.style.top });
    });
  }

  // Redimensiona pelas bordas e cantos, como uma janela do Windows (tamanho e posição ficam salvos)
  function tornarRedimensionavel(box) {
    const MIN_W = 260, MIN_H = 200;
    ['n', 's', 'e', 'w', 'ne', 'nw', 'se', 'sw'].forEach((d) => {
      const alca = document.createElement('div');
      alca.className = 'nfe-rz';
      alca.dataset.d = d;
      box.appendChild(alca);
      let ini = null;

      alca.addEventListener('pointerdown', (ev) => {
        const r = box.getBoundingClientRect();
        ini = { x: ev.clientX, y: ev.clientY, l: r.left, t: r.top, w: r.width, h: r.height };
        box.style.right = 'auto';
        box.style.left = r.left + 'px';
        box.style.top = r.top + 'px';
        box.style.width = r.width + 'px';
        box.style.height = r.height + 'px';
        alca.setPointerCapture(ev.pointerId);
        ev.preventDefault();
        ev.stopPropagation();
      });

      alca.addEventListener('pointermove', (ev) => {
        if (!ini) return;
        const dx = ev.clientX - ini.x, dy = ev.clientY - ini.y;
        let l = ini.l, t = ini.t, w = ini.w, a = ini.h;
        if (d.includes('e')) w = ini.w + dx;
        if (d.includes('s')) a = ini.h + dy;
        if (d.includes('w')) { w = ini.w - dx; l = ini.l + dx; }
        if (d.includes('n')) { a = ini.h - dy; t = ini.t + dy; }

        if (w < MIN_W) { if (d.includes('w')) l = ini.l + ini.w - MIN_W; w = MIN_W; }
        if (a < MIN_H) { if (d.includes('n')) t = ini.t + ini.h - MIN_H; a = MIN_H; }
        if (l < 0) { w += l; l = 0; }
        if (t < 0) { a += t; t = 0; }
        if (l + w > window.innerWidth) w = window.innerWidth - l;
        if (t + a > window.innerHeight) a = window.innerHeight - t;

        box.style.left = l + 'px';
        box.style.top = t + 'px';
        box.style.width = w + 'px';
        box.style.height = a + 'px';
      });

      const fim = () => {
        if (!ini) return;
        ini = null;
        GM_setValue(KEY_SIZE, { w: box.offsetWidth, h: box.offsetHeight });
        GM_setValue(KEY_POS, { left: box.style.left, top: box.style.top });
      };
      alca.addEventListener('pointerup', fim);
      alca.addEventListener('pointercancel', fim);
    });
  }

  function criarPainel() {
    if ($('#nfe-box')) return;
    const css = document.createElement('style');
    css.textContent = `
      #nfe-box{position:fixed;top:70px;right:20px;width:340px;height:560px;z-index:2147483000;background:#1f2329;color:#e6e6e6;font:13px 'Segoe UI',Arial,sans-serif;border:1px solid #3b4048;border-radius:8px;box-shadow:0 6px 24px rgba(0,0,0,.45);display:flex;flex-direction:column;min-width:260px;min-height:200px;max-width:calc(100vw - 8px);overflow:hidden}
      #nfe-box *{box-sizing:border-box;font-family:inherit}
      #nfe-alca{display:flex;justify-content:space-between;align-items:center;gap:6px;padding:9px 12px;cursor:move;user-select:none;font-weight:600;font-size:14px;color:#fff;flex:none}
      #nfe-mini{font-weight:normal;font-size:11px;color:#9aa0a6;flex:1;text-align:right;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
      #nfe-min{border:0;background:transparent;color:#cfd3d8;font-size:18px;cursor:pointer;line-height:1;padding:0 4px}
      #nfe-corpo{padding:0 12px 10px;flex:1 1 auto;min-height:0;display:flex;flex-direction:column;gap:8px;overflow:hidden}
      #nfe-corpo > *{flex:none}
      #nfe-corpo > #nfe-ies{flex:0 1 92px;min-height:48px}
      #nfe-corpo > #nfe-lista{flex:1 1 120px;min-height:50px}
      #nfe-box.nfe-recolhido #nfe-corpo{display:none}
      #nfe-box.nfe-recolhido{height:auto !important;min-height:0}
      #nfe-box.nfe-recolhido .nfe-rz{display:none}
      .nfe-rz{position:absolute;z-index:5;background:transparent;touch-action:none}
      .nfe-rz[data-d="n"]{top:0;left:12px;right:12px;height:6px;cursor:ns-resize}
      .nfe-rz[data-d="s"]{bottom:0;left:12px;right:12px;height:6px;cursor:ns-resize}
      .nfe-rz[data-d="e"]{right:0;top:12px;bottom:12px;width:6px;cursor:ew-resize}
      .nfe-rz[data-d="w"]{left:0;top:12px;bottom:12px;width:6px;cursor:ew-resize}
      .nfe-rz[data-d="ne"]{top:0;right:0;width:12px;height:12px;cursor:nesw-resize}
      .nfe-rz[data-d="nw"]{top:0;left:0;width:12px;height:12px;cursor:nwse-resize}
      .nfe-rz[data-d="sw"]{bottom:0;left:0;width:12px;height:12px;cursor:nesw-resize}
      .nfe-rz[data-d="se"]{bottom:0;right:0;width:14px;height:14px;cursor:nwse-resize;background:linear-gradient(135deg,transparent 55%,#5a5f68 55%,#5a5f68 65%,transparent 65%,transparent 75%,#5a5f68 75%,#5a5f68 85%,transparent 85%)}
      #nfe-ies,#nfe-mes{background:#15181c;color:#e6e6e6;border:1px solid #3b4048;border-radius:6px}
      #nfe-ies{width:100%;resize:none;padding:8px;font-size:12px}
      #nfe-ies::placeholder{color:#8a9099;font-style:italic}
      #nfe-ies:focus,#nfe-mes:focus{outline:none;border-color:#2aa596}
      .nfe-lin{display:flex;gap:12px;align-items:center;flex-wrap:wrap}
      .nfe-lin label{display:flex;gap:5px;align-items:center;cursor:pointer}
      .nfe-lin input[type=checkbox]{accent-color:#1d8a7b;width:15px;height:15px;margin:0}
      #nfe-mes{width:62px;padding:4px 6px}
      #nfe-per{font-size:11px;color:#9aa0a6}
      .nfe-btns{display:flex;gap:6px;flex-wrap:wrap}
      #nfe-box button.nfe-b,#nfe-rel button.nfe-b{padding:7px 12px;border:1px solid #5a5f68;border-radius:6px;background:#2a2e35;color:#e6e6e6;cursor:pointer;font-size:13px;white-space:nowrap}
      #nfe-box button.nfe-b:hover:not(:disabled),#nfe-rel button.nfe-b:hover{background:#343942}
      #nfe-box button.nfe-b.nfe-pri{background:#1d8a7b;border-color:#2aa596;color:#fff}
      #nfe-box button.nfe-b.nfe-pri:hover:not(:disabled){background:#21a08f}
      #nfe-box button.nfe-b:disabled{opacity:.45;cursor:default}
      #nfe-st{background:#15181c;border-radius:6px;padding:8px 10px;font-size:12px;line-height:1.45;color:#dfe2e6}
      #nfe-ult{display:block;color:#8a9099;font-size:11px;margin-top:3px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
      #nfe-lista{overflow:auto;border-top:1px solid #33373e;margin:0 -12px;padding:0 12px}
      #nfe-lista::-webkit-scrollbar{width:8px}
      #nfe-lista::-webkit-scrollbar-thumb{background:#5a5f68;border-radius:4px}
      .nfe-it{padding:7px 0;border-bottom:1px solid #33373e}
      .nfe-it.nfe-atual{background:#252a31;margin:0 -12px;padding:7px 12px}
      .nfe-n{font-weight:600;font-size:13px;color:#fff;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
      .nfe-s{font-size:12px;color:#9aa0a6;margin-top:1px}
      .nfe-c-g{color:#4cc38a}.nfe-c-a{color:#e0a040}.nfe-c-r{color:#e25c5c}.nfe-c-p{color:#9aa0a6}
      .nfe-vazio{color:#8a9099;font-size:12px;padding:8px 0}
      #nfe-logw{font-size:11px;color:#8a9099}
      #nfe-logw summary{cursor:pointer;user-select:none}
      #nfe-log{max-height:110px;overflow:auto;margin-top:4px;color:#b8bcc2}
      #nfe-box{border-radius:12px !important}
      #nfe-box button.nfe-b,#nfe-rel button.nfe-b,#nfe-ies,#nfe-mes,#nfe-st,#nfe-rel-txt{border-radius:8px !important}
      .nfe-rel-box{border-radius:12px !important}
      .nfe-it.nfe-atual{border-radius:6px}
      #nfe-limpar{border:0;background:transparent;color:#7d838b;cursor:pointer;padding:2px 4px;line-height:0;border-radius:6px !important}
      #nfe-limpar:hover:not(:disabled){color:#e25c5c;background:#2a2e35}
      #nfe-limpar:disabled{opacity:.35;cursor:default}
      #nfe-conf{display:none;background:#2a1d1f;border:1px solid #6b3a3e;border-radius:8px !important;padding:8px 10px;font-size:12px;color:#f0d6d8}
      #nfe-conf .nfe-cb{display:flex;gap:6px;margin-top:6px}
      #nfe-box #nfe-conf button.nfe-b{padding:4px 10px;font-size:12px}
      #nfe-box #nfe-conf button.nfe-perigo{background:#a33a42;border-color:#c24a53;color:#fff}
      #nfe-rel{position:fixed;inset:0;z-index:2147483001;background:rgba(0,0,0,.55);display:none;align-items:center;justify-content:center;font:13px 'Segoe UI',Arial,sans-serif}
      #nfe-rel *{box-sizing:border-box;font-family:inherit}
      .nfe-rel-box{background:#1f2329;color:#e6e6e6;width:min(600px,92vw);max-height:88vh;border:1px solid #3b4048;border-radius:8px;padding:12px;display:flex;flex-direction:column;gap:8px}
      .nfe-rel-t{font-weight:600;font-size:14px;color:#fff}
      #nfe-rel-txt{width:100%;height:52vh;resize:none;background:#15181c;color:#e6e6e6;border:1px solid #3b4048;border-radius:6px;padding:8px;font:12px Consolas,monospace;white-space:pre}
      .nfe-rel-b{display:flex;gap:6px;justify-content:flex-end}
      #nfe-emp{position:fixed;inset:0;z-index:2147483001;background:rgba(0,0,0,.55);display:none;align-items:center;justify-content:center;font:13px 'Segoe UI',Arial,sans-serif}
      #nfe-emp *{box-sizing:border-box;font-family:inherit}
      #nfe-emp button.nfe-b{padding:7px 12px;border:1px solid #5a5f68;border-radius:8px;background:#2a2e35;color:#e6e6e6;cursor:pointer;font-size:13px;white-space:nowrap}
      #nfe-emp button.nfe-b:hover{background:#343942}
      #nfe-emp button.nfe-b.nfe-pri{background:#1d8a7b;border-color:#2aa596;color:#fff}
      #nfe-emp-txt{width:100%;height:50vh;resize:none;background:#15181c;color:#e6e6e6;border:1px solid #3b4048;border-radius:8px;padding:8px;font:12px Consolas,monospace;white-space:pre}
      #nfe-emp-txt:focus{outline:none;border-color:#2aa596}
      .nfe-emp-dica{font-size:12px;color:#9aa0a6;line-height:1.45}
      #nfe-emp-st{font-size:12px;color:#9aa0a6;flex:1;align-self:center}
      #nfe-emp-st.nfe-c-r{color:#e25c5c}#nfe-emp-st.nfe-c-g{color:#4cc38a}
      #nfe-empbtn{border:0;background:transparent;color:#7d838b;cursor:pointer;padding:2px 4px;line-height:0;border-radius:6px !important}
      #nfe-empbtn:hover{color:#2aa596;background:#2a2e35}
      #nfe-empbtn.nfe-aviso{color:#e0a040}
    `;
    document.head.appendChild(css);

    const box = document.createElement('div');
    box.id = 'nfe-box';
    box.innerHTML = `
      <div id="nfe-alca"><span>NF-e em massa</span><span id="nfe-mini"></span><button id="nfe-empbtn" title="Empresas"><svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M4 21V5l8-2v18M12 9h8v12M3 21h18M8 8v.01M8 12v.01M8 16v.01M16 13v.01M16 17v.01"/></svg></button><button id="nfe-limpar" title="Limpar tudo (log, lista, relatório e histórico de pedidos)"><svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 6h18M8 6V4h8v2M19 6l-1 14H6L5 6M10 11v6M14 11v6"/></svg></button><button id="nfe-min" title="Recolher / expandir">&ndash;</button></div>
      <div id="nfe-corpo">
        <div id="nfe-conf">Apagar log, lista da última rodada, relatório e histórico de pedidos? Não dá para desfazer. (O cadastro de empresas é mantido.)
          <div class="nfe-cb"><button class="nfe-b nfe-perigo" id="nfe-conf-sim">Apagar tudo</button><button class="nfe-b" id="nfe-conf-nao">Cancelar</button></div>
        </div>
        <textarea id="nfe-ies" placeholder="Cole as Inscrições Estaduais, uma por linha"></textarea>
        <div class="nfe-lin">
          <label><input type="checkbox" id="nfe-ent"> Entradas</label>
          <label><input type="checkbox" id="nfe-sai"> Saídas</label>
          <span>Mês <input id="nfe-mes" maxlength="7" placeholder="MM"></span>
          <span id="nfe-per"></span>
        </div>
        <div class="nfe-btns">
          <button class="nfe-b nfe-pri" id="nfe-iniciar">Iniciar</button>
          <button class="nfe-b" id="nfe-parar">Parar</button>
          <button class="nfe-b" id="nfe-relbtn" title="Relatório de IEs sem Entrada/Saída">Relatório</button>
        </div>
        <div class="nfe-btns">
          <button class="nfe-b" id="nfe-todos" title="Baixa as IEs pedidas neste mês (e as da caixa)">Baixar todos</button>
          <button class="nfe-b" id="nfe-listados" title="Baixa só as IEs que estão na caixa">Baixar listados</button>
        </div>
        <div id="nfe-st"></div>
        <div id="nfe-lista"></div>
        <details id="nfe-logw"><summary>Log</summary><div id="nfe-log"></div></details>
      </div>`;
    document.body.appendChild(box);

    // posição e estado recolhido
    const pos = GM_getValue(KEY_POS, null);
    if (pos) {
      const l = parseInt(pos.left, 10), t = parseInt(pos.top, 10);
      if (l >= 0 && l < window.innerWidth - 60 && t >= 0 && t < window.innerHeight - 30) {
        box.style.right = 'auto';
        box.style.left = pos.left;
        box.style.top = pos.top;
      }
    }
    const tam = GM_getValue(KEY_SIZE, null);
    if (tam && tam.w >= 260 && tam.w <= window.innerWidth && tam.h >= 300 && tam.h <= window.innerHeight) {
      box.style.width = tam.w + 'px';
      box.style.height = tam.h + 'px';
    }
    const btnMin = $('#nfe-min');
    const aplicarMin = (min) => {
      box.classList.toggle('nfe-recolhido', min);
      btnMin.innerHTML = min ? '+' : '&ndash;';
    };
    aplicarMin(!!GM_getValue(KEY_MIN, false));
    btnMin.onclick = () => {
      const min = !box.classList.contains('nfe-recolhido');
      GM_setValue(KEY_MIN, min);
      aplicarMin(min);
    };
    tornarMovel(box, $('#nfe-alca'));
    tornarRedimensionavel(box);
    const lista = $('#nfe-lista');
    let tRol = null;
    lista.addEventListener('scroll', () => {
      clearTimeout(tRol);
      tRol = setTimeout(() => GM_setValue('nfe_massa_rolagem', lista.scrollTop), 200);
    });
    GM_getValue(KEY_LOG, []).forEach(desenharLog);

    // mês: padrão = mês anterior (ou o do pedido em andamento)
    const e0 = getEstado();
    $('#nfe-mes').value = e0 ? dd(e0.mes + 1) + (e0.ano !== new Date().getFullYear() ? '/' + e0.ano : '') : mesAnteriorPadrao();
    aplicarTipos(e0 && e0.tipos ? e0.tipos : GM_getValue(KEY_TIPOS, ['0', '1']));
    ['#nfe-ent', '#nfe-sai'].forEach((sel) => $(sel).addEventListener('change', () => GM_setValue(KEY_TIPOS, tiposMarcados())));
    $('#nfe-mes').addEventListener('input', atualizarPeriodo);
    $('#nfe-ies').addEventListener('input', atualizarUI);
    if (e0) mostrarFila(e0);
    atualizarPeriodo();

    atualizarUI();
    lista.scrollTop = GM_getValue('nfe_massa_rolagem', 0);
    $('#nfe-iniciar').onclick = iniciarPedidos;
    $('#nfe-parar').onclick = parar;
    $('#nfe-todos').onclick = () => baixarHistorico(false);
    $('#nfe-listados').onclick = () => baixarHistorico(true);
    $('#nfe-limpar').onclick = () => {
      if (rodando) return;
      box.classList.remove('nfe-recolhido');
      $('#nfe-conf').style.display = 'block';
    };
    $('#nfe-conf-nao').onclick = () => { $('#nfe-conf').style.display = 'none'; };
    $('#nfe-conf-sim').onclick = limparTudo;
    $('#nfe-empbtn').onclick = mostrarEmpresas;
    atualizarBotaoEmpresas();
    $('#nfe-relbtn').onclick = () => {
      const e = getEstado();
      if (e && e.res && Object.keys(e.res).length) return mostrarRelatorio(montarRelatorio(e, true));   // rodada em andamento/pausada: parcial
      const r = GM_getValue(KEY_REL, null);
      if (r) mostrarRelatorio(r.texto); else log('Ainda não há relatório: ele sai no fim de uma rodada de pedidos.');
    };
    atualizarUI();
  }

  // Apaga log, lista de empresas (rodada salva/última rodada), relatório e histórico de pedidos.
  // Mantém a caixa de IEs, a posição/tamanho da janela e a escolha de Entradas/Saídas.
  function limparTudo() {
    if (rodando) return;
    [KEY, KEY_H, KEY_LOG, KEY_ULT, KEY_REL, KEY_REQ].forEach((k) => GM_deleteValue(k));
    $('#nfe-log').textContent = '';
    const ov = $('#nfe-rel');
    if (ov) { ov.style.display = 'none'; $('#nfe-rel-txt').value = ''; }
    $('#nfe-conf').style.display = 'none';
    atualizarUI();
    const u = $('#nfe-ult');
    if (u) u.textContent = '';
  }

  function iniciarPedidos() {
    if (rodando) return log('Aguarde, ainda estou parando...');
    const tipos = tiposMarcados();
    if (!tipos.length) return log('Marque Entradas e/ou Saídas.');
    GM_setValue(KEY_TIPOS, tipos);
    const per = lerPeriodo();
    if (!per) return log('Mês inválido: use 01 a 12 (ou MM/AAAA).');
    const lista = lerLista();
    if (!lista.length) return log('Lista vazia.');
    registrarSolicitadas(per, lista);

    const antigo = getEstado();
    let est;
    if (antigo && antigo.status === 'pausado' && antigo.fila.length && antigo.fila[0] === lista[0] &&
        antigo.tipos.join() === tipos.join() && antigo.ano === per.ano && antigo.mes === per.mes) {
      est = { ...antigo, fila: lista, total: lista.length, falhasIE: [], tentativa: null, status: 'rodando' };   // retoma de onde parou
      log('Retomando de onde parou...');
    } else {
      // Se havia uma rodada pausada do mesmo mês (e o usuário mudou as caixas ou a lista), guarda o que já foi feito:
      // o relatório não perde nada e os pedidos já enviados não são repetidos
      const herda = antigo && antigo.ano === per.ano && antigo.mes === per.mes ? (antigo.res || {}) : {};
      est = { fila: lista, total: lista.length, tipos, ano: per.ano, mes: per.mes, req: 0, fase: 'consulta', status: 'rodando', falhas: [], falhasIE: [], vazios: [], duplicados: [], res: JSON.parse(JSON.stringify(herda)) };
      log(`Iniciando: ${lista.length} IE(s), ${tipos.map((v) => TIPOS[v]).join(' e ')}, ${fmtData(1, per)} a ${fmtData(per.ultimo, per)}` +
        (Object.keys(herda).length ? ` (aproveitando ${Object.keys(herda).length} IE(s) da rodada pausada)` : ''));
    }
    setEstado(est);
    mostrarFila(est);
    atualizarUI();
    executar();
  }

  // apenasLista = true  -> "Baixar listados": só as IEs que estão na caixa agora
  // apenasLista = false -> "Baixar todos": as IEs pedidas neste mês + as da caixa
  function baixarHistorico(apenasLista) {
    if (rodando) return log('Aguarde, ainda estou parando...');
    const per = lerPeriodo();
    if (!per) return log('Mês inválido: use 01 a 12 (ou MM/AAAA).');
    const daCaixa = lerLista();
    const base = apenasLista ? daCaixa : [...solicitadasDoPeriodo(per), ...daCaixa];
    const ies = [...new Set(base.map(normIE))].filter(Boolean);
    if (!ies.length) {
      return log(apenasLista ? 'A lista está vazia: cole as IEs na caixa.' : 'Não tenho nenhuma IE para filtrar: rode os pedidos ou cole as IEs na caixa.');
    }
    const ini = fmt8(1, per), fim = fmt8(per.ultimo, per);
    // Se um download do mesmo mês foi interrompido, continua dele (não baixa de novo o que já foi)
    const ant = getHist();
    const jaBaixados = ant && ant.ini === ini && ant.fim === fim ? (ant.baixados || []) : [];
    setHist({ status: 'rodando', fase: 'ir', ini, fim, ies, baixados: jaBaixados, ignPeriodo: [], ignLista: [], vistas: [], rodadas: 0, paginas: 0 });
    log(`${apenasLista ? 'Baixar listados' : 'Baixar todos'}: ${ies.length} IE(s), só ${fmtData(1, per)} a ${fmtData(per.ultimo, per)}` +
      (jaBaixados.length ? ` (${jaBaixados.length} já baixados antes serão pulados)` : ''));
    atualizarUI();
    executarHist();
  }

  function parar() {
    if (rodando) cancelar = true;
    const e = getEstado();
    if (e && e.status === 'rodando') { e.status = 'pausado'; setEstado(e); }
    const h = getHist();
    if (h && h.status === 'rodando') { h.status = 'pausado'; setHist(h); }
    log('Parado.');
    atualizarUI();
  }

  /* ------------------------------------ boot ------------------------------------ */
  // O painel só aparece nas telas do serviço (consulta, resultado/download, histórico) ou se houver algo salvo/em andamento.
  // Assim ele não aparece em outros serviços do mesmo site (ex.: consulta pública).
  const pareceServico = () => !!$(CFG.campoIE) || !!$(CFG.botaoBaixarTodos) || !!$(CFG.botaoBaixarModal) ||
    !!btnHistorico() || reNome.test(document.body ? document.body.innerText : '');

  async function esperarServico() {
    if (getEstado() || getHist()) return true;   // processo salvo (rodando ou pausado): nunca some
    const t0 = Date.now();
    while (Date.now() - t0 < 20000) {
      if (pareceServico()) return true;
      await sleep(500);
    }
    return false;
  }

  async function iniciar() {
    // Página de desafio do Cloudflare ("Just a moment..."): espera passar antes de qualquer coisa
    const t0 = Date.now();
    while (desafioCF() && Date.now() - t0 < CFG.timeoutCloudflare) await sleep(500);
    if (!(await esperarServico())) return;
    if ($(CFG.campoIE)) GM_setValue(KEY_URL, location.href);
    criarPainel();
    const h = getHist();
    if (h && h.status === 'rodando') {
      log('Retomando o histórico...');
      await sleep(1500);
      executarHist();
      return;
    }
    const e = getEstado();
    if (e && e.status === 'rodando') {
      log('Retomando após recarregar...');
      await sleep(1500);
      executar();
    }
  }

  if (document.readyState === 'complete') iniciar();
  else window.addEventListener('load', iniciar);
})();